// Bring your own provider (WS5, plans/api.md "Bring your own provider"). The owner connects a provider account with an
// API key (validated, then stored AES-256-GCM encrypted), browses that provider's models, adds the ones they want, names
// them and switches them on. Enabled video models join the Suite registry as custom models (ids "c_…"), so shots on them
// go through the normal estimate → confirm → hold → settle flow and the daily caps; enabled image models run Photo. Members
// see every enabled custom model by the owner's display name unless the owner hides it from members (4c: the switch lives
// in suite_settings.models, engines/members.ts; `members` here is "shown to members", the old column is no longer read).
import { note, providerFailure, withFailure, type FailureStage } from '../lib/failure.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AuthUser, Ctx } from '../ctx.js';
import { ApiError, badRequest, notFound } from '../errors.js';
import { sleep } from '../lib/util.js';
import { ReplicateError } from '../replicate/client.js';
import { aspectFor, ImageEngineError, type EngineImage, type EngineSelection, type ImageEngine, type ImageRequest, type ImageResult } from '../images/engines.js';
import { nearestAspect } from '../replicate/mapping.js';
import type { ProviderStatus, StartHooks, VideoProvider } from '../suite/providers.js';
import { customModelsOf, setCustomModels, inputSlotsOf, type ModelSpec, type Resolution } from '../suite/registry.js';
import { adapters, KINDS, ProviderUnreachable, type Price, type ProviderAdapter, type ProviderKind, type RawModel } from './adapters.js';
import type { Analysis, Inputs, Kind } from './classify.js';
import { keyFromSecret, keysUnavailable, last4, openKey, sealKey } from './crypto.js';
import { byoModels, byoProviders } from './schema.js';
import { memberRules, saveMemberRules } from '../engines/members.js';
import { labelList, modelLabel } from '../engines/labels.js';
import { availabilityNote } from './hfCatalog.js';
import { brandCase, friendlyName } from './names.js';
/** The name shown for an added model: its display name, or (added before readable names, when it is just the id) one made from the id. */
const shownName = (r: { displayName: string; ref: string }) => (r.displayName.toLowerCase() === r.ref.toLowerCase() ? friendlyName(r.ref, null).slice(0, 60) : brandCase(r.displayName));
import { knownResolution, PRESETS } from './presets.js';
import { defaultUses, fitsOf, isUse, usesOf, usesView, useFit, withUses, type Use } from './uses.js';

type ProviderRow = typeof byoProviders.$inferSelect;
type ModelRow = typeof byoModels.$inferSelect;

const AR_ALL = ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9'];
const MAX_PROVIDERS = 10, MAX_MODELS = 100, CACHE_MS = 10 * 60_000, CACHE_MAX = 200, LOAD_MS = 15_000;
const newId = (p: string) => `${p}_${crypto.randomBytes(9).toString('base64url')}`;

// apiKey left out: the provider runs on the key the server already has (Higgsfield: HF_CREDENTIALS), when it has one.
const AddBody = z.object({ kind: z.enum(KINDS), apiKey: z.string().trim().min(8).max(500).optional(), label: z.string().trim().min(1).max(60).optional() }).strict();
/** keyEnc of a provider that runs on the server's own key (nothing stored; the key stays in the server's settings). */
const SERVER_KEY = 'server';
const PatchBody = z.object({ apiKey: z.string().trim().min(8).max(500).optional(), label: z.string().trim().min(1).max(60).optional() }).strict();
const AddModelBody = z.object({ ref: z.string().trim().min(3).max(200), displayName: z.string().trim().min(1).max(60).optional(),
  /** One click (owner 2026-11-28): set its uses and switch it on in the same call (checked as PATCH checks them). */
  uses: z.array(z.string().max(20)).max(10).optional(), enabled: z.boolean().optional() }).strict();
const PriceBody = z.object({ basis: z.enum(['per_run', 'per_second']), costUsd: z.number().min(0).max(50) }).strict();
const PatchModelBody = z.object({
  enabled: z.boolean().optional(), displayName: z.string().trim().min(1).max(60).optional(), members: z.boolean().optional(),
  price: PriceBody.nullable().optional(), priceScale: z.number().min(0.5).max(3).optional(), kind: z.enum(['image', 'video']).optional(),
  fixedInputs: z.record(z.string().max(80), z.union([z.string().max(2000), z.number(), z.boolean(), z.null()])).optional(),
  /** Use this video model for Swap (owner 2026-11-28): the clip into its video field, her pictures into its image field. */
  swap: z.boolean().optional(),
  /** The MUSE modes to use this model in (byo/uses.ts); each must be one it can serve. */
  uses: z.array(z.string().max(20)).max(10).optional(),
}).strict();
const parse = <T>(s: z.ZodType<T>, body: unknown): T => {
  const r = s.safeParse(body ?? {});
  if (!r.success) throw badRequest(`Invalid request: ${r.error.issues[0]?.path.join('.')} ${r.error.issues[0]?.message}`);
  return r.data;
};

/** What's still needed before a model can run: unknown required fields not given a fixed value, and its kind. */
export function setupOf(r: Pick<ModelRow, 'analysis' | 'fixedInputs' | 'kind'>) {
  const fixed = r.fixedInputs ?? {};
  // With Swap on, MUSE fills the video field with the clip: it isn't missing any more.
  const swapVideo = r.analysis.useForSwap ? r.analysis.map.video : undefined;
  const missing = r.analysis.missing.filter(f => f !== swapVideo && (fixed[f] === undefined || fixed[f] === null || fixed[f] === ''));
  if (!r.kind) missing.unshift('kind');
  return { missing, ready: missing.length === 0 };
}
/** Why the model can't be switched on yet, in words (the Settings screen's needs-setup lines). */
export function setupWhy(r: Pick<ModelRow, 'analysis' | 'fixedInputs' | 'kind' | 'price'>): string[] {
  const out: string[] = [];
  for (const f of setupOf(r).missing) out.push(f === 'kind' ? 'Say whether it makes pictures or videos' : f === 'prompt' ? 'It takes no prompt MUSE can fill'
    : f === r.analysis.map.video ? 'It needs a source video: switch on Swap' : `Give “${f}” a fixed value`);
  if (!r.price) out.push('Give it a price (per run or per second)');
  if (r.kind && !usesOf({ analysis: r.analysis, kind: r.kind }).length) out.push('Pick at least one mode to use it for');
  return out;
}
/**
 * Whether a custom model can be used for Swap (owner 2026-11-28): a video model with a video input (video_url,
 * video_urls, reference videos) AND an image input (reference images or a start image) for her pictures.
 */
