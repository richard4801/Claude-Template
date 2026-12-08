// Bring your own provider · WaveSpeed (owner 2026-11-28: MAGI-2 pay-as-you-go; Higgsfield's MAGI-2 is enterprise-only).
// Against a FAKE WaveSpeed on localhost shaped like its docs (wavespeed.ai/docs, the MAGI-2 llms.txt pages): no real
// key, no real calls, no money.
import crypto from 'node:crypto';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { clips, generatedImages, outfits } from '../src/db/schema.js';
import { eq } from 'drizzle-orm';
import { WAVESPEED_CURATED, WaveSpeedAdapter, wavespeedError, wavespeedSchema } from '../src/byo/adapters.js';
import { analyse } from '../src/byo/classify.js';
import { swapFit } from '../src/byo/service.js';
import { buildInput } from '../src/suite/inputs.js';
import { modelById } from '../src/suite/registry.js';
import { demoModel, makeApp, people, type Client } from './helpers.js';
import { friendlyName, nameFromRef } from '../src/byo/names.js';

const SECRET = crypto.randomBytes(32).toString('hex');
const KEY = 'ws-good-key-0123456789abcdef';
const BILLING_KEY = 'ws-billing-key-0123456789';
const R2V = 'sand-ai/magi-2/reference-to-video';
const curated = (id: string) => WAVESPEED_CURATED.find(c => c.model_id === id)!;
const analysisOf = (id: string) => analyse({}, wavespeedSchema(curated(id).request_schema), { category: 'x-to-video', text: id });

