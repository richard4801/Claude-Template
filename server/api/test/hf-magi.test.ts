// MAGI-2 on Higgsfield (owner 2026-11-28): shots and Swap (the clip as its reference video). Request bodies are checked
// against the schemas in assets/higgsfield/catalog.json; runs go to a FAKE Higgsfield on localhost. No real calls, no money.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { clips, ledger } from '../src/db/schema.js';
import { MAGI_NO_ACCESS, videoPurposes } from '../src/engines/purposes.js';
import { ReplicateError } from '../src/replicate/client.js';
import { failureOf } from '../src/services/replicateVideo.js';
import { buildInput } from '../src/suite/inputs.js';
import { HiggsfieldProvider, magiRefused } from '../src/suite/providers.js';
import { modelById, refFor } from '../src/suite/registry.js';
import { quoteBody, samplePlan } from '../src/suite/routes.js';
import { demoModel, makeApp, people, type Client } from './helpers.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
type Schema = { required?: string[]; properties: Record<string, { enum?: unknown[]; type?: string | string[]; minimum?: number; maximum?: number; maxItems?: number }>; additionalProperties?: boolean };
const CATALOG = JSON.parse(fs.readFileSync(path.join(HERE, '../assets/higgsfield/catalog.json'), 'utf8')) as { models: { ref: string; schema: Schema }[] };
const schemaOf = (ref: string) => { const m = CATALOG.models.find(x => x.ref === ref); if (!m) throw new Error(`no ${ref} in catalog.json`); return m.schema; };
/** The body fits the published schema: required fields there, no unknown field, enums and ranges kept. */
function fits(ref: string, body: Record<string, unknown>) {
  const s = schemaOf(ref);
  for (const r of s.required ?? []) expect(body, `${ref} needs ${r}`).toHaveProperty(r);
  for (const [k, v] of Object.entries(body)) {
    const p = s.properties[k];
    expect(p, `${ref} has no field ${k}`).toBeDefined();
    if (p!.enum) expect(p!.enum, `${ref}.${k}`).toContain(v);
    if (typeof v === 'number' && p!.minimum != null) expect(v).toBeGreaterThanOrEqual(p!.minimum);
    if (typeof v === 'number' && p!.maximum != null) expect(v).toBeLessThanOrEqual(p!.maximum);
    if (Array.isArray(v) && p!.maxItems != null) expect(v.length).toBeLessThanOrEqual(p!.maxItems);
  }
}
const U = { start: 'https://x/s.png', end: 'https://x/e.png', middle: [], refs: Array.from({ length: 12 }, (_, i) => `https://x/${i}.png`),
  videos: Array.from({ length: 6 }, (_, i) => `https://x/${i}.mp4`), audio: 'https://x/a.wav' };
const plan = (kind: 't2v' | 'i2v' | 'ref2v', o: Record<string, unknown> = {}) =>
  ({ prompt: 'She turns to the window.', seconds: 7.4, resolution: '1080p', aspect: '9:16', audio: true, kind, mode: kind === 'i2v' ? 'image' : kind === 'ref2v' ? 'reference' : 'text', params: {}, seed: 7, ...o }) as any;

describe('MAGI-2 · registry, request bodies, price', () => {
  const m = modelById('magi-2')!;
  it('is a Higgsfield model: three endpoints, 4–30 s, 1080p only, 25 fps, six aspects, $0.08/s known rate, priced live', () => {
    expect(m).toMatchObject({ provider: 'higgsfield', livePrice: true, adapter: 'hf-magi', duration: { min: 4, max: 30 }, fps: [25], audio: 'flag', seed: true });
    expect(m.family).toBeUndefined(); // no other route: a refusal never moves the shot
    expect(['t2v', 'i2v', 'ref2v'].map(k => refFor(m, k as 't2v'))).toEqual(['sand/magi-2/text-to-video', 'sand/magi-2/image-to-video', 'sand/magi-2/reference-to-video']);
    expect(m.resolutions.map(r => [r.id, r.perSec])).toEqual([['1080p', 0.08]]);
    expect(m.aspectRatios).toHaveLength(6);
    expect(m.aspectRatios).toEqual(expect.arrayContaining(['21:9', '16:9', '4:3', '1:1', '3:4', '9:16']));
    expect(m.refs).toMatchObject({ images: 10, videos: 5, audios: 5 });
    expect(m.notes).toContain('Video references guide motion; motion transfer is not a documented feature — testing.');
  });
  it('text-to-video: prompt, whole seconds, 1080p, aspect, sound, seed (nothing else)', () => {
    const b = buildInput(m, plan('t2v'), U);
    expect(b).toEqual({ prompt: 'She turns to the window.', duration: 7, resolution: '1080p', aspect_ratio: '9:16', generate_audio: true, seed: 7 });
    fits('sand/magi-2/text-to-video', b);
    expect(buildInput(m, plan('t2v', { seconds: 2 }), U).duration).toBe(4);
    expect(buildInput(m, plan('t2v', { seconds: 45 }), U).duration).toBe(30);
  });
  it('image-to-video: image_url (start) and end_image_url (end)', () => {
    const b = buildInput(m, plan('i2v'), U);
    expect(b).toMatchObject({ image_url: U.start, end_image_url: U.end, resolution: '1080p', aspect_ratio: '9:16' });
    fits('sand/magi-2/image-to-video', b);
    expect(buildInput(m, plan('i2v'), { ...U, end: undefined })).not.toHaveProperty('end_image_url');
  });
  it('reference-to-video: image_urls ≤ 10, video_urls ≤ 5, audio_urls; a blank prompt is left out', () => {
    const b = buildInput(m, plan('ref2v'), U);
    expect([(b.image_urls as string[]).length, (b.video_urls as string[]).length, b.audio_urls]).toEqual([10, 5, [U.audio]]);
    fits('sand/magi-2/reference-to-video', b);
    expect(buildInput(m, plan('ref2v', { prompt: '  ' }), U)).not.toHaveProperty('prompt');
  });
  it('the free quote body is the real request (placeholders for media) and fits the schema', () => {
    const p = samplePlan(m, '1080p');
    fits(refFor(m, p.kind), quoteBody(m, p));
  });
});