export function swapFit(r: Pick<ModelRow, 'analysis' | 'kind'>): { capable: boolean; why: string | null } {
  const a = r.analysis;
  if (r.kind !== 'video') return { capable: false, why: 'Only video models can be used for Swap' };
  if (!a.map.video) return { capable: false, why: 'It takes no video input, so it can’t follow the clip' };
  if (!a.map.referenceImages && !a.map.startImage) return { capable: false, why: 'It takes no image input for the person’s pictures' };
  return { capable: true, why: null };
}
const shortSide = (r: string) => { const m = /(\d+)\s*[pP]/.exec(r); if (m) return Number(m[1]); if (/4k/i.test(r)) return 2160; if (/2k/i.test(r)) return 1440; return 720; };

export class ByoService {
  readonly adapters: Record<ProviderKind, ProviderAdapter>;
  private cache = new Map<string, { at: number; value: unknown }>();
  private loadedAt = new Map<string, number>();
  readonly video: VideoProvider;
  readonly image: ImageEngine;
  constructor(private ctx: Ctx, private fetchFn: typeof fetch = fetch) {
    const c = ctx.config;
    const hfLive = c.HIGGSFIELD_CATALOG_LIVE === 'on'
      ? { pricingUrl: c.HIGGSFIELD_PRICING_URL, schemaPage: c.HIGGSFIELD_SCHEMA_PAGE, ttlMs: c.HIGGSFIELD_CATALOG_TTL_SEC * 1000, retryMs: 5 * 60_000 } : null;
    this.adapters = adapters(() => ({ replicate: c.REPLICATE_API_URL, falPlatform: c.FAL_PLATFORM_URL, falQueue: c.FAL_QUEUE_URL, muapi: c.MUAPI_API_URL, higgsfield: c.HIGGSFIELD_API_URL, wavespeed: c.WAVESPEED_API_URL, wavespeedDocs: c.WAVESPEED_DOCS_URL,
      higgsfieldLive: hfLive }), fetchFn);
    this.video = this.videoProvider();
    this.image = this.imageEngine();
  }
  private get secret() { return keyFromSecret(this.ctx.config.PROVIDER_KEYS_SECRET); }
  /** Keys can be stored (and used). */
  get ready() { return !!this.secret; }
  /** The key the server already holds for this provider kind (never returned or logged), if any. */
  private serverKey(kind: ProviderKind): string | null {
    return kind === 'higgsfield' ? this.ctx.config.HF_CREDENTIALS ?? null : null;
  }

