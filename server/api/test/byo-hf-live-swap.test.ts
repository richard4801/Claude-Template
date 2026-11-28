// Owner 2026-11-28: "new model releases should already be available on the app since we have the API connection, and in
// Settings I should be able to add the models I want to use for Swap myself." Higgsfield's live model list (public
// pricing page + playground schemas, static catalog as fallback) and custom video models used for Swap. A FAKE
// Higgsfield on localhost: no real calls, no money.
import crypto from 'node:crypto';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { clips } from '../src/db/schema.js';
import { HiggsfieldAdapter, higgsfieldCatalog } from '../src/byo/adapters.js';
import { analyse } from '../src/byo/classify.js';
import { availabilityNote, HfLiveCatalog, parsePricing, schemaFromPlayground } from '../src/byo/hfCatalog.js';
import { setupOf, swapFit } from '../src/byo/service.js';
import { videoPurposes } from '../src/engines/purposes.js';
import { buildInput } from '../src/suite/inputs.js';
import { modelById } from '../src/suite/registry.js';
import { demoModel, makeApp, people, type Client } from './helpers.js';

const SECRET = crypto.randomBytes(32).toString('hex');
const KEY = 'hfid-server-1111:hfsecret-server-abcd';
/** A model released after the static catalog: only on the live list, its schema only on its playground page. */
const MOTION_X = { type: 'object', required: ['video_url', 'image_url'], additionalProperties: false, properties: {
  prompt: { type: 'string' }, video_url: { type: 'string', format: 'uri' }, image_url: { type: 'string', format: 'uri' },
  duration: { type: 'integer', minimum: 3, maximum: 20 }, resolution: { type: 'string', enum: ['720p'], default: '720p' } } };
/** A playground page as Higgsfield serves it: the markdown with the schema, JSON-escaped inside a script. */
const playground = (schema: object) => `<html><script>window.__d = {md:"# API\\n\\n${JSON.stringify(`### Input JSON Schema\n\n\`\`\`json\n${JSON.stringify(schema, null, 2)}\n\`\`\`\n`).slice(1, -1)}"}</script></html>`;
const mode = (slug: string, o: Record<string, unknown> = {}) => ({ slug, display_title: slug, output_type: 'video', operation_types: ['video2video'], availability_state: 'available',
  released_on: '2026-11-27', pricing: { primary: { amount: '0.05', currency: 'USD', unit: 'second' } }, ...o });

describe('the live list (unit)', () => {
  it('reads one row per endpoint, with availability and the list price; skips junk', () => {
    const rows = parsePricing([{ results: [{ modes: [mode('sand/magi-2/reference-to-video', { availability_state: 'contact_sales', pricing: { primary: { amount: '0.08', currency: 'USD', unit: 'second' } } }),
      mode('acme/motion-x/v1'), mode('bad ref with spaces'), mode('x/y', { output_type: 'audio' })] }] } as any]);
    expect(rows.map(r => [r.ref, r.availability, r.listPrice])).toEqual([['sand/magi-2/reference-to-video', 'contact_sales', { usd: 0.08, unit: 'second' }], ['acme/motion-x/v1', 'available', { usd: 0.05, unit: 'second' }]]);
    expect(availabilityNote('contact_sales')).toBe('Needs Higgsfield sales access');
    expect(availabilityNote('available')).toBeNull();
  });
  it('finds the schema in a playground page', () => {
    expect(schemaFromPlayground(playground(MOTION_X))).toEqual(MOTION_X);
    expect(schemaFromPlayground('<html>nothing here</html>')).toBeNull();
  });
  it('follows pages, keeps documented models the list doesn’t name, and falls back to the static list when the page is down', async () => {
    const st = higgsfieldCatalog();
    let down = false, hits = 0;
    const f = (async (url: string) => {
      hits++;
      if (down) return new Response('nope', { status: 503 });
      if (String(url).endsWith('p2')) return Response.json({ results: [{ modes: [mode('acme/two/v1')] }], next: null });
      return Response.json({ results: [{ modes: [mode('acme/motion-x/v1'), mode(st[0]!.ref)] }], next: 'https://pricing.test/p2' });
    }) as unknown as typeof fetch;
    const live = new HfLiveCatalog({ pricingUrl: 'https://pricing.test/p1', schemaPage: 'https://play.test/{ref}', ttlMs: 60_000, retryMs: 0, fetchFn: f });
    const l = await live.entries(st);
    expect(l.slice(0, 3).map(e => [e.ref, e.schemaFrom])).toEqual([['acme/motion-x/v1', 'none'], [st[0]!.ref, 'catalog'], ['acme/two/v1', 'none']]);
    expect(l.length).toBe(st.length + 2); // every documented model is still there
    expect(await live.entries(st)).toBe(l); // cached
    const fresh = new HfLiveCatalog({ pricingUrl: 'https://pricing.test/p1', schemaPage: 'https://play.test/{ref}', ttlMs: 60_000, retryMs: 0, fetchFn: f });
    down = true;
    const fb = await fresh.entries(st);
    expect(fb.map(e => e.ref)).toEqual(st.map(e => e.ref));
    expect(hits).toBeGreaterThan(2);
  });
});

