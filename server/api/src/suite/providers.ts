// AI suite · providers. One small interface over Replicate (the existing client: rate-limit gate, 429 backoff), fal's
// queue API and an in-process MOCK that renders a test pattern with ffmpeg (no network, no spend). Errors are
// ReplicateError kinds for every provider so the job failure mapping (services/replicateVideo.ts failureOf) applies.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import type { Ctx } from '../ctx.js';
import { CREDIT_RE, errorText, outputUrl, ReplicateError, SAFETY_RE } from '../replicate/client.js';
import { predictionError } from '../services/replicateVideo.js';
import type { ProviderId } from './registry.js';
import { falRequestCost } from '../money/actualCost.js';
import { GENJUTSU_NO_ACCESS, MAGI_NO_ACCESS } from '../engines/purposes.js';
export { MAGI_NO_ACCESS };

const run = promisify(execFile);

export type ProviderStatus = { status: 'running' | 'succeeded' | 'failed' | 'canceled'; url?: string | null; billedSeconds?: number | null;
  /** What the provider actually charged for this run (USD, before MUSE's price scale), when it reports it. */ costUsd?: number | null; /** fal: the runner's processing seconds (metrics.inference_time), what fal bills per compute second. */ computeSec?: number | null; error?: ReplicateError };
export type StartHooks = { cancelled: () => boolean; onWait?: (seconds: number) => void | Promise<void>; /** The planned output length (the mock renders this long when the input has no duration, e.g. recast). */ seconds?: number };
export interface VideoProvider {
  id: ProviderId;
  configured(): boolean;
  start(ref: string, input: Record<string, unknown>, hooks: StartHooks): Promise<string>;
  get(id: string): Promise<ProviderStatus>;
  cancel(id: string): Promise<void>;
  download(url: string, file: string): Promise<void>;
  /** The provider's free price quote for one request (Higgsfield's /estimate), USD; absent where there is none. */
  quote?(ref: string, body: Record<string, unknown>): Promise<number | null>;
}

export class ReplicateProvider implements VideoProvider {
  id = 'replicate' as const;
  constructor(private ctx: Ctx) {}
  configured() { return this.ctx.replicate.configured; }
  async start(ref: string, input: Record<string, unknown>, hooks: StartHooks) {
    const p = await this.ctx.replicate.create(ref, input, { maxWaitMs: this.ctx.config.REPLICATE_MAX_RATE_WAIT_SEC * 1000, cancelled: hooks.cancelled, onWait: hooks.onWait });
    return p.id;
  }
  async get(id: string): Promise<ProviderStatus> {
    const p = await this.ctx.replicate.get(id);
    if (p.status === 'succeeded') {
      const secs = Number(p.metrics?.video_output_duration_seconds);
      return { status: 'succeeded', url: outputUrl(p.output), billedSeconds: Number.isFinite(secs) && secs > 0 ? secs : null };
    }
    if (p.status === 'failed') return { status: 'failed', error: predictionError(p) };
    if (p.status === 'canceled') return { status: 'canceled' };
    return { status: 'running' };
  }
  cancel(id: string) { return this.ctx.replicate.cancel(id); }
  download(url: string, file: string) { return this.ctx.replicate.download(url, file); }
}