  // ------------------------------------------------------------------------------------------- providers (owner)
  kinds() {
    // serverKey: this provider can be connected with no key pasted (it uses the account the server is already set up with).
    // From each kind's preset (byo/presets.ts): a new preset shows up in the apps' Add-provider list by itself.
    return { kinds: KINDS.map(k => ({ kind: k, label: this.adapters[k].label, keyHint: this.adapters[k].keyHint, keyUrl: this.adapters[k].keyUrl,
      catalog: PRESETS[k].catalog, price: PRESETS[k].price,
      ...(this.serverKey(k) ? { serverKey: true } : {}) })), keysReady: this.ready };
  }
  private async providerRow(u: AuthUser, id: string) {
    const [p] = await this.ctx.db.select().from(byoProviders).where(and(eq(byoProviders.id, id), eq(byoProviders.studioId, u.studioId)));
    if (!p) throw notFound('Provider');
    return p;
  }
  private async providerView(p: ProviderRow) {
    const ms = await this.ctx.db.select({ enabled: byoModels.enabled }).from(byoModels).where(eq(byoModels.providerId, p.id));
    return { id: p.id, kind: p.kind as ProviderKind, label: p.label, keyLast4: p.keyLast4, serverKey: p.keyEnc === SERVER_KEY, status: p.status as 'ok' | 'invalid', checkedAt: p.checkedAt, createdAt: p.createdAt,
      models: { added: ms.length, enabled: ms.filter(m => m.enabled).length } };
  }
  async list(u: AuthUser) {
    const rows = await this.ctx.db.select().from(byoProviders).where(eq(byoProviders.studioId, u.studioId));
    return { providers: await Promise.all(rows.sort((a, b) => a.createdAt - b.createdAt).map(p => this.providerView(p))), keysReady: this.ready };
  }
  /** Checks a key with the provider's free read-only call. Bad key → 400 invalid_key (nothing stored). */
  private async check(kind: ProviderKind, key: string) {
    let v: 'ok' | 'invalid';
    try { v = await this.adapters[kind].validate(key); }
    catch (e) {
      if (e instanceof ProviderUnreachable) throw new ApiError(502, 'provider_unreachable', `Couldn't reach ${this.adapters[kind].label} to check the key · try again`);
      throw e;
    }
    if (v === 'invalid') throw new ApiError(400, 'invalid_key', `${this.adapters[kind].label} didn't accept that key`);
  }
  async add(u: AuthUser, body: unknown) {
    const b = parse(AddBody, body);
    const server = b.apiKey ? null : this.serverKey(b.kind);
    if (!b.apiKey && !server) throw badRequest(`Paste a ${this.adapters[b.kind].label} API key`);
    if (b.apiKey && !this.secret) throw keysUnavailable();
    const n = (await this.ctx.db.select({ id: byoProviders.id }).from(byoProviders).where(eq(byoProviders.studioId, u.studioId))).length;
    if (n >= MAX_PROVIDERS) throw badRequest(`At most ${MAX_PROVIDERS} providers`);
    if (server && (await this.ctx.db.select({ id: byoProviders.id }).from(byoProviders)
      .where(and(eq(byoProviders.studioId, u.studioId), eq(byoProviders.kind, b.kind), eq(byoProviders.keyEnc, SERVER_KEY)))).length) {
      throw badRequest(`${this.adapters[b.kind].label} is already connected with the server's account`);
    }
    await this.check(b.kind, b.apiKey ?? server!);
    const id = newId('prv'), now = Date.now();
    const row: ProviderRow = { id, studioId: u.studioId, kind: b.kind, label: b.label ?? (server ? `${this.adapters[b.kind].label} (studio account)` : this.adapters[b.kind].label),
      keyEnc: b.apiKey ? sealKey(this.secret!, b.apiKey, id) : SERVER_KEY, keyLast4: b.apiKey ? last4(b.apiKey) : 'server key', status: 'ok', checkedAt: now, createdBy: u.id, createdAt: now, updatedAt: now };
    await this.ctx.db.insert(byoProviders).values(row);
    this.ctx.log.info({ provider: id, kind: b.kind, serverKey: !!server }, 'byo provider added'); // never the key
    return this.providerView(row);
  }
  async patch(u: AuthUser, id: string, body: unknown) {
    const b = parse(PatchBody, body);
    const p = await this.providerRow(u, id);
    const set: Partial<ProviderRow> = { updatedAt: Date.now() };
    if (b.label) set.label = b.label;
    if (b.apiKey) {
      if (!this.secret) throw keysUnavailable();
      await this.check(p.kind as ProviderKind, b.apiKey);
      Object.assign(set, { keyEnc: sealKey(this.secret, b.apiKey, p.id), keyLast4: last4(b.apiKey), status: 'ok', checkedAt: Date.now() });
      this.dropCache(p.id);
    }
    await this.ctx.db.update(byoProviders).set(set).where(eq(byoProviders.id, p.id));
    return this.providerView({ ...p, ...set });
  }
  async remove(u: AuthUser, id: string) {
    const p = await this.providerRow(u, id);
    await this.ctx.db.delete(byoModels).where(eq(byoModels.providerId, p.id));
    await this.ctx.db.delete(byoProviders).where(eq(byoProviders.id, p.id));
    this.dropCache(p.id);
    await this.ensure(u.studioId, true);
  }
  /**
   * Per-vendor money (2026-12-08): each connected account's kind and key, for reading its live balance (money/balances.ts).
   * Server-side only: never returned, logged or stored in plain text. Accounts whose key can't be read are left out.
   */
  async accountKeys(studioId: string): Promise<{ kind: ProviderKind; key: string; providerId: string }[]> {
    const rows = await this.ctx.db.select().from(byoProviders).where(eq(byoProviders.studioId, studioId));
    const out: { kind: ProviderKind; key: string; providerId: string }[] = [];
    for (const r of rows) {
      const k = await this.keyOf(r.id).catch(() => null);
      if (k) out.push({ kind: r.kind as ProviderKind, key: k.key, providerId: r.id });
    }
    return out;
  }
  /** The provider's key, decrypted for one call. Never returned, logged or stored in plain text. */
  private async keyOf(providerId: string): Promise<{ key: string; p: ProviderRow }> {
    const [p] = await this.ctx.db.select().from(byoProviders).where(eq(byoProviders.id, providerId));
    if (!p) throw new ReplicateError('the provider was removed', 'unavailable');
    if (p.keyEnc === SERVER_KEY) {
      const k = this.serverKey(p.kind as ProviderKind);
      if (!k) throw new ReplicateError(`the server has no ${p.kind} account set up any more`, 'unavailable');
      return { key: k, p };
    }
    if (!this.secret) throw new ReplicateError("provider keys can't be read on this server", 'unavailable');
    try { return { key: openKey(this.secret, p.keyEnc, p.id), p }; }
    catch { throw new ReplicateError("the provider's key can't be read", 'unavailable'); }
  }
  /** A refused key during use: shown to the owner as "invalid" until they add a new one. */
  private async markInvalid(providerId: string) {
    await this.ctx.db.update(byoProviders).set({ status: 'invalid', checkedAt: Date.now() }).where(eq(byoProviders.id, providerId)).catch(() => undefined);
  }