describe('MAGI-2 · a "contact sales" refusal is said plainly, not charged, not moved', () => {
  it('magiRefused: 403 / 404 and access words; never credit, busy, a bad key, a schema 422 or another model', () => {
    expect(magiRefused('sand/magi-2/text-to-video', 403, '{"detail":"Forbidden"}')).toBe(true);
    expect(magiRefused('sand/magi-2/image-to-video', 404, '')).toBe(true);
    expect(magiRefused('sand/magi-2/text-to-video', 400, '{"detail":"This model is available via contact sales"}')).toBe(true);
    expect(magiRefused('sand/magi-2/text-to-video', 422, '{"detail":"Model requires contact_sales"}')).toBe(true);
    expect(magiRefused('sand/magi-2/text-to-video', 422, '{"detail":"Additional properties are not allowed"}')).toBe(false);
    expect(magiRefused('sand/magi-2/text-to-video', 403, '{"detail":"Not enough credits"}')).toBe(false);
    expect(magiRefused('sand/magi-2/text-to-video', 401, '')).toBe(false);
    expect(magiRefused('sand/magi-2/text-to-video', 429, 'not available')).toBe(false);
    expect(magiRefused('alibaba/wan-3.0/text-to-video', 403, '')).toBe(false);
  });
  it('the provider throws MAGI_NO_ACCESS (unavailable); the job shows it as is (provider_no_access)', async () => {
    const calls: string[] = [];
    const fake = (status: number, detail: string) => (async (url: string) => { calls.push(String(url)); return new Response(JSON.stringify({ detail }), { status }); }) as unknown as typeof fetch;
    const ctx = { config: { HF_CREDENTIALS: 'id:secret', HIGGSFIELD_API_URL: 'https://hf.test' }, log: { warn() {} } } as any;
    const hooks = { cancelled: () => false };
    const e = await new HiggsfieldProvider(ctx, fake(403, 'Please contact sales to enable this model')).start('sand/magi-2/text-to-video', { prompt: 'x' }, hooks).catch(x => x);
    expect(e).toBeInstanceOf(ReplicateError);
    expect([e.message, e.kind]).toEqual([MAGI_NO_ACCESS, 'unavailable']);
    expect(failureOf(e)).toEqual({ message: MAGI_NO_ACCESS, code: 'provider_no_access', retryable: false });
    expect(MAGI_NO_ACCESS).toBe("MAGI-2 isn't open on our Higgsfield account yet · you weren't charged. Pick another model for now.");
    expect(calls).toEqual(['https://hf.test/sand/magi-2/text-to-video']); // one call, no retry elsewhere
    // Out of credit stays out of credit; a schema answer stays a request error with its fields.
    const credit = await new HiggsfieldProvider(ctx, fake(403, 'Not enough credits')).start('sand/magi-2/text-to-video', {}, hooks).catch(x => x);
    expect(credit.kind).toBe('out_of_credit');
    const bad = await new HiggsfieldProvider(ctx, fake(422, 'Additional properties are not allowed')).start('sand/magi-2/text-to-video', {}, hooks).catch(x => x);
    expect([bad.kind, bad.message]).toEqual(['failed', expect.stringContaining('Higgsfield rejected the request (422')]);
  });
});