/** fal's queue API (https://queue.fal.run/<app>): submit → status_url → response_url. Ids carry both URLs. */
export class FalProvider implements VideoProvider {
  id = 'fal' as const;
  constructor(private ctx: Ctx, private fetchFn: typeof fetch = fetch) {}
  configured() { return !!this.ctx.config.FAL_KEY; }
  private headers() { return { authorization: `Key ${this.ctx.config.FAL_KEY}`, 'content-type': 'application/json' }; }
  async start(ref: string, input: Record<string, unknown>, hooks: StartHooks) {
    if (!this.configured()) throw new ReplicateError("fal isn't set up on the server", 'unavailable');
    if (hooks.cancelled()) throw new ReplicateError('Cancelled', 'cancelled');
    const res = await this.fetchFn(`${this.ctx.config.FAL_QUEUE_URL.replace(/\/$/, '')}/${ref}`, { method: 'POST', headers: this.headers(), body: JSON.stringify(input), signal: AbortSignal.timeout(60_000) })
      .catch(e => { throw new ReplicateError(`fal unreachable (${(e as Error).name})`, 'failed'); });
    const text = await res.text().catch(() => '');
    if (res.status === 401 || res.status === 403) throw new ReplicateError("fal refused the server's key", 'unavailable', res.status);
    if (res.status === 402 || CREDIT_RE.test(text)) throw new ReplicateError('fal is out of credit', 'out_of_credit', res.status);
    if (res.status === 429) throw new ReplicateError('fal is busy', 'rate_limited', 429);
    if (!res.ok) throw new ReplicateError(`fal rejected the request (${res.status}: ${text.slice(0, 200)})`, SAFETY_RE.test(text) ? 'refused' : 'failed', res.status);
    const j = JSON.parse(text) as { request_id: string; status_url?: string; response_url?: string; cancel_url?: string };
    const base = `${this.ctx.config.FAL_QUEUE_URL.replace(/\/$/, '')}/${ref.split('/').slice(0, 2).join('/')}/requests/${j.request_id}`;
    return JSON.stringify({ id: j.request_id, s: j.status_url ?? `${base}/status`, r: j.response_url ?? base, c: j.cancel_url ?? `${base}/cancel` });
  }
  async get(id: string): Promise<ProviderStatus> {
    const h = JSON.parse(id) as { s: string; r: string };
    const res = await this.fetchFn(h.s, { headers: this.headers(), signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (!res || !res.ok) return { status: 'running' };
    const st = (await res.json()) as { status?: string; error?: unknown; metrics?: { inference_time?: number } };
    if (st.status === 'COMPLETED') {
      const t = Number(st.metrics?.inference_time), computeSec = Number.isFinite(t) && t > 0 ? t : null;
      const out = await this.fetchFn(h.r, { headers: this.headers(), signal: AbortSignal.timeout(30_000) });
      const body = (await out.json().catch(() => ({}))) as { video?: { url?: string }; detail?: unknown };
      if (!out.ok || !body.video?.url) {
        const t = errorText(body.detail ?? st.error ?? `status ${out.status}`);
        return { status: 'failed', error: new ReplicateError(t, SAFETY_RE.test(t) ? 'refused' : 'failed') };
      }
      // fal's billed cost for the request (billing events), when the server's key may read billing.
      const costUsd = await falRequestCost(this.fetchFn, this.ctx.config.FAL_PLATFORM_URL, this.ctx.config.FAL_KEY, (JSON.parse(id) as { id?: string }).id ?? '');
      return { status: 'succeeded', url: body.video.url, billedSeconds: null, computeSec, costUsd };
    }
    if (st.status === 'FAILED' || st.error) { const t = errorText(st.error); return { status: 'failed', error: new ReplicateError(t, SAFETY_RE.test(t) ? 'refused' : 'failed') }; }
    return { status: 'running' };
  }
  async cancel(id: string) {
    try { await this.fetchFn(JSON.parse(id).c, { method: 'PUT', headers: this.headers(), signal: AbortSignal.timeout(30_000) }); }
    catch (e) { this.ctx.log.warn({ err: (e as Error).message }, 'fal cancel failed'); }
  }
  async download(url: string, file: string) {
    const res = await this.fetchFn(url, { signal: AbortSignal.timeout(10 * 60_000) }).catch(e => { throw new ReplicateError(`Couldn't download fal's output (${(e as Error).name})`, 'failed'); });
    if (!res.ok || !res.body) throw new ReplicateError(`Couldn't download fal's output (${res.status})`, 'failed', res.status);
    await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(file));
  }
}

/**
 * Higgsfield's API (https://api.higgsfield.ai/<model>): submit → status_url (queued | in_progress | completed | failed |
 * nsfw | canceled) → video.url. Auth "Key <key-id>:<key-secret>" from HF_CREDENTIALS (never logged). Failed and nsfw
 * requests are not charged by Higgsfield. Ids carry the status and cancel URLs the API returned.
 */
/** What the schema walk learned: required names, types, allowed values, optional fields, and each step it took. */
export type SchemaWalk = { status: number | null; required: string[]; types: Record<string, string>; enums: Record<string, string[]>;
  optional: Record<string, string>; additionalProperties: boolean | null; steps: { sent: Record<string, unknown>; status: number; said: string }[]; detail: string };
/** One field Higgsfield's validation named: where, what (missing, extra_forbidden, …) and its words. */
export type HfFieldIssue = { field: string; type: string; msg: string };
/** Higgsfield's error text, readable and safe to show: `detail` as words, no links (signed URLs carry tokens). */
export function hfDetail(text: string, max = 300) {
  let out = text;
  try {
    const j = JSON.parse(text) as { detail?: unknown; error?: unknown; message?: unknown };
    const d = j.detail ?? j.error ?? j.message;
    if (Array.isArray(d)) out = d.map(x => { const o = x as { loc?: unknown[]; msg?: string }; return `${(o.loc ?? []).filter(l => l !== 'body').join('.')}: ${o.msg ?? ''}`.trim(); }).join('; ');
    else if (typeof d === 'string') out = d;
  } catch { /* plain text */ }
  return out.replace(/https?:\/\/\S+/g, '<link>').replace(/\s+/g, ' ').trim().slice(0, max);
}
/** The fields a 422 names (FastAPI/pydantic `detail: [{loc: ["body", field], type, msg}]`). */
export function hfValidation(text: string): HfFieldIssue[] {
  try {
    const d = (JSON.parse(text) as { detail?: unknown }).detail;
    if (!Array.isArray(d)) return [];
    return d.map(x => { const o = x as { loc?: unknown[]; type?: string; msg?: string }; const loc = (o.loc ?? []).filter(l => l !== 'body');
      return { field: String(loc[0] ?? ''), type: String(o.type ?? ''), msg: String(o.msg ?? '').slice(0, 200) }; }).filter(f => f.field);
  } catch { return []; }
}

const ACCESS_RE = /contact[\s_-]?sales|not available|unavailable|no access|access (?:denied|required)|not enabled|not allowed|permission|forbidden|enterprise|not authori[sz]ed/i;
/** A MAGI-2 start refused for access: a 403 / 404, or another 4xx (not busy, not credit) whose words say so. */
export function magiRefused(ref: string, status: number, text: string) {
  if (!/^sand\/magi-2\//.test(ref) || status < 400 || status >= 500 || status === 401 || status === 429) return false;
  if (status === 402 || CREDIT_RE.test(text) || /credit|balance|insufficient/i.test(text)) return false;
  // A 422 is a schema answer ("Additional properties are not allowed" must stay a request error) unless it names sales.
  if (status === 422) return /contact[\s_-]?sales/i.test(text);
  return status === 403 || status === 404 || ACCESS_RE.test(text);
}

const HF_QUOTES = new Map<string, { usd: number | null; at: number }>();
const HF_PENDING = new Map<string, Promise<number | null>>();
export class HiggsfieldProvider implements VideoProvider {
  id = 'higgsfield' as const;
  constructor(private ctx: Ctx, private fetchFn: typeof fetch = fetch) {}
  configured() { return !!this.ctx.config.HF_CREDENTIALS; }
  private base() { return this.ctx.config.HIGGSFIELD_API_URL.replace(/\/$/, ''); }
  private headers() { return { authorization: `Key ${this.ctx.config.HF_CREDENTIALS}`, 'content-type': 'application/json', accept: 'application/json' }; }
  async start(ref: string, input: Record<string, unknown>, hooks: StartHooks) {
    if (!this.configured()) throw new ReplicateError("Higgsfield isn't set up on the server", 'unavailable');
    if (hooks.cancelled()) throw new ReplicateError('Cancelled', 'cancelled');
    const res = await this.fetchFn(`${this.base()}/${ref}`, { method: 'POST', headers: this.headers(), body: JSON.stringify(input), signal: AbortSignal.timeout(60_000) })
      .catch(e => { throw new ReplicateError(`Higgsfield unreachable (${(e as Error).name})`, 'unavailable'); });
    const text = await res.text().catch(() => '');
    if (res.status === 401) throw new ReplicateError("Higgsfield refused the server's key", 'unavailable', 401);
    // Genjutsu: a 403/404 that isn't about credit means the key's plan has no access to the model (said plainly, no fallback).
    if (/genjutsu/.test(ref) && (res.status === 403 || res.status === 404) && !CREDIT_RE.test(text) && !/credit|balance|insufficient/i.test(text)) throw new ReplicateError(GENJUTSU_NO_ACCESS, 'unavailable', 403);
    // MAGI-2 is "contact_sales" on Higgsfield: a refusal that isn't about credit means our account isn't let in yet
    // (said plainly; no fallback, nothing started or charged).
    if (magiRefused(ref, res.status, text)) throw new ReplicateError(MAGI_NO_ACCESS, 'unavailable', res.status);
    if (res.status === 402 || res.status === 403 || CREDIT_RE.test(text) || /not enough credits/i.test(text)) throw new ReplicateError('Higgsfield is out of credit', 'out_of_credit', res.status);
    if (res.status === 429) throw new ReplicateError('Higgsfield is busy', 'rate_limited', 429);
    if (res.status >= 500) throw new ReplicateError(`Higgsfield is having trouble (${res.status})`, 'unavailable', res.status);
    if (!res.ok) {
      const e = new ReplicateError(`Higgsfield rejected the request (${res.status}: ${hfDetail(text)})`, SAFETY_RE.test(text) ? 'refused' : 'failed', res.status);
      (e as ReplicateError & { validation?: HfFieldIssue[] }).validation = hfValidation(text); // 422: which fields it wanted (nothing started, nothing charged)
      throw e;
    }
    const j = JSON.parse(text) as { request_id: string; status_url?: string; cancel_url?: string };
    const r = `${this.base()}/requests/${j.request_id}`;
    return JSON.stringify({ id: j.request_id, s: j.status_url ?? `${r}/status`, c: j.cancel_url ?? `${r}/cancel` });
  }
  /**
   * The free price quote for one request (POST /estimate/{ref}, priced for this account), in USD, or null when Higgsfield
   * gives none. Cached 10 minutes per (ref, body); a missing price is retried after 30 s.
   */
  async quote(ref: string, body: Record<string, unknown>): Promise<number | null> {
    if (!this.configured()) return null;
    const k = `${ref}|${JSON.stringify(body)}`, hit = HF_QUOTES.get(k);
    if (hit && Date.now() - hit.at < (hit.usd == null ? 30_000 : 600_000)) return hit.usd;
    // The same quote asked again while the first is on its way (the pickers ask for several at once) waits for that one.
    const pending = HF_PENDING.get(k);
    if (pending) return pending;
    const p = this.fetchQuote(ref, body, k).finally(() => HF_PENDING.delete(k));
    HF_PENDING.set(k, p);
    return p;
  }
  private async fetchQuote(ref: string, body: Record<string, unknown>, k: string): Promise<number | null> {
    const res = await this.fetchFn(`${this.base()}/estimate/${ref}`, { method: 'POST', headers: this.headers(), body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) }).catch(() => null);
    const b = res?.ok ? (await res.json().catch(() => ({}))) as { usd?: unknown; currency?: string } : {};
    const usd = Number(b.usd);
    const v = res?.ok && (!b.currency || b.currency.toUpperCase() === 'USD') && Number.isFinite(usd) && usd >= 0 ? usd : null;
    HF_QUOTES.set(k, { usd: v, at: Date.now() });
    if (HF_QUOTES.size > 500) HF_QUOTES.delete(HF_QUOTES.keys().next().value!);
    return v;
  }
  async get(id: string): Promise<ProviderStatus> {
    const h = JSON.parse(id) as { s: string };
    const res = await this.fetchFn(h.s, { headers: this.headers(), signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (!res || !res.ok) return { status: 'running' };
    const st = (await res.json().catch(() => ({}))) as { status?: string; error?: unknown; video?: { url?: string } };
    if (st.status === 'completed') {
      if (!st.video?.url) return { status: 'failed', error: new ReplicateError('Higgsfield finished without a video', 'failed') };
      return { status: 'succeeded', url: st.video.url, billedSeconds: null };
    }
    if (st.status === 'nsfw') return { status: 'failed', error: new ReplicateError('Higgsfield’s content check refused this shot', 'refused') };
    if (st.status === 'failed') { const t = errorText(st.error ?? 'failed'); return { status: 'failed', error: new ReplicateError(`Higgsfield: ${t || 'failed'}`, SAFETY_RE.test(t) ? 'refused' : 'failed') }; }
    if (st.status === 'canceled') return { status: 'canceled' };
    return { status: 'running' };
  }
  /**
   * What a model's request must look like, asked for free (Light's schema isn't published). Higgsfield validates with
   * JSON Schema and names ONE problem at a time (root problems first: a missing field, an unknown one), so the probe
   * walks: each body it sends is one the schema must refuse (a missing required field, a field filled with an object
   * where the schema wants a string or a list), and each answer teaches one fact: a required name, a type, an allowed
   * value. A field is set right only while another field we have SEEN refused stays wrong, so no body can pass. Every
   * placeholder link points at example.invalid, which nothing can fetch: even an unexpected acceptance would fail at
   * once (Higgsfield doesn't charge failed requests), and it is cancelled straight away. At most 16 calls.
   */
  async probeSchema(ref: string): Promise<SchemaWalk> {
    const walk: SchemaWalk = { status: null, required: [], types: {}, enums: {}, optional: {}, additionalProperties: null, steps: [], detail: '' };
    if (!this.configured()) return { ...walk, detail: "Higgsfield isn't set up on the server" };
    const BAD = { __muse_probe: 1 } as const;
    const body: Record<string, unknown> = { __muse_schema_probe: true };
    const bad = new Set<string>(); // fields currently holding BAD
    const typed = new Set<string>(); // fields whose type error we have seen (BAD is refused there)
    const placeholder = (f: string, t: string): unknown => t === 'array' ? ['https://example.invalid/muse-probe.jpg']
      : t === 'string' ? (/video/i.test(f) ? 'https://example.invalid/muse-probe.mp4' : /url|image|photo/i.test(f) ? 'https://example.invalid/muse-probe.jpg' : 'muse probe')
      : t === 'integer' || t === 'number' ? 5 : t === 'boolean' ? false : undefined;
    const candidates = ['image_urls', 'prompt', 'resolution'];
    const post = async () => {
      const res = await this.fetchFn(`${this.base()}/${ref}`, { method: 'POST', headers: this.headers(), body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) }).catch(() => null);
      if (!res) return null;
      const text = await res.text().catch(() => '');
      if (res.ok) { // never expected: stop it at once (its links can't be fetched, so it would fail unpaid anyway)
        try { const j = JSON.parse(text) as { cancel_url?: string }; if (j.cancel_url) await this.fetchFn(j.cancel_url, { method: 'POST', headers: this.headers() }).catch(() => null); } catch { /* ignore */ }
      }
      return { status: res.status, ok: res.ok, detail: hfDetail(text, 600) };
    };
    for (let i = 0; i < 16; i++) {
      const r = await post();
      if (!r) { walk.detail = 'Higgsfield unreachable'; break; }
      walk.status = r.status;
      walk.steps.push({ sent: Object.fromEntries(Object.entries(body).map(([k, v]) => [k, v === BAD ? '<object>' : Array.isArray(v) ? '<list>' : typeof v === 'string' ? '<text>' : v])), status: r.status, said: r.detail });
      if (r.ok) { walk.detail = 'Higgsfield accepted a probe: it was cancelled at once (its links point nowhere, so it could not run)'; break; }
      const d = r.detail;
      let m: RegExpExecArray | null;
      if ((m = /'([^']+)' is a required property/.exec(d))) {
        if (walk.required.includes(m[1]!)) { walk.detail = d; break; }
        walk.required.push(m[1]!); body[m[1]!] = BAD; bad.add(m[1]!); continue;
      }
      if (/Additional properties are not allowed/i.test(d) && '__muse_schema_probe' in body) { walk.additionalProperties = false; delete body.__muse_schema_probe; continue; }
      if ((m = /^\s*([A-Za-z0-9_]+)(?:\.[^:]*)?\s*:\s*.* is not of type '(\w+)'/.exec(d))) {
        const f = m[1]!, t = m[2]!;
        walk.types[f] = t; typed.add(f);
        if (f in walk.optional) walk.optional[f] = t;
        // Set it right only while another field we have seen refused stays wrong.
        // A guard: a field still holding the object that we saw refused, or a required one (required fields carry a type).
        const guard = [...bad].find(x => x !== f && (typed.has(x) || walk.required.includes(x)));
        const ph = placeholder(f, t);
        if (guard && ph !== undefined) { body[f] = ph; bad.delete(f); continue; }
        walk.detail = 'walked as far as it safely can'; break; // one field we saw refused stays wrong
      }
      if ((m = /^\s*([A-Za-z0-9_]+)\s*:\s*.* is not one of \[(.*)\]/.exec(d))) { walk.enums[m[1]!] = m[2]!.split(',').map(x => x.trim().replace(/^'|'$/g, '')); walk.detail = d; break; }
      walk.detail = d; break;
    }
    // Optional fields: with unknown fields refused at the root (reported before any wrong value), sending a name next to
    // the field still wrong tells whether the model takes it. The body stays wrong all along.
    for (const c of candidates) {
      if (walk.required.includes(c)) continue;
      if (walk.additionalProperties !== false || walk.steps.length >= 16 || !bad.size) { walk.optional[c] = 'not probed'; continue; }
      body[c] = BAD;
      const r = await post();
      delete body[c];
      if (!r) { walk.optional[c] = 'not probed'; continue; }
      walk.steps.push({ sent: { [c]: '<object>' }, status: r.status, said: r.detail });
      if (r.ok) { walk.optional[c] = 'accepted?'; break; }
      const t = new RegExp(`^\\s*${c}\\s*:\\s*.* is not of type '(\\w+)'`).exec(r.detail)?.[1];
      walk.optional[c] = new RegExp(`'${c}' (?:was|were) unexpected`).test(r.detail) ? 'not accepted' : t ?? 'accepted';
    }
    return walk;
  }
  /**
   * Genjutsu restyle presets (GET /models/higgsfield/genjutsu/restyle/v1.0/presets): free, needs the key and access to
   * Genjutsu. Also the no-spend access check. `access`: 'yes' | 'no' (401/403/404) | 'unknown' (down, unreachable).
   */
  async genjutsuPresets(): Promise<{ access: 'yes' | 'no' | 'unknown'; presets: { id: string; name: string; preview?: string | null }[]; detail?: string }> {
    if (!this.configured()) return { access: 'unknown', presets: [], detail: "Higgsfield isn't set up on the server" };
    const res = await this.fetchFn(`${this.base()}/models/higgsfield/genjutsu/restyle/v1.0/presets`, { headers: this.headers(), signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (!res) return { access: 'unknown', presets: [], detail: 'Higgsfield unreachable' };
    if (res.status === 401) return { access: 'no', presets: [], detail: "Higgsfield refused the server's key" };
    if (res.status === 403 || res.status === 404) return { access: 'no', presets: [], detail: GENJUTSU_NO_ACCESS };
    if (!res.ok) return { access: 'unknown', presets: [], detail: `Higgsfield answered ${res.status}` };
    const j = (await res.json().catch(() => ({}))) as { items?: { id?: unknown; name?: unknown; preview_url?: unknown }[] };
    const presets = (j.items ?? []).filter(x => typeof x.id === 'string' && typeof x.name === 'string')
      .map(x => ({ id: x.id as string, name: x.name as string, preview: typeof x.preview_url === 'string' ? x.preview_url : null }));
    return { access: 'yes', presets };
  }
  async cancel(id: string) {
    try { await this.fetchFn(JSON.parse(id).c, { method: 'POST', headers: this.headers(), signal: AbortSignal.timeout(30_000) }); }
    catch (e) { this.ctx.log.warn({ err: (e as Error).message }, 'higgsfield cancel failed'); }
  }
  async download(url: string, file: string) {
    const res = await this.fetchFn(url, { signal: AbortSignal.timeout(10 * 60_000) }).catch(e => { throw new ReplicateError(`Couldn't download Higgsfield's output (${(e as Error).name})`, 'failed'); });
    if (!res.ok || !res.body) throw new ReplicateError(`Couldn't download Higgsfield's output (${res.status})`, 'failed', res.status);
    await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(file));
  }
}

/**
 * The mock provider: every call is recorded; a prediction finishes on its second poll with a test-pattern mp4 of the
 * requested length and shape (made with ffmpeg on download). `failNext` / `refuseNext` make the next one fail.
 */
export class MockProvider implements VideoProvider {
  id = 'mock' as const;
  calls: { id: string; ref: string; input: Record<string, unknown>; polls: number; cancelled?: boolean }[] = [];
  failNext = 0;
  refuseNext = 0;
  /** Polls before a prediction succeeds. */
  pollsToFinish = 1;
  constructor(private ctx: Ctx) {}
  configured() { return true; }
  async start(ref: string, input: Record<string, unknown>, hooks: StartHooks) {
    if (hooks.cancelled()) throw new ReplicateError('Cancelled', 'cancelled');
    const id = `mock_${this.calls.length + 1}_${Date.now().toString(36)}`;
    const c = { id, ref, input, polls: 0, seconds: hooks.seconds } as MockProvider['calls'][number] & { fail?: 'failed' | 'refused'; seconds?: number };
    if (this.refuseNext > 0) { this.refuseNext--; c.fail = 'refused'; } else if (this.failNext > 0) { this.failNext--; c.fail = 'failed'; }
    this.calls.push(c);
    return id;
  }
  async get(id: string): Promise<ProviderStatus> {
    const c = this.calls.find(x => x.id === id) as (MockProvider['calls'][number] & { fail?: 'failed' | 'refused' }) | undefined;
    if (!c) throw new ReplicateError('no such mock prediction', 'failed', 404);
    if (c.cancelled) return { status: 'canceled' };
    if (++c.polls <= this.pollsToFinish - 1) return { status: 'running' };
    if (c.fail) return { status: 'failed', error: new ReplicateError(c.fail === 'refused' ? 'flagged by the safety filter (mock)' : 'mock failure', c.fail) };
    return { status: 'succeeded', url: `mock://${id}`, billedSeconds: Number(c.input.duration) || (c as { seconds?: number }).seconds || 5 };
  }
  async cancel(id: string) { const c = this.calls.find(x => x.id === id); if (c) c.cancelled = true; }
  async download(url: string, file: string) {
    const c = this.calls.find(x => `mock://${x.id}` === url);
    const secs = Math.max(1, Math.min(30, Number(c?.input.duration) || (c as { seconds?: number } | undefined)?.seconds || 5));
    const ar = String(c?.input.aspect_ratio ?? c?.input.ratio ?? '9:16');
    const [w, h] = ar === '16:9' ? [320, 180] : ar === '1:1' ? [240, 240] : ar === '4:3' ? [320, 240] : ar === '3:4' ? [240, 320] : ar === '21:9' ? [336, 144] : [180, 320];
    await run(this.ctx.config.FFMPEG_PATH, ['-y', '-v', 'error', '-f', 'lavfi', '-i', `testsrc=size=${w}x${h}:rate=24`, '-f', 'lavfi', '-i', 'sine=frequency=440',
      '-t', String(secs), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file]);
  }
}