  // ------------------------------------------------------------------------------------------- catalog (owner)
  private dropCache(providerId: string) { for (const k of this.cache.keys()) if (k.startsWith(`${providerId}|`)) this.cache.delete(k); }
  private async cached<T>(k: string, f: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(k);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value as T;
    const value = await f();
    this.cache.set(k, { at: Date.now(), value });
    if (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
    return value;
  }
  private catalogView(m: RawModel, added?: ModelRow) {
    const s = setupOf({ analysis: m.analysis, fixedInputs: {}, kind: m.analysis.kind });
    const sw = swapFit({ analysis: m.analysis, kind: m.analysis.kind });
    return { ref: m.ref, name: friendlyName(m.ref, m.name), description: m.description, kind: m.analysis.kind, inputs: m.analysis.inputs, missing: s.missing, ready: s.ready, price: m.price,
      availability: m.availability ?? null, availabilityNote: m.availabilityNote ?? null,
      outputResolution: m.analysis.inputs.resolutions.length ? null : m.analysis.outputResolution ?? null,
      takesVideo: !!m.analysis.map.video, swap: { capable: sw.capable, why: sw.why },
      // What adding it switches on, and what else it could do (Settings shows these before the owner adds it).
      uses: usesView({ analysis: withUses(m.analysis, defaultUses({ analysis: m.analysis, kind: m.analysis.kind })), kind: m.analysis.kind }),
      added: added ? { id: added.id, enabled: added.enabled } : null };
  }
  async browse(u: AuthUser, providerId: string, query: unknown) {
    const p = await this.providerRow(u, providerId);
    const q = (query ?? {}) as Record<string, string | undefined>;
    const kind = q.kind === 'image' || q.kind === 'video' ? q.kind : undefined;
    const limit = Math.max(1, Math.min(50, Number(q.limit) || 20));
    const text = (q.q ?? '').toString().slice(0, 100);
    const cursor = q.cursor ? String(q.cursor).slice(0, 500) : null;
    const { key } = await this.keyOf(p.id).catch(() => { throw keysUnavailable(); });
    let page;
    try { page = await this.cached(`${p.id}|${text}|${kind ?? ''}|${cursor ?? ''}|${limit}`, () => this.adapters[p.kind as ProviderKind].search(key, { q: text, kind, cursor, limit })); }
    catch (e) { if (e instanceof ProviderUnreachable) throw new ApiError(502, 'provider_unreachable', `Couldn't reach ${this.adapters[p.kind as ProviderKind].label} · try again`); throw e; }
    const added = await this.ctx.db.select().from(byoModels).where(eq(byoModels.providerId, p.id));
    return { models: page.models.map(m => this.catalogView(m, added.find(a => a.ref === m.ref))), nextCursor: page.nextCursor };
  }

  /** Whether members see this model (4c: shown unless the owner hid it). */
  private async shown(studioId: string) { const h = (await memberRules(this.ctx, studioId)).hidden; return (id: string) => !h.has(id); }
  async isStudioModel(studioId: string, id: string) {
    return (await this.ctx.db.select({ id: byoModels.id }).from(byoModels).where(and(eq(byoModels.id, id), eq(byoModels.studioId, studioId)))).length > 0;
  }

  modelView(r: ModelRow, p: Pick<ProviderRow, 'kind'> | undefined, shown: (id: string) => boolean) {
    const s = setupOf(r);
    return { id: r.id, providerId: r.providerId, providerKind: (p?.kind ?? null) as ProviderKind | null, ref: r.ref, providerName: r.providerName, displayName: shownName(r),
      label: modelLabel(shownName(r), p?.kind ?? null), kind: r.kind, enabled: r.enabled, members: shown(r.id), status: s.ready ? 'ready' as const : 'needs_setup' as const, missing: s.missing, inputs: r.analysis.inputs,
      fields: r.analysis.fields, fixedInputs: r.fixedInputs, price: r.price, priceScale: r.priceScale,
      swap: { on: usesOf(r).includes('swap'), ...swapFit(r) }, takesVideo: !!r.analysis.map.video, uses: usesView(r),
      availability: r.analysis.availability ?? null, availabilityNote: availabilityNote(r.analysis.availability ?? undefined),
      setup: setupWhy(r),
      outputResolution: r.analysis.inputs.resolutions.length ? null : r.analysis.outputResolution ?? knownResolution(p?.kind ?? null, r.ref),
      memberPrice: r.price ? { basis: r.price.basis, usd: Math.round(r.price.costUsd * r.priceScale * 10000) / 10000 } : null, createdAt: r.createdAt, updatedAt: r.updatedAt };
  }
  private async modelRow(u: AuthUser, id: string) {
    const [r] = await this.ctx.db.select().from(byoModels).where(and(eq(byoModels.id, id), eq(byoModels.studioId, u.studioId)));
    if (!r) throw notFound('Model');
    return r;
  }
  async addModel(u: AuthUser, providerId: string, body: unknown) {
    const b = parse(AddModelBody, body);
    const p = await this.providerRow(u, providerId);
    if (!this.adapters[p.kind as ProviderKind]?.validRef(b.ref)) throw badRequest('That isn’t a model id on this provider');
    const [dup] = await this.ctx.db.select().from(byoModels).where(and(eq(byoModels.providerId, p.id), eq(byoModels.ref, b.ref)));
    if (dup) return this.modelView(dup, p, await this.shown(u.studioId));
    const n = (await this.ctx.db.select({ id: byoModels.id }).from(byoModels).where(eq(byoModels.studioId, u.studioId))).length;
    if (n >= MAX_MODELS) throw badRequest(`At most ${MAX_MODELS} custom models`);
    const { key } = await this.keyOf(p.id).catch(() => { throw keysUnavailable(); });
    let m: RawModel | null;
    try { m = await this.cached(`${p.id}|model|${b.ref}`, () => this.adapters[p.kind as ProviderKind].model(key, b.ref)); }
    catch (e) { if (e instanceof ProviderUnreachable) throw new ApiError(502, 'provider_unreachable', `Couldn't reach ${this.adapters[p.kind as ProviderKind].label} · try again`); throw e; }
    if (!m) throw notFound('Model on this provider');
    const now = Date.now();
    const row: ModelRow = { id: newId('c'), studioId: u.studioId, providerId: p.id, ref: m.ref, version: m.version, providerName: m.name,
      displayName: b.displayName ?? friendlyName(m.ref, m.name).slice(0, 60), kind: m.analysis.kind, enabled: false, members: true, fixedInputs: {},
      // One click (owner 2026-11-28): every use it's clearly made for is on from the start.
      analysis: { ...withUses(m.analysis, defaultUses({ analysis: m.analysis, kind: m.analysis.kind })), availability: m.availability ?? null },
      price: m.price, priceScale: 1, createdAt: now, updatedAt: now };
    await this.ctx.db.insert(byoModels).values(row);
    if (b.uses !== undefined || b.enabled) return this.patchModel(u, row.id, { ...(b.uses !== undefined ? { uses: b.uses } : {}), ...(b.enabled ? { enabled: true } : {}) });
    return this.modelView(row, p, await this.shown(u.studioId));
  }
  async models(u: AuthUser) {
    const rows = await this.ctx.db.select().from(byoModels).where(eq(byoModels.studioId, u.studioId));
    const ps = await this.ctx.db.select({ id: byoProviders.id, kind: byoProviders.kind }).from(byoProviders).where(eq(byoProviders.studioId, u.studioId));
    const shown = await this.shown(u.studioId);
    return { models: rows.sort((a, b) => a.createdAt - b.createdAt).map(r => this.modelView(r, ps.find(p => p.id === r.providerId), shown)) };
  }
  async patchModel(u: AuthUser, id: string, body: unknown) {
    const b = parse(PatchModelBody, body);
    const r = await this.modelRow(u, id);
    const next: ModelRow = { ...r, updatedAt: Date.now() };
    if (b.displayName !== undefined) next.displayName = b.displayName;
    if (b.priceScale !== undefined) next.priceScale = b.priceScale;
    if (b.kind !== undefined) next.kind = b.kind;
    // An owner's price replaces the provider's; a per-second one still bills on the clip's seconds when the model does.
    if (b.price !== undefined) next.price = b.price ? { ...b.price, source: 'owner', ...(b.price.basis === 'per_second' && r.price?.inputBilling ? { inputBilling: r.price.inputBilling } : {}) } : null;
    if (b.fixedInputs !== undefined) {
      const known = new Set(r.analysis.fields), mapped = new Set(Object.values(r.analysis.map));
      for (const k of Object.keys(b.fixedInputs)) {
        if (!known.has(k)) throw badRequest(`fixedInputs.${k}: not an input of this model`);
        if (mapped.has(k)) throw badRequest(`fixedInputs.${k}: MUSE fills this one`);
      }
      next.fixedInputs = Object.fromEntries(Object.entries({ ...r.fixedInputs, ...b.fixedInputs }).filter(([, v]) => v !== null && v !== ''));
    }
    if (next.kind === 'image' && next.price?.basis === 'per_second') throw badRequest('An image model is priced per run');
    if (b.uses !== undefined) {
      const bad = b.uses.find(u => !isUse(u));
      if (bad) throw badRequest(`uses: ${bad} isn't a mode a model can be used for`);
      for (const u of b.uses as Use[]) {
        const fit = useFit(next, u);
        if (!fit.capable) throw Object.assign(new ApiError(400, 'not_capable', `Can’t use ${shownName(r)} for ${u}: ${fit.why}`), { extra: { use: u, why: fit.why } });
      }
      next.analysis = withUses(next.analysis, b.uses as Use[]);
    }
    if (b.swap !== undefined) { // the older switch: adds or removes Swap from the uses
      const fit = swapFit(next);
      if (b.swap && !fit.capable) throw new ApiError(400, 'not_swappable', `Can’t use ${shownName(r)} for Swap: ${fit.why}`);
      const cur = usesOf(next).filter(u => u !== 'swap');
      next.analysis = withUses(next.analysis, b.swap ? [...cur, 'swap'] : cur);
    }
    if (b.enabled !== undefined) next.enabled = b.enabled;
    if (next.enabled) {
      const s = setupOf(next);
      if (!s.ready) throw new ApiError(409, 'needs_setup', `Set up ${s.missing.join(', ')} first`, );
      if (!next.price) throw new ApiError(400, 'price_required', 'Give this model a price (per run or per second) before switching it on');
      if (!usesOf(next).length) throw new ApiError(409, 'needs_setup', 'Pick at least one mode to use this model for');
      if (next.kind === 'video' && !next.analysis.inputs.prompt && !next.analysis.useForSwap) throw new ApiError(409, 'needs_setup', 'This model takes no prompt');
      if (next.analysis.videoRequired && !next.analysis.useForSwap) throw new ApiError(409, 'needs_setup', 'This model needs a source video: switch on “Use for Swap”');
    }
    const { id: _id, studioId: _s, ...set } = next;
    await this.ctx.db.update(byoModels).set(set).where(eq(byoModels.id, r.id));
    // The old "available to members" switch (apps before 4c) is now the model's hide-from-members flag.
    if (b.members !== undefined) await saveMemberRules(this.ctx, u, { hidden: { [r.id]: !b.members } });
    await this.ensure(u.studioId, true);
    const [p] = await this.ctx.db.select({ kind: byoProviders.kind }).from(byoProviders).where(eq(byoProviders.id, r.providerId));
    return this.modelView(next, p, await this.shown(u.studioId));
  }
  async removeModel(u: AuthUser, id: string) {
    const r = await this.modelRow(u, id);
    await this.ctx.db.delete(byoModels).where(eq(byoModels.id, r.id));
    await this.ensure(u.studioId, true);
  }

  // ------------------------------------------------------------------------------------------- the Suite registry
  /** A ready, enabled, priced video model as a Suite registry entry (priced in cost; the plan applies priceScale). */
  specOf(r: ModelRow, p: Pick<ProviderRow, 'id' | 'kind'>): ModelSpec {
    const a = r.analysis, price = r.price!, perSec = price.basis === 'per_second' ? price.costUsd : 0;
    // No resolution field: what it is known to make (MAGI-2: 1080p; read again for models added before), else Auto.
    const fixed = !a.map.resolution ? a.outputResolution ?? knownResolution(p.kind, r.ref) : null;
    const resolutions: Resolution[] = (a.inputs.resolutions.length ? a.inputs.resolutions : [fixed ?? 'auto']).map(x => ({ id: x, label: x === 'auto' ? 'Auto' : x, shortSide: shortSide(x), perSec: price.basis === 'per_second' ? price.perResolution?.[x] ?? perSec : perSec }));
    // Swap (owner 2026-11-28): New Swap's edit route: the clip into its video field, her pictures into its image field.
    const uses = usesOf(r);
    const ib = price.basis === 'per_second' ? price.inputBilling : undefined;
    const swap = uses.includes('swap') && swapFit(r).capable;
    const d = a.inputs.duration ?? { min: 1, max: 60 };
    const shots = !a.videoRequired && uses.includes('shot'); // only when Shot is on (a model that needs a source video makes none)
    const extend = uses.includes('extend') && useFit(r, 'extend').capable;
    return {
      id: r.id, name: shownName(r), provider: 'byo', ref: r.id, adapter: 'byo',
      // A model billed on the clip's seconds takes the clip within its billing limits (HappyWan: 2–45 s).
      ...(swap ? { edit: { sourceSeconds: (ib ? [ib.min, ib.max] : [Math.max(1, d.min), Math.max(d.min, d.max)]) as [number, number], maxImages: Math.max(1, a.inputs.referenceImages || (a.map.startImage ? 1 : 0)),
        keepsAudio: false, tested: false, defaultResolution: resolutions[0]!.id, needsCharacter: true, prompt: !!a.map.prompt,
        does: { background: a.map.prompt ? 'prompt' as const : 'no' as const, outfit: a.map.prompt ? 'prompt' as const : 'no' as const, character: 'yes' as const, look: a.map.prompt ? 'prompt' as const : 'no' as const, face: 'no' as const } } } : {}),
      modes: { text: shots && a.inputs.prompt && !a.startRequired, image: shots && a.inputs.startImage, reference: shots && a.inputs.referenceImages > 0 },
      // Extend by a frame bridge: the clip's last frame as its start image (its first as the end image, when it has one).
      ...(extend ? { extend: { after: 'frame' as const, ...(a.map.endImage ? { before: 'frame' as const } : {}), sourceSeconds: [0.5, 600] as [number, number] } } : {}),
      frames: { start: a.inputs.startImage, end: a.inputs.endImage, middle: 0, withRefs: a.inputs.startImage && a.inputs.referenceImages > 0 },
      refs: { images: a.inputs.referenceImages, videos: 0, audios: 0 },
      duration: a.inputs.duration ?? { min: 1, max: 60 }, resolutions, aspectRatios: a.inputs.aspectRatios.length ? a.inputs.aspectRatios : AR_ALL,
      audio: a.map.audio ? 'flag' : 'none', negativePrompt: a.inputs.negativePrompt, seed: a.inputs.seed,
      // WaveSpeed's models name references @image_1 / @video_1 (its MAGI-2 examples, 2026-11-28).
      camera: { vocab: 'generic', refStyle: p.kind === 'wavespeed' ? 'at' : 'none', referenceVideo: false }, lora: false,
      licence: { kind: 'hosted', name: 'Owner-added model' }, status: 'active',
      byo: { studioId: r.studioId, providerId: p.id, providerKind: p.kind, providerRef: r.ref, version: r.version, displayName: shownName(r), members: r.members,
        analysis: a, fixed: r.fixedInputs, perRunUsd: price.basis === 'per_run' ? price.costUsd : 0, perSecUsd: perSec, priceScale: r.priceScale, ...(ib ? { inputBilling: ib } : {}) },
    };
  }
  private usable = new Map<string, ModelRow & { providerKind: string }>();
  /** Loads the studio's enabled custom models into the Suite registry (again after `force` or every few seconds). */
  async ensure(studioId: string, force = false) {
    if (!force && Date.now() - (this.loadedAt.get(studioId) ?? 0) < LOAD_MS) return;
    const rows = await this.ctx.db.select().from(byoModels).where(and(eq(byoModels.studioId, studioId), eq(byoModels.enabled, true)));
    const ps = await this.ctx.db.select({ id: byoProviders.id, kind: byoProviders.kind }).from(byoProviders).where(eq(byoProviders.studioId, studioId));
    const shown = await this.shown(studioId);
    for (const [k, v] of this.usable) if (v.studioId === studioId) this.usable.delete(k);
    const video: ModelSpec[] = [];
    for (const r of rows) {
      const p = ps.find(x => x.id === r.providerId);
      if (!p || !r.price || !setupOf(r).ready) continue;
      const row = { ...r, members: shown(r.id) };
      this.usable.set(r.id, { ...row, providerKind: p.kind });
      if (r.kind === 'video') video.push(this.specOf(row, p));
    }
    setCustomModels(studioId, video);
    this.loadedAt.set(studioId, Date.now());
  }
  /** The enabled custom models this user may pick (members: those the owner hasn't hidden), member-safe. */
  async catalog(u: AuthUser) {
    await this.ensure(u.studioId);
    const rows = [...this.usable.values()].filter(r => r.studioId === u.studioId && (u.role === 'owner' || r.members));
    const names = u.role !== 'owner' && (await memberRules(this.ctx, u.studioId)).showProviderNames;
    // Labels "<Model> · <Provider>" (engines/labels.ts); members while the studio hides providers: the bare name, distinct.
    return labelList(rows.sort((a, b) => a.createdAt - b.createdAt).map(r => {
      const spec = r.kind === 'video' ? customModelsOf(u.studioId).find(m => m.id === r.id) : undefined;
      const price = { basis: r.price!.basis, usd: Math.round(r.price!.costUsd * r.priceScale * 10000) / 10000 };
      const base = { id: r.id, name: shownName(r), kind: r.kind as Kind, price, uses: usesOf(r),
        inputs: spec ? inputSlotsOf([spec]) : { start: false, end: false, middle: 0, images: Math.min(6, r.analysis.inputs.referenceImages), videos: 0, audio: false, framesWithRefs: false },
        minSeconds: spec?.duration.min ?? null, maxSeconds: spec?.duration.max ?? null, aspectRatios: spec?.aspectRatios ?? r.analysis.inputs.aspectRatios };
      return u.role === 'owner' ? { ...base, members: r.members, provider: r.providerKind } : names ? { ...base, provider: r.providerKind } : base;
    }), { showProviders: u.role === 'owner' || names });
  }
  /** Whether this user may run this custom model now (throws otherwise). */
  async checkUse(u: AuthUser, id: string, kind: Kind, use?: Use) {
    await this.ensure(u.studioId);
    const r = this.usable.get(id);
    if (!r || r.studioId !== u.studioId || r.kind !== kind || (u.role !== 'owner' && !r.members)) throw new ApiError(400, 'engine_unavailable', 'That model isn’t available');
    if (use && !usesOf(r).includes(use)) throw new ApiError(400, 'engine_not_allowed', `${shownName(r)} isn’t switched on for ${use} · turn it on in Settings → Providers`);
    return r;
  }

  // ------------------------------------------------------------------------------------------- running (server only)
  private videoProvider(): VideoProvider {
    const self = this;
    return {
      id: 'byo',
      configured: () => self.ready,
      async start(ref: string, input: Record<string, unknown>, hooks: StartHooks) {
        if (hooks.cancelled()) throw new ReplicateError('Cancelled', 'cancelled');
        const [r] = await self.ctx.db.select().from(byoModels).where(eq(byoModels.id, ref));
        if (!r || !r.enabled) throw new ReplicateError('the model was switched off', 'unavailable');
        const { key, p } = await self.keyOf(r.providerId);
        try {
          const h = await self.adapters[p.kind as ProviderKind].start(key, { ref: r.ref, version: r.version }, input);
          return JSON.stringify({ p: p.id, h });
        } catch (e) {
          // The owner's diagnostic names the provider and its model (not "byo"); the key never goes into it.
          if (e && typeof e === 'object') note(e, { provider: p.kind, model: r.ref, stage: 'submit' });
          if (e instanceof ReplicateError && e.detail) e.detail = e.detail.split(key).join('[redacted]');
          if (e instanceof ReplicateError && (e.status === 401 || e.status === 403) && e.kind === 'unavailable') await self.markInvalid(p.id);
          throw e;
        }
      },
      async get(id: string): Promise<ProviderStatus> {
        const { p, h } = JSON.parse(id) as { p: string; h: string };
        const k = await self.keyOf(p);
        const s = await self.adapters[k.p.kind as ProviderKind].get(k.key, h);
        if (s.error) { note(s.error, { provider: k.p.kind, stage: 'poll' }); if (s.error.detail) s.error.detail = s.error.detail.split(k.key).join('[redacted]'); }
        // Done: what it actually cost, where the provider tells this key (Muapi in its result; WaveSpeed billings, fal
        // billing events); else settled at the estimate.
        let costUsd: number | null = null;
        const ad = self.adapters[k.p.kind as ProviderKind];
        if (s.status === 'succeeded') costUsd = s.costUsd ?? (ad.cost ? await ad.cost(k.key, h).catch(() => null) : null);
        return { status: s.status, url: s.url ?? null, billedSeconds: null, error: s.error, ...(costUsd != null ? { costUsd } : {}) };
      },
      async cancel(id: string) {
        try { const { p, h } = JSON.parse(id) as { p: string; h: string }; const k = await self.keyOf(p); await self.adapters[k.p.kind as ProviderKind].cancel(k.key, h); }
        catch (e) { self.ctx.log.warn({ err: (e as Error).message }, 'byo cancel failed'); }
      },
      download: (url: string, file: string) => self.download(url, file),
    };
  }
  /** Outputs are public result URLs: fetched without any key. */
  async download(url: string, file: string) {
    if (!/^https?:\/\//.test(url)) throw new ReplicateError('the provider returned no file', 'failed');
    const res = await this.fetchFn(url, { signal: AbortSignal.timeout(10 * 60_000) }).catch(e => { throw note(new ReplicateError(`Couldn't download the result (${(e as Error).name})`, 'failed'), { stage: 'download' }); });
    if (!res.ok || !res.body) throw note(new ReplicateError(`Couldn't download the result (${res.status})`, 'failed', res.status), { stage: 'download' });
    await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(file));
  }

  /** One photo's price on a custom image model: its per-run cost × the markup. */
  async photoPerShot(studioId: string, id: string) {
    await this.ensure(studioId);
    const r = this.usable.get(id);
    if (!r || r.studioId !== studioId || r.kind !== 'image') throw new ApiError(400, 'engine_unavailable', 'That model isn’t available');
    return Math.round(r.price!.costUsd * r.priceScale * 10000) / 10000;
  }
  /** The Photo tab's model facts (owner 2026-11-14): its name, and the aspect ratios it takes (null = any width × height). */
  async photoShape(studioId: string, id: string): Promise<{ name: string; aspects: string[] | null; needsImage: boolean }> {
    await this.ensure(studioId);
    const r = this.usable.get(id);
    if (!r) return { name: 'Custom', aspects: null, needsImage: false };
    const a = r.analysis, fixed = (r.fixedInputs ?? {}) as Record<string, unknown>;
    const fixedAr = a.map.aspectRatio ? fixed[a.map.aspectRatio] : undefined;
    const aspects = typeof fixedAr === 'string' ? [fixedAr] : a.map.width && a.map.height ? null : a.map.aspectRatio && a.inputs.aspectRatios.length ? a.inputs.aspectRatios : null;
    // An image-edit model (its image input required) can't make a photo from words alone. An analysis stored before
    // refsRequired existed: a model named "…-edit" with an image input (Muapi's flux-2-dev-edit, seedream-…-edit).
    const needsImage = !!a.map.referenceImages && (a.refsRequired ?? /(^|[-_./])edit([-_.]|$)/i.test(r.ref));
    return { name: shownName(r), aspects, needsImage };
  }
  async photoCapacity(studioId: string, id: string) {
    await this.ensure(studioId);
    return Math.max(0, this.usable.get(id)?.analysis.inputs.referenceImages ?? 0);
  }
  /** Photos on a custom image model (ImageService's "byo" engine). In the suite's test mode nothing is called. */
  private imageEngine(): ImageEngine {
    const self = this;
    return {
      provider: 'byo' as EngineSelection['provider'],
      async generate(req: ImageRequest, sel: EngineSelection): Promise<ImageResult> {
        const [r] = await self.ctx.db.select().from(byoModels).where(eq(byoModels.id, sel.model));
        if (!r || !r.enabled || r.kind !== 'image' || !r.price) throw new ImageEngineError('That model isn’t available', 'engine_unavailable');
        const perImage = Math.round(r.price.costUsd * r.priceScale * 10000) / 10000;
        if (self.ctx.config.suiteMode === 'mock') {
          const pool = ['g_front', 'c_face', 'face', 'g_tq'];
          return { images: Array.from({ length: req.count }, (_, i) => ({ asset: pool[i % pool.length] })), seed: req.seed ?? 0, costUsd: self.ctx.config.SUITE_MOCK_CHARGE ? perImage * req.count : 0 };
        }
        let k;
        try { k = await self.keyOf(r.providerId); } catch { throw new ImageEngineError("The provider's key can't be used", 'engine_unavailable'); }
        const ad = self.adapters[k.p.kind as ProviderKind];
        const images: EngineImage[] = [];
        /** Each kept image's cost as the provider reported it (null: not reported, so the whole set settles at the estimate). */
        const reported: (number | null)[] = [];
        // Made images carry no bill of their own here: their cost (and one the provider made but we lost) is recorded.
        const fail = (e: ImageEngineError, paidToo = false) => { e.partial = images.slice(); e.wastedUsd = perImage * (images.length + (paidToo ? 1 : 0)); return e; };
        /** The owner's diagnostic (lib/failure.ts): this provider and model, the provider's own words (the key removed). */
        const diag = (e: unknown, stage: FailureStage) => providerFailure(e, { provider: k.p.kind, model: r.ref, stage, secrets: [k.key] });
        // Owner 2026-11-09: the largest size the model offers; a size it refuses for this shape (e.g. 2K at 9:16) steps down.
        const sizes = largestFirst(r.analysis, r.fixedInputs);
        for (let i = 0; i < req.count; i++) {
          for (let si = 0; ; si++) {
            const input = imageInput(r.analysis, r.fixedInputs, req, i);
            if (sizes.length && r.analysis.map.resolution) input[r.analysis.map.resolution] = sizes[si];
            const more = si + 1 < sizes.length;
            let h: string;
            try { h = await ad.start(k.key, { ref: r.ref, version: r.version }, input); }
            catch (e) {
              const re = e as ReplicateError;
              if (re.status === 401 || re.status === 403) await self.markInvalid(k.p.id);
              if (more && re.kind === 'failed' && (re.status ?? 0) >= 400 && (re.status ?? 0) < 500) {
                self.ctx.log.warn({ provider: k.p.kind, model: r.ref, size: sizes[si], failure: diag(e, 'submit') }, 'custom image model refused this size · trying the next one');
                continue;
              }
              // A provider that can't pay is said as such (it was "something went wrong" before, coordinator 2026-11-16).
              throw withFailure(fail(new ImageEngineError(re.message, re.kind === 'refused' ? 'provider_refused' : re.kind === 'rate_limited' ? 'provider_rate_limited'
                : re.kind === 'out_of_credit' ? 'provider_out_of_credit' : re.kind === 'unavailable' ? 'engine_unavailable' : undefined)), diag(e, 'submit'));
            }
            const t0 = Date.now();
            let retry = false;
            for (;;) {
              // A status check that didn't get through is asked again (the image may be on its way, and billed).
              const s = await ad.get(k.key, h).catch(() => ({ status: 'running' as const }));
              if (s.status === 'succeeded') {
                images.push({ url: s.url });
                reported.push(s.costUsd ?? (ad.cost ? await ad.cost(k.key, h).catch(() => null) : null));
                break;
              }
              if (s.status === 'failed' && more && s.error?.kind !== 'refused' && s.error?.kind !== 'out_of_credit') {
                self.ctx.log.warn({ provider: k.p.kind, model: r.ref, size: sizes[si], failure: diag(s.error, 'poll') }, 'custom image model failed at this size · trying the next one');
                retry = true; break;
              }
              if (s.status === 'failed' || s.status === 'canceled') {
                const err = s.error ?? new ReplicateError(s.status === 'canceled' ? 'the provider cancelled it' : 'failed', 'failed');
                throw withFailure(fail(new ImageEngineError(err.message, err.kind === 'refused' ? 'provider_refused' : err.kind === 'out_of_credit' ? 'provider_out_of_credit' : undefined),
                  !!(s.error as { paid?: boolean } | undefined)?.paid), diag(err, 'poll'));
              }
              // Our timeout: asked to cancel, but the provider may still finish and bill it (recorded as overhead).
              if (Date.now() - t0 > self.ctx.config.IMAGE_TIMEOUT_SEC * 1000) {
                await ad.cancel(k.key, h);
                throw withFailure(fail(new ImageEngineError('timed out'), true), diag(new ReplicateError(`no result after ${self.ctx.config.IMAGE_TIMEOUT_SEC}s`, 'timeout'), 'poll'));
              }
              await sleep(Math.min(1500, self.ctx.config.REPLICATE_POLL_MS));
            }
            if (!retry) break;
          }
        }
        // The provider's own charges (× the owner's price scale) when it reported every one; else the per-image price.
        if (images.length && reported.length === images.length && reported.every(c => c != null))
          return { images, seed: req.seed, costUsd: Math.round(reported.reduce((a, c) => a + c!, 0) * r.priceScale * 1e6) / 1e6, costActual: true };
        return { images, seed: req.seed, costUsd: perImage * images.length };
      },
    };
  }
}

/** Pixels a resolution id stands for ("2K", "1080p", "4 MP", "1024x1536"); 0 when unknown. */
export function resolutionRank(id: string): number {
  const s = id.trim().toLowerCase();
  let m = /^(\d+(?:\.\d+)?)\s*k$/.exec(s); if (m) return Number(m[1]) * 1000 * 1000;
  m = /^(\d+)\s*p$/.exec(s); if (m) return Number(m[1]) * Number(m[1]) * 16 / 9;
  m = /^(\d+(?:\.\d+)?)\s*mp$/.exec(s); if (m) return Number(m[1]) * 1e6;
  m = /^(\d+)\s*[x×*]\s*(\d+)$/.exec(s); if (m) return Number(m[1]) * Number(m[2]);
  return 0;
}
/** The model's sizes, largest first (only when it has a size choice and the owner didn't fix one). */
export function largestFirst(a: Analysis, fixed: Record<string, unknown>): string[] {
  if (!a.map.resolution || fixed[a.map.resolution] !== undefined) return [];
  const known = a.inputs.resolutions.filter(x => resolutionRank(x) > 0);
  return known.sort((x, y) => resolutionRank(y) - resolutionRank(x));
}

/** One photo's inputs on a custom image model. */
export function imageInput(a: Analysis, fixed: Record<string, unknown>, req: Pick<ImageRequest, 'prompt' | 'negative' | 'referenceImages' | 'width' | 'height' | 'seed'>, i = 0) {
  const map = a.map, input: Record<string, unknown> = { ...fixed };
  if (map.prompt) input[map.prompt] = req.prompt;
  if (map.negativePrompt && req.negative) input[map.negativePrompt] = req.negative;
  if (map.referenceImages && req.referenceImages.length)
    input[map.referenceImages] = a.shapes.referenceImages === 'single' ? req.referenceImages[0] : req.referenceImages.slice(0, Math.max(1, a.inputs.referenceImages));
  if (map.width && map.height) { input[map.width] = req.width; input[map.height] = req.height; }
  if (map.aspectRatio) {
    // The nearest ratio the model takes (owner 2026-11-14: the Photo tab's shapes map per model).
    const ar = a.inputs.aspectRatios.length ? nearestAspect(a.inputs.aspectRatios, req.width, req.height) : aspectFor(req.width, req.height);
    if (ar) input[map.aspectRatio] = ar;
  }
  if (map.seed && req.seed != null) input[map.seed] = req.seed + i;
  return input;
}

export type { Inputs, Price };