describe('a custom model for Swap (unit)', () => {
  const a = analyse({}, MOTION_X as any, { category: 'x-to-video', text: 'Motion X' });
  it('the classifier finds the video input; a required one stays missing for shots until Swap is on', () => {
    expect(a).toMatchObject({ kind: 'video', map: { video: 'video_url', startImage: 'image_url', prompt: 'prompt' }, shapes: { video: 'single' }, videoRequired: true });
    expect(setupOf({ analysis: a, fixedInputs: {}, kind: 'video' }).missing).toEqual(['video_url']);
    expect(setupOf({ analysis: { ...a, useForSwap: true }, fixedInputs: {}, kind: 'video' })).toMatchObject({ ready: true, missing: [] });
  });
  it('Swap needs a video input AND an image input', () => {
    expect(swapFit({ analysis: a, kind: 'video' })).toEqual({ capable: true, why: null });
    const noImage = analyse({}, { type: 'object', properties: { prompt: { type: 'string' }, video_url: { type: 'string', format: 'uri' } } }, { category: 'x-to-video' });
    expect(swapFit({ analysis: noImage, kind: 'video' }).capable).toBe(false);
    const noVideo = analyse({}, { type: 'object', properties: { prompt: { type: 'string' }, image_urls: { type: 'array', items: { type: 'string', format: 'uri' } } } }, { category: 'x-to-video' });
    expect(swapFit({ analysis: noVideo, kind: 'video' })).toEqual({ capable: false, why: 'It takes no video input, so it can’t follow the clip' });
    expect(swapFit({ analysis: a, kind: 'image' }).capable).toBe(false);
  });
});