describe('WaveSpeed · MAGI-2 schemas (as its model pages document them)', () => {
  it('reference-to-video: prompt, images (≤ 10) as references, videos as the video input, duration 4–30, sound', () => {
    const a = analysisOf(R2V);
    expect(a).toMatchObject({ kind: 'video', map: { prompt: 'prompt', referenceImages: 'images', video: 'videos', duration: 'duration', aspectRatio: 'aspect_ratio', audio: 'generate_audio' },
      shapes: { referenceImages: 'array', video: 'array' }, videoRequired: false, missing: [] });
    expect(a.inputs).toMatchObject({ referenceImages: 10, duration: { min: 4, max: 30 }, aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'] });
    expect(swapFit({ analysis: a, kind: 'video' })).toEqual({ capable: true, why: null });
  });
  it('image-to-video: image is the start frame, last_image the end frame; text-to-video: words only', () => {
    expect(analysisOf('sand-ai/magi-2/image-to-video').map).toMatchObject({ startImage: 'image', endImage: 'last_image', prompt: 'prompt' });
    expect(swapFit({ analysis: analysisOf('sand-ai/magi-2/text-to-video'), kind: 'video' }).capable).toBe(false);
  });
  it('refusals said plainly: bad key, a key whose role can’t run models, no credit, content check, busy, down, bad input', () => {
    expect(wavespeedError(401, '{"code":401,"message":"Missing API key."}')).toMatchObject({ kind: 'unavailable', message: "WaveSpeed refused the studio's key" });
    expect(wavespeedError(403, '{"code":403,"message":"This API key was created by a Billing member, which cannot run models or read predictions.","error_code":"API_KEY_PERMISSION_FORBIDDEN"}'))
      .toMatchObject({ kind: 'unavailable', message: expect.stringMatching(/^WaveSpeed won't run models with this key \(This API key was created by a Billing member/) });
    expect(wavespeedError(400, '{"code":1407,"message":"insufficient_credits"}')).toMatchObject({ kind: 'out_of_credit', message: 'WaveSpeed is out of credit' });
    expect(wavespeedError(400, '{"code":1200,"message":"The content contains sensitive information."}').kind).toBe('refused');
    expect(wavespeedError(429, '{"code":429,"message":"Too many requests"}').kind).toBe('rate_limited');
    expect(wavespeedError(503, '').kind).toBe('unavailable');
    expect(wavespeedError(400, '{"code":1401,"message":"duration must be between 4 and 30"}')).toMatchObject({ kind: 'failed', message: 'WaveSpeed rejected the request (400: duration must be between 4 and 30)' });
  });
});

describe('WaveSpeed against a FAKE WaveSpeed', () => {
  let server: http.Server, base = '';
  const calls: { method: string; url: string; auth?: string; body?: any }[] = [];
  const runs = new Map<string, any>();
  let listDown = false;
  beforeAll(async () => {
    server = http.createServer((q, res) => {
      let raw = '';
      q.on('data', c => (raw += c));
      q.on('end', () => {
        const url = q.url ?? '', auth = q.headers.authorization;
        const body = raw ? JSON.parse(raw) : undefined;
        calls.push({ method: q.method!, url, auth, body });
        const json = (s: number, o: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (url === '/out.mp4') { res.writeHead(200, { 'content-type': 'video/mp4' }); res.end('mp4'); return; }
        const key = auth?.startsWith('Bearer ') ? auth.slice(7) : '';
        if (key !== KEY && key !== BILLING_KEY) return json(401, { code: 401, message: 'Missing API key. Send it as: Authorization: Bearer <your API key>.' });
        const sub = url.replace(/^\/api\/v3/, '');
        if (sub === '/balance') return json(200, { code: 200, message: 'success', data: { balance: 50.25 } });
        if (key === BILLING_KEY) return json(403, { code: 403, message: 'This API key was created by a Billing member, which cannot run models or read predictions.', error_code: 'API_KEY_PERMISSION_FORBIDDEN' });
        if (sub === '/models') {
          if (listDown) return json(500, { code: 5000, message: 'Internal Error' });
          return json(200, { code: 200, message: 'success', data: [
            { model_id: R2V, name: R2V, base_price: 0.4, type: 'reference-to-video', description: 'MAGI-2 reference to video',
              api_schema: { api_schemas: [{ type: 'model_run', method: 'POST', api_path: `/api/v3/${R2V}`, request_schema: curated(R2V).request_schema }] } },
            { model_id: 'bytedance/seedance-2.5/image-to-video', name: 'bytedance/seedance-2.5/image-to-video', base_price: 0.5, type: 'image-to-video', description: 'Seedance',
              api_schema: { api_schemas: [{ type: 'model_run', request_schema: { type: 'object', required: ['image', 'prompt'], properties: { image: { type: 'string' }, prompt: { type: 'string' } } } }] } },
            { model_id: 'wavespeed-ai/z-image/turbo', name: 'Z-Image Turbo', base_price: 0.005, type: 'text-to-image', description: 'fast images',
              api_schema: { api_schemas: [{ type: 'model_run', request_schema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' }, size: { type: 'string', enum: ['1024*1024'] } } } }] } },
            { model_id: 'wavespeed-ai/qwen-image/edit-plus', name: 'Qwen Image Edit Plus', base_price: 0.02, type: 'image-to-image', description: 'edit with references',
              api_schema: { api_schemas: [{ type: 'model_run', request_schema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' },
                images: { type: 'array', items: { type: 'string' }, maxItems: 3 }, size: { type: 'string', enum: ['1024*1536'] } } } }] } },
            { model_id: 'alibaba/happywan/motion-control', name: 'alibaba/happywan/motion-control', base_price: 0.5, type: 'motion-control', description: 'Transfers the motion of a reference video onto a character',
              api_schema: { api_schemas: [{ type: 'model_run', request_schema: { type: 'object', required: ['video'], properties: { video: { type: 'string' },
                reference_images: { type: 'array', items: { type: 'string' }, maxItems: 50 }, prompt: { type: 'string' }, resolution: { type: 'string', enum: ['480p', '720p', '1080p'] } } } }] } },
            { model_id: 'some/llm', name: 'An LLM', type: 'text-to-text' },
          ] });
        }
        if (sub === '/model/price') {
          const d = Number(body?.input?.duration ?? 5);
          return body?.model_id === R2V ? json(200, { code: 200, message: 'success', data: { model_id: R2V, price: d * 0.08, discounted_price: d * 0.08, discount_rate: 100, currency: 'USD' } })
            : json(400, { code: 4005, message: 'Failed to retrieve model pricing.' });
        }
        let m = /^\/predictions\/([^/]+)\/result$/.exec(sub);
        if (m) { const r = runs.get(m[1]!); return r ? json(200, { code: 200, message: 'success', data: r }) : json(404, { code: 404, message: 'not found' }); }
        if (q.method === 'POST' && sub === `/${R2V}`) {
          const p = String(body?.prompt ?? '');
          if (/BROKE/.test(p)) return json(400, { code: 1407, message: 'insufficient_credits' });
          if (/BUSY/.test(p)) return json(429, { code: 429, message: 'Too many requests' });
          const id = `pred_${crypto.randomBytes(6).toString('hex')}`;
          runs.set(id, /NSFW/.test(p) ? { id, status: 'failed', code: 1200, error: 'The content contains sensitive information.', outputs: [] }
            : /NOCREDITLATER/.test(p) ? { id, status: 'failed', code: 1407, error: 'insufficient_credits', outputs: [] }
            : /HOLD/.test(p) ? { id, status: 'processing', outputs: [] }
            : { id, status: 'completed', outputs: [`${base}/out.mp4`] });
          return json(200, { code: 200, message: 'success', data: { id, model: R2V, status: 'created', urls: { get: `https://evil.example/${id}` } } });
        }
        json(404, { code: 404, message: 'not found' });
      });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  afterAll(() => { server?.close(); });

  const ad = () => new WaveSpeedAdapter(() => `${base}/api/v3`);
  it('validate: the free balance call with Bearer auth; a bad key or a Billing-only key is invalid; down is unreachable', async () => {
    expect(await ad().validate(KEY)).toBe('ok');
    expect(calls.at(-1)).toMatchObject({ method: 'GET', url: '/api/v3/balance', auth: `Bearer ${KEY}` });
    expect(await ad().validate('nope-nope-nope')).toBe('invalid');
    await expect(new WaveSpeedAdapter(() => 'http://127.0.0.1:1/api/v3').validate(KEY)).rejects.toThrow(/wavespeed unreachable/);
  });
  it('browse: the account’s video and image models (no LLMs), MAGI-2 priced per second from the free price API', async () => {
    const p = await ad().search(KEY, { limit: 20 });
    expect(p.models.map(m => m.ref)).toEqual(expect.arrayContaining([R2V, 'wavespeed-ai/z-image/turbo', 'sand-ai/magi-2/text-to-video', 'sand-ai/magi-2/image-to-video']));
    expect(p.models.map(m => m.ref)).not.toContain('some/llm');
    // A type the preset doesn't map (owner 2026-12-08: HappyWan Motion Control was missing): kept, read as video, Swap-capable.
    const mc = p.models.find(m => m.ref === 'alibaba/happywan/motion-control')!;
    expect(mc.analysis.kind).toBe('video');
    expect(swapFit({ analysis: mc.analysis, kind: 'video' }).capable).toBe(true);
    expect(p.models.find(m => m.ref === R2V)!.price).toEqual({ basis: 'per_second', costUsd: 0.08, source: 'provider', from: 'quote' });
    // Listed by its id only: the curated name, else one made from the id.
    expect(p.models.find(m => m.ref === R2V)!.name).toBe('MAGI-2 · Reference to Video');
    expect(p.models.find(m => m.ref === 'bytedance/seedance-2.5/image-to-video')!.name).toBe('Seedance 2.5 · Image to Video');
    expect(p.models.find(m => m.ref === 'wavespeed-ai/z-image/turbo')!.name).toBe('Z-Image Turbo');
    expect(calls.filter(c => c.url === '/api/v3/model/price').map(c => c.body.input.duration).sort()).toEqual(expect.arrayContaining([4, 30]));
    expect((await ad().search(KEY, { q: 'magi', kind: 'video', limit: 20 })).models.every(m => m.ref.startsWith('sand-ai/magi-2/'))).toBe(true);
  });
  it('the model list down: the curated MAGI-2 endpoints at their known $0.08/s', async () => {
    listDown = true;
    try {
      const m = await ad().model(KEY, 'sand-ai/magi-2/image-to-video');
      expect(m).toMatchObject({ ref: 'sand-ai/magi-2/image-to-video', analysis: { kind: 'video' }, price: { basis: 'per_second', costUsd: 0.08 } });
    } finally { listDown = false; }
  });
  it('a run: POST /api/v3/{model-id}, polled on the documented result URL (never the URL in the answer), outputs[0]', async () => {
    const h = await ad().start(KEY, { ref: R2V }, { prompt: 'She dances like @video_1', images: ['https://x/a.jpg'], videos: ['https://x/v.mp4'], duration: 8 });
    expect(calls.at(-1)).toMatchObject({ method: 'POST', url: `/api/v3/${R2V}`, auth: `Bearer ${KEY}` });
    const s = await ad().get(KEY, h);
    expect(s).toEqual({ status: 'succeeded', url: `${base}/out.mp4` });
    expect(calls.some(c => c.url.includes('evil'))).toBe(false);
    expect(calls.at(-1)!.url).toMatch(/^\/api\/v3\/predictions\/pred_[0-9a-f]+\/result$/);
    expect((await ad().get(KEY, await ad().start(KEY, { ref: R2V }, { prompt: 'HOLD' }))).status).toBe('running');
  });
  it('each refusal, at submit and while running', async () => {
    await expect(ad().start(KEY, { ref: R2V }, { prompt: 'BROKE' })).rejects.toMatchObject({ kind: 'out_of_credit', message: 'WaveSpeed is out of credit' });
    await expect(ad().start(KEY, { ref: R2V }, { prompt: 'BUSY' })).rejects.toMatchObject({ kind: 'rate_limited' });
    await expect(ad().start('bad-key-bad-key', { ref: R2V }, { prompt: 'x' })).rejects.toMatchObject({ kind: 'unavailable', message: "WaveSpeed refused the studio's key" });
    await expect(ad().start(BILLING_KEY, { ref: R2V }, { prompt: 'x' })).rejects.toMatchObject({ kind: 'unavailable', message: expect.stringContaining("won't run models with this key") });
    const nsfw = await ad().get(KEY, await ad().start(KEY, { ref: R2V }, { prompt: 'NSFW' }));
    expect(nsfw).toMatchObject({ status: 'failed', error: { kind: 'refused' } });
    const broke = await ad().get(KEY, await ad().start(KEY, { ref: R2V }, { prompt: 'NOCREDITLATER' }));
    expect(broke).toMatchObject({ status: 'failed', error: { kind: 'out_of_credit', message: 'WaveSpeed is out of credit' } });
    expect(ad().validRef('../etc/passwd')).toBe(false);
  });

  describe('in MUSE: Settings → Providers, then Swap on MAGI-2 (mock suite)', () => {
    let a: Awaited<ReturnType<typeof makeApp>>, owner: Client, char: { id: string }, pid = '', mid = '';
    beforeAll(async () => {
      a = await makeApp({ SUITE_MODE: 'mock', PROVIDER_KEYS_SECRET: SECRET, WAVESPEED_API_URL: `${base}/api/v3`, REPLICATE_API_URL: `${base}/none`, IMAGE_PROVIDER: 'simulated' });
      ({ owner } = await people(a, 0, { topUp: 100 }) as any);
      char = await demoModel(owner);
      const [o] = await a.ctx.db.execute(sql`select studio_id from users where id = ${owner.id}`).then((r: any) => r.rows ?? r);
      await a.ctx.db.insert(clips).values({ id: 'c_ws', studioId: o.studio_id, name: 'dance', durationSec: 9, width: 720, height: 1280, fps: 30, meta: {}, checks: [],
        storageKey: 'clips/ws.mp4', createdAt: Date.now() });
    });
    afterAll(async () => { await a?.close(); });

    it('WaveSpeed is a provider kind the owner can add with a pasted key (stored, never returned)', async () => {
      const kinds = (await owner.req('GET', '/v1/providers/kinds')).body.kinds;
      expect(kinds.find((k: any) => k.kind === 'wavespeed')).toMatchObject({ label: 'WaveSpeed', keyUrl: 'https://wavespeed.ai/accesskey' });
      expect((await owner.req('POST', '/v1/providers', { kind: 'wavespeed' })).status).toBe(400); // no server key: paste one
      expect((await owner.req('POST', '/v1/providers', { kind: 'wavespeed', apiKey: 'nope-nope-nope' })).body.code).toBe('invalid_key');
      const p = await owner.req('POST', '/v1/providers', { kind: 'wavespeed', apiKey: KEY });
      expect(p.status, JSON.stringify(p.body)).toBe(201);
      expect(p.body).toMatchObject({ kind: 'wavespeed', label: 'WaveSpeed', keyLast4: `…${KEY.slice(-4)}` });
      expect(JSON.stringify((await owner.req('GET', '/v1/providers')).body)).not.toContain(KEY);
      pid = p.body.id;
    });
    it('MAGI-2 reference-to-video: added, Use for Swap on, priced $0.08/s; the remix goes as videos + images with @ tokens', async () => {
      const m = (await owner.req('POST', `/v1/providers/${pid}/models`, { ref: R2V, displayName: 'MAGI-2' })).body;
      mid = m.id;
      // One click: Shot and Swap are on from the start (it takes words, pictures and a video).
      expect(m).toMatchObject({ displayName: 'MAGI-2', label: 'MAGI-2 · WaveSpeed' });
      const plain = (await owner.req('POST', `/v1/providers/${pid}/models`, { ref: 'sand-ai/magi-2/image-to-video' })).body;
      expect(plain).toMatchObject({ displayName: 'MAGI-2 · Image to Video', label: 'MAGI-2 · Image to Video · WaveSpeed' });
      // Added before readable names (its display name is just the id): shown readable at read time.
      await owner.req('PATCH', `/v1/providers/models/${plain.id}`, { displayName: 'sand-ai/magi-2/image-to-video' });
      expect((await owner.req('GET', '/v1/providers/models')).body.models.find((x: any) => x.id === plain.id)).toMatchObject({ displayName: 'MAGI-2 · Image to Video' });
      expect(m).toMatchObject({ kind: 'video', status: 'ready', takesVideo: true, swap: { on: true, capable: true }, price: { basis: 'per_second', costUsd: 0.08 } });
      expect(m.uses.map((u: any) => [u.use, u.on])).toEqual([['shot', true], ['swap', true], ['extend', false]]);
      const on = await owner.req('PATCH', `/v1/providers/models/${mid}`, { swap: true, enabled: true });
      expect(on.status, JSON.stringify(on.body)).toBe(200);
      const spec = modelById(mid)!;
      expect(spec.camera.refStyle).toBe('at');
      // No resolution field, but MAGI-2 makes 1080p: the pill and the summary read 1080p (fixed), never "auto".
      expect(spec.resolutions.map(r => [r.id, r.label])).toEqual([['1080p', '1080p']]);
      const rm = (await owner.req('POST', '/v1/suite/remix/models', { clipId: 'c_ws', remix: { character: { kind: 'model', modelId: char.id } } })).body;
      expect(rm.models.find((x: any) => x.model === mid)).toMatchObject({ limits: { resolutions: ['1080p'], resolutionFixed: true }, price: { resolution: '1080p' } });
      expect((await owner.req('GET', '/v1/engines?purpose=swap')).body.engines.find((e: any) => e.model === mid).limits).toMatchObject({ resolutions: [{ id: '1080p', label: '1080p' }], resolutionFixed: true });
      expect((await owner.req('GET', '/v1/providers/models')).body.models.find((x: any) => x.id === mid).outputResolution).toBe('1080p');
      expect(spec.modes).toMatchObject({ text: true, reference: true }); // also a shot model
      const est = await owner.req('POST', '/v1/suite/shots/estimate', { mode: 'remix', clipId: 'c_ws', engineModel: mid, remix: { character: { kind: 'model', modelId: char.id } } });
      expect(est.status, JSON.stringify(est.body)).toBe(200);
      expect(est.body.remix.route).toBe('edit');
      expect(est.body.estimate).toBeCloseTo(0.08 * 9, 6);
      expect(est.body.prompt ?? JSON.stringify(est.body)).toMatch(/@video_1/);
      const body = buildInput(spec, { prompt: 'Copy the moves of @video_1 onto @image_1.', seconds: 9, resolution: 'auto', aspect: '9:16', audio: false, kind: 'guide', mode: 'remix', params: {} } as any,
        { middle: [], refs: ['https://x/her1.jpg', 'https://x/her2.jpg'], videos: ['https://x/clip.mp4'] });
      expect(body).toEqual({ prompt: 'Copy the moves of @video_1 onto @image_1.', images: ['https://x/her1.jpg', 'https://x/her2.jpg'], videos: ['https://x/clip.mp4'],
        duration: 9, aspect_ratio: '9:16', generate_audio: false });
      for (const k of Object.keys(body)) expect(curated(R2V).request_schema.properties).toHaveProperty(k);
      const swap = (await owner.req('GET', '/v1/engines?purpose=swap')).body.engines as any[];
      expect(swap.find(e => e.model === mid)).toMatchObject({ fit: 'native' });
    });
    it('image models: their uses on by what they take; they run Photo, Outfits and Character photos end to end; a use that is off is refused', async () => {
      const edit = (await owner.req('POST', `/v1/providers/${pid}/models`, { ref: 'wavespeed-ai/qwen-image/edit-plus', displayName: 'Qwen Edit' })).body;
      expect(edit.uses.map((u: any) => [u.use, u.on])).toEqual([['photo', true], ['outfit', true], ['character', true], ['plate', true]]);
      // Adding with uses and on in one call; a use it can't do is refused (nothing half-made is left switched on).
      const refused = await owner.req('POST', `/v1/providers/${pid}/models`, { ref: 'wavespeed-ai/z-image/turbo', displayName: 'Turbo', uses: ['outfit'] });
      expect([refused.status, refused.body.code]).toEqual([400, 'not_capable']);
      const turbo = (await owner.req('POST', `/v1/providers/${pid}/models`, { ref: 'wavespeed-ai/z-image/turbo', displayName: 'Turbo' })).body;
      expect(turbo.uses.map((u: any) => [u.use, u.on])).toEqual([['photo', true], ['outfit', false], ['character', false], ['plate', true]]);
      expect(turbo.uses.find((u: any) => u.use === 'outfit').why).toBe('It takes no image input, so her look can’t be kept');
      for (const m of [edit, turbo]) {
        const r = await owner.req('PATCH', `/v1/providers/models/${m.id}`, { enabled: true, ...(m.price ? {} : { price: { basis: 'per_run', costUsd: 0.02 } }) });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
      }
      // Character photos: priced on the custom model (dry run), refused on one whose Character use is off.
      const fill = await owner.req('POST', `/v1/models/${char.id}/fill-angles`, { imageModel: edit.id, dryRun: true });
      expect(fill.status, JSON.stringify(fill.body)).toBe(200);
      expect(fill.body.perShot).toBeCloseTo(0.02, 6);
      expect((await owner.req('POST', `/v1/models/${char.id}/fill-angles`, { imageModel: turbo.id, dryRun: true })).body.code).toBe('engine_not_allowed');
      // An outfit set made on it (the mock suite's custom image engine returns stills: no provider call).
      const o = await owner.req('POST', '/v1/outfits', { modelId: char.id, name: 'Red', mode: 'describe', description: 'a red silk dress', imageModel: edit.id });
      expect(o.status, JSON.stringify(o.body)).toBe(200);
      let row: any;
      for (let i = 0; i < 300; i++) { [row] = await a.ctx.db.select().from(outfits).where(eq(outfits.id, o.body.id)); if (row?.state !== 'generating') break; await new Promise(ok => setTimeout(ok, 20)); }
      expect(row.state).not.toBe('generating');
      const made = await a.ctx.db.select().from(generatedImages).where(eq(generatedImages.refId, o.body.id));
      expect(made.length).toBeGreaterThan(0);
      expect(made.every(x => x.provider === 'byo' && x.model === edit.id)).toBe(true);
      expect((await owner.req('POST', '/v1/outfits', { modelId: char.id, name: 'Blue', mode: 'describe', description: 'blue', imageModel: turbo.id })).body.code).toBe('engine_not_allowed');
      // Photo: on for both; switched off, the Photo tab refuses it.
      expect((await owner.req('POST', '/v1/suite/photos/estimate', { modelId: char.id, prompt: 'On the pier', count: 1, imageModel: turbo.id })).status).toBe(200);
      await owner.req('PATCH', `/v1/providers/models/${turbo.id}`, { uses: ['plate'] });
      expect((await owner.req('POST', '/v1/suite/photos/estimate', { modelId: char.id, prompt: 'On the pier', count: 1, imageModel: turbo.id })).body.code).toBe('engine_not_allowed');
      expect((await owner.req('GET', '/v1/engines?purpose=plate')).body.engines.map((e: any) => e.model)).toContain(turbo.id);
      expect((await owner.req('GET', '/v1/engines?purpose=photo')).body.engines.map((e: any) => e.model)).not.toContain(turbo.id);
    });
  });
});

describe('the output resolution of a model with no resolution field', () => {
  it('curated (MAGI-2 on WaveSpeed: 1080p), else the one resolution the description names, else unknown (Auto)', async () => {
    const { knownResolution } = await import('../src/byo/presets.js');
    expect(knownResolution('wavespeed', 'sand-ai/magi-2/reference-to-video')).toBe('1080p');
    expect(knownResolution('wavespeed', 'acme/x/text-to-video', 'Generates 720p videos with sound.')).toBe('720p');
    expect(knownResolution('wavespeed', 'acme/x/text-to-video', 'From 480p up to 1080p.')).toBeNull(); // two named: not reliable
    expect(knownResolution('muapi', 'whatever', null)).toBeNull();
  });
});

describe('readable names for models a provider names by their id', () => {
  it('the model part prettified with known casing, then the task in title case; the owner part left out', () => {
    expect(nameFromRef('sand-ai/magi-2/reference-to-video')).toBe('MAGI-2 · Reference to Video');
    expect(nameFromRef('bytedance/seedance-2.5/image-to-video')).toBe('Seedance 2.5 · Image to Video');
    expect(nameFromRef('kwaivgi/kling-v2.6/pro/text-to-video')).toBe('Kling v2.6 Pro · Text to Video');
    expect(nameFromRef('lightricks/ltx-2.3/image-to-video')).toBe('LTX 2.3 · Image to Video');
    expect(nameFromRef('google/veo-3.1-lite/text-to-video')).toBe('Veo 3.1 Lite · Text to Video');
    expect(nameFromRef('alibaba/wan-2.7/video-edit')).toBe('Wan 2.7 · Video Edit');
    expect(nameFromRef('wavespeed-ai/flux-dev')).toBe('FLUX Dev');
    expect(nameFromRef('minimax/hailuo-02')).toBe('Hailuo 02');
  });
  it('a real name is kept (also a bare one like Replicate’s); an empty one, or the whole id again, is replaced', () => {
    expect(friendlyName('wavespeed-ai/z-image/turbo', 'Z-Image Turbo')).toBe('Z-Image Turbo');
    expect(friendlyName('sand-ai/magi-2/reference-to-video', 'sand-ai/magi-2/reference-to-video')).toBe('MAGI-2 · Reference to Video');
    expect(friendlyName('sand-ai/magi-2/reference-to-video', ' ')).toBe('MAGI-2 · Reference to Video');
    expect(friendlyName('acme/odd-1', 'odd-1')).toBe('odd-1');
    expect(friendlyName('acme/thing/text-to-image', 'acme/thing/text-to-image')).toBe('Thing · Text to Image');
  });
});

describe('the generic engine: a provider is a preset, not an adapter class', () => {
  it('a differently-shaped API (no envelope, x-api-key, request_id, output) runs from its preset alone', async () => {
    const { GenericAdapter } = await import('../src/byo/adapters.js');
    const seen: { url: string; headers: Record<string, string>; body?: any }[] = [];
    const f = (async (url: string, init: RequestInit = {}) => {
      seen.push({ url: String(url), headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined });
      const u = String(url);
      if (u.endsWith('/me')) return Response.json({ ok: true });
      if (u.endsWith('/catalog')) return Response.json({ items: [{ slug: 'acme/clip-1', title: 'Clip 1', kind: 't2v', input: { properties: { prompt: { type: 'string' }, seconds: { type: 'integer', minimum: 2, maximum: 8 } }, required: ['prompt'] } }] });
      if (u.endsWith('/run/acme/clip-1')) return Response.json({ request_id: 'r1' });
      if (u.endsWith('/jobs/r1')) return Response.json({ state: 'done', output: [{ url: 'https://cdn.acme.test/r1.mp4' }] });
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
    const preset = {
      kind: 'wavespeed' as const, label: 'Acme', keyHint: 'x', keyUrl: 'https://acme.test/keys', auth: { header: 'x-api-key' as const, scheme: null },
      catalog: 'live' as const, price: 'list' as const, engine: 'generic' as const,
      generic: {
        validate: { method: 'GET' as const, path: '/me', invalidStatus: [401] },
        list: { path: '/catalog', itemsAt: 'items', idAt: 'slug', nameAt: 'title', typeAt: 'kind', typeMap: { t2v: 'video' as const }, schemaAt: 'input' },
        mediaFields: /^$/, submit: { path: '/run/{ref}', idAt: 'request_id', idPattern: /^[a-z0-9]+$/ },
        result: { path: '/jobs/{id}', statusAt: 'state', outputsAt: 'output', errorAt: 'error', done: ['done'], failed: ['error'], canceled: [] },
        errors: { creditCodes: [], safetyCodes: [], serverCodes: [], creditRe: /no credit/i, keyRe: /key/i }, refStyle: 'none' as const,
        curated: [{ id: 'acme/clip-1', name: 'Clip 1', type: 't2v', description: '', perSecUsd: 0.05, schema: {} }],
      },
    };
    const ad = new GenericAdapter(preset, () => 'https://api.acme.test/v1', f);
    expect(await ad.validate('k-123')).toBe('ok');
    const page = await ad.search('k-123', { limit: 5 });
    expect(page.models[0]).toMatchObject({ ref: 'acme/clip-1', analysis: { kind: 'video', map: { prompt: 'prompt', duration: 'seconds' } }, price: { basis: 'per_second', costUsd: 0.05 } });
    const h = await ad.start('k-123', { ref: 'acme/clip-1' }, { prompt: 'x', seconds: 4 });
    expect(await ad.get('k-123', h)).toEqual({ status: 'succeeded', url: 'https://cdn.acme.test/r1.mp4' });
    expect(seen.every(s => s.url.startsWith('https://api.acme.test/v1/') && s.headers['x-api-key'] === 'k-123')).toBe(true);
  });
});