describe('MAGI-2 · Swap by reference and a refused account (fake Higgsfield)', () => {
  let a: Awaited<ReturnType<typeof makeApp>>, owner: Client, server: http.Server, base = '', char: { id: string };
  const hf: { url: string; input: Record<string, unknown> }[] = [];
  let quote: number | null = null, start: 'refuse' | 'ok' = 'refuse';
  const other: string[] = [];
  beforeAll(async () => {
    server = http.createServer((q, res) => {
      let body = '';
      q.on('data', c => (body += c));
      q.on('end', () => {
        const url = q.url ?? '';
        const json = (s: number, o: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (!url.startsWith('/hf/')) { other.push(url); return json(401, {}); }
        if (q.headers.authorization !== 'Key hfid:hfsecret') return json(401, { detail: 'Invalid credentials' });
        if (q.method === 'POST' && url.startsWith('/hf/estimate/')) return quote == null ? json(403, { detail: 'Contact sales to use this model' }) : json(200, { usd: quote, currency: 'USD' });
        if (q.method === 'POST' && url.startsWith('/hf/sand/magi-2/')) {
          hf.push({ url: url.slice(3), input: JSON.parse(body) });
          if (start === 'refuse') return json(403, { detail: 'This model is available via contact sales' });
          return json(200, { status: 'queued', request_id: `r${hf.length}`, status_url: `${base}/hf/requests/r${hf.length}/status` });
        }
        json(404, {});
      });
    });
    await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    a = await makeApp({ SUITE_MODE: 'live', SUITE_POLL_MS: '10', REPLICATE_API_TOKEN: 'r8_x', REPLICATE_API_URL: `${base}/v1`, IMAGE_PROVIDER: 'simulated', BALANCE_MODE: 'simulated',
      HIGGSFIELD_API_URL: `${base}/hf`, HF_CREDENTIALS: 'hfid:hfsecret' });
    ({ owner } = await people(a, 0, { topUp: 100 }) as any);
    char = await demoModel(owner);
    const [o] = await a.ctx.db.execute(sql`select studio_id from users where id = ${owner.id}`).then((r: any) => r.rows ?? r);
    await a.ctx.db.insert(clips).values({ id: 'c_dance', studioId: o.studio_id, name: 'dance', durationSec: 9.6, width: 720, height: 1280, fps: 30, meta: {}, checks: [],
      storageKey: 'clips/dance.mp4', createdAt: Date.now() });
  });
  afterAll(async () => { await a?.close(); await new Promise(ok => server?.close(ok)); });

  it('is made for Swap: listed as native for the swap purpose', async () => {
    expect(videoPurposes(modelById('magi-2')!)).toEqual(expect.arrayContaining(['shot', 'swap', 'fill']));
    const list = (await owner.req('GET', '/v1/engines?purpose=swap')).body.engines as any[];
    expect(list.find(e => e.model === 'magi-2')).toMatchObject({ fit: 'native' });
  });
  it('a shot is priced from the quote, else at the known $0.08/s', async () => {
    const shot = { prompt: 'A walk on the beach.', engineModel: 'magi-2', resolution: '1080p', duration: 8, audio: false };
    quote = null;
    const known = await owner.req('POST', '/v1/suite/shots/estimate', shot);
    expect(known.status, JSON.stringify(known.body)).toBe(200);
    expect(known.body.estimate).toBeCloseTo(0.64, 6);
    expect(JSON.stringify(known.body)).toContain('Higgsfield gave no quote');
    quote = 0.6;
    expect((await owner.req('POST', '/v1/suite/shots/estimate', { ...shot, duration: 9 })).body.estimate).toBeCloseTo(0.6, 6);
    quote = null;
  });
  it('Swap: reference route (the clip as its reference video), the clip’s length, $0.08/s', async () => {
    const r = await owner.req('POST', '/v1/suite/shots/estimate', { mode: 'remix', clipId: 'c_dance', engineModel: 'magi-2', remix: { character: { kind: 'model', modelId: char.id } } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.remix.route).toBe('reference');
    expect(r.body.estimate).toBeCloseTo(0.08 * 10, 6); // 9.6 s → 10 whole seconds
  });
  it('a refused account: the run fails with the plain message, one call to MAGI-2 only, nothing charged', async () => {
    start = 'refuse';
    const r = await owner.req('POST', '/v1/suite/shots', { mode: 'remix', clipId: 'c_dance', engineModel: 'magi-2', remix: { character: { kind: 'model', modelId: char.id } } });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const id = r.body.job?.id ?? r.body.id;
    let j: any;
    for (let i = 0; i < 300; i++) {
      j = ((await owner.req('GET', '/v1/jobs')).body as any[]).find(x => x.id === id);
      if (j && j.state !== 'running' && j.state !== 'queued') break;
      await new Promise(ok => setTimeout(ok, 20));
    }
    expect(j.state).toBe('failed');
    expect(JSON.stringify(j)).toContain(MAGI_NO_ACCESS);
    expect(hf).toHaveLength(1);
    expect(hf[0]!.url).toBe('/sand/magi-2/reference-to-video');
    const b = hf[0]!.input;
    expect((b.video_urls as string[]).length).toBe(1);
    expect((b.image_urls as string[]).length).toBeGreaterThan(0);
    expect(b).toMatchObject({ duration: 10, resolution: '1080p', generate_audio: false });
    expect(String(b.prompt)).toMatch(/video 1|source video/i);
    fits('sand/magi-2/reference-to-video', b);
    expect(other.filter(u => /predictions|models/.test(u))).toEqual([]); // never moved to another provider
    expect(j.error).toBe(MAGI_NO_ACCESS);
    const settle = (await a.ctx.db.select().from(ledger).where(eq(ledger.jobId, j.id))).find(x => x.kind === 'settle' && x.amountUsd > 0);
    expect(settle).toBeUndefined();
  });
});