describe('Higgsfield live list + Swap on a custom model (fake Higgsfield)', () => {
  let a: Awaited<ReturnType<typeof makeApp>>, owner: Client, server: http.Server, base = '', char: { id: string };
  const calls: { method: string; url: string; body?: any }[] = [];
  beforeAll(async () => {
    server = http.createServer((q, res) => {
      let raw = '';
      q.on('data', c => (raw += c));
      q.on('end', () => {
        const url = q.url ?? '';
        calls.push({ method: q.method!, url, body: raw ? JSON.parse(raw) : undefined });
        const json = (s: number, o: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (url.startsWith('/pricing')) {
          if (q.headers.authorization) return json(400, { detail: 'no keys here' }); // the key never goes to public pages
          return json(200, { results: [{ modes: [mode('acme/motion-x/v1', { display_title: 'Motion X' }),
            mode('sand/magi-2/reference-to-video', { output_type: 'video', availability_state: 'contact_sales', display_title: 'MAGI-2 · Reference to Video', pricing: { primary: { amount: '0.08', currency: 'USD', unit: 'second' } } })] }], next: null });
        }
        if (url === '/play/acme/motion-x/v1') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(playground(MOTION_X)); return; }
        if (url.startsWith('/play/')) { res.writeHead(404); res.end(''); return; }
        if (q.headers.authorization !== `Key ${KEY}`) return json(401, { detail: 'Invalid credentials' });
        if (url === '/hf/estimate/higgsfield-ai/soul/v2/standard') return json(200, { usd: '0.003' }); // the key check
        if (url.startsWith('/hf/estimate/')) return json(422, { detail: 'no quote' }); // no quote: the list price stands in
        json(404, {});
      });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
    a = await makeApp({ SUITE_MODE: 'mock', PROVIDER_KEYS_SECRET: SECRET, HF_CREDENTIALS: KEY, HIGGSFIELD_API_URL: `${base}/hf`, REPLICATE_API_URL: `${base}/none`,
      IMAGE_PROVIDER: 'simulated', HIGGSFIELD_CATALOG_LIVE: 'on', HIGGSFIELD_PRICING_URL: `${base}/pricing`, HIGGSFIELD_SCHEMA_PAGE: `${base}/play/{ref}` });
    ({ owner } = await people(a, 0, { topUp: 100 }) as any);
    char = await demoModel(owner);
    const [o] = await a.ctx.db.execute(sql`select studio_id from users where id = ${owner.id}`).then((r: any) => r.rows ?? r);
    await a.ctx.db.insert(clips).values({ id: 'c_move', studioId: o.studio_id, name: 'move', durationSec: 7.4, width: 720, height: 1280, fps: 30, meta: {}, checks: [],
      storageKey: 'clips/move.mp4', createdAt: Date.now() });
  });
  afterAll(async () => { await a?.close(); await new Promise(r => server?.close(r)); });

  let pid = '';
  it('a new release shows up in Settings → Providers by itself, with its availability and list price; MAGI-2 says it needs sales access', async () => {
    const added = await owner.req('POST', '/v1/providers', { kind: 'higgsfield' });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    pid = added.body.id;
    const page = (await owner.req('GET', `/v1/providers/${pid}/models?kind=video&limit=50&q=motion`)).body;
    const mx = page.models.find((m: any) => m.ref === 'acme/motion-x/v1');
    expect(mx).toMatchObject({ kind: 'video', availability: 'available', availabilityNote: null, takesVideo: true, swap: { capable: true },
      price: { basis: 'per_second', costUsd: 0.05 }, missing: ['video_url'] });
    const magi = (await owner.req('GET', `/v1/providers/${pid}/models?q=magi`)).body.models.find((m: any) => m.ref === 'sand/magi-2/reference-to-video');
    expect(magi).toMatchObject({ availability: 'contact_sales', availabilityNote: 'Needs Higgsfield sales access', price: { basis: 'per_second', costUsd: 0.08 } });
    expect(calls.filter(c => c.url.startsWith('/pricing') || c.url.startsWith('/play/')).length).toBeGreaterThan(0);
  });
  let mid = '';
  it('added, Swap is on by itself (it needs a source video, so it can’t make shots); off again, it needs setup', async () => {
    const m = (await owner.req('POST', `/v1/providers/${pid}/models`, { ref: 'acme/motion-x/v1', displayName: 'Motion X' })).body;
    mid = m.id;
    expect(m).toMatchObject({ status: 'ready', missing: [], swap: { on: true, capable: true } });
    expect(m.uses.map((u: any) => [u.use, u.on, u.capable])).toEqual([['shot', false, false], ['swap', true, true], ['extend', false, false]]);
    expect(m.uses[0].why).toBe('It needs a source video, so it can’t make shots on its own');
    const off = (await owner.req('PATCH', `/v1/providers/models/${mid}`, { swap: false })).body;
    expect(off).toMatchObject({ status: 'needs_setup', missing: ['video_url'], swap: { on: false } });
    expect(off.setup).toEqual(expect.arrayContaining(['It needs a source video: switch on Swap']));
    expect((await owner.req('PATCH', `/v1/providers/models/${mid}`, { enabled: true })).body.code).toBe('needs_setup');
    expect((await owner.req('PATCH', `/v1/providers/models/${mid}`, { uses: ['shot'] })).body).toMatchObject({ code: 'not_capable' });
    const on = await owner.req('PATCH', `/v1/providers/models/${mid}`, { uses: ['swap'], enabled: true });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(on.body).toMatchObject({ enabled: true, status: 'ready', swap: { on: true } });
    const spec = modelById(mid)!;
    expect(spec.edit).toMatchObject({ sourceSeconds: [3, 20], maxImages: 1, needsCharacter: true });
    expect(spec.modes).toEqual({ text: false, image: false, reference: false }); // it needs a clip: no shots of its own
    expect(videoPurposes(spec)).toEqual(expect.arrayContaining(['swap']));
    const swap = (await owner.req('GET', '/v1/engines?purpose=swap')).body.engines as any[];
    expect(swap.find(e => e.model === mid)).toMatchObject({ fit: 'native' });
  });
  it('a Swap estimate on it: the clip goes as the edit, priced at its rate × the clip’s seconds', async () => {
    const r = await owner.req('POST', '/v1/suite/shots/estimate', { mode: 'remix', clipId: 'c_move', engineModel: mid, remix: { character: { kind: 'model', modelId: char.id } } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.remix.route).toBe('edit');
    expect(r.body.estimate).toBeCloseTo(0.05 * 7.4, 6); // the clip's 7.4 s at its $0.05/s
  });
  it('the request: the clip into video_url, her picture into image_url, nothing outside the schema', () => {
    const m = modelById(mid)!;
    const body = buildInput(m, { prompt: 'Same moves, her look.', seconds: 7.4, resolution: '720p', aspect: '9:16', audio: false, kind: 'guide', mode: 'remix', params: {} } as any,
      { middle: [], refs: ['https://x/her.jpg'], videos: ['https://x/clip.mp4'] });
    expect(body).toMatchObject({ prompt: 'Same moves, her look.', video_url: 'https://x/clip.mp4', image_url: 'https://x/her.jpg' });
    for (const k of Object.keys(body)) expect(MOTION_X.properties).toHaveProperty(k);
  });
  it('“Use for Swap” is refused for a model without a video input', async () => {
    const mk = (await owner.req('POST', `/v1/providers/${pid}/models`, { ref: 'kling-video/v2.6/pro/text-to-video' })).body;
    const r = await owner.req('PATCH', `/v1/providers/models/${mk.id}`, { swap: true });
    expect([r.status, r.body.code]).toEqual([400, 'not_swappable']);
  });
  it('the static catalog alone when live is off (tests, or the owner’s choice): the adapter reads no page', async () => {
    const seen: string[] = [];
    const ad = new HiggsfieldAdapter(() => `${base}/hf`, (async (u: string) => { seen.push(String(u)); return new Response('{}', { status: 500 }); }) as unknown as typeof fetch);
    const p = await ad.search(KEY, { q: 'genjutsu motion', kind: 'video', limit: 5 });
    expect(p.models.length).toBeGreaterThan(0);
    expect(seen.every(u => u.includes('/hf/estimate/'))).toBe(true);
  });
});
