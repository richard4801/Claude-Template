// MAGI-2, Kling 3.0 Motion Control and Soul 2 on Higgsfield (owner 2026-11-28). Request bodies are checked against the
// schemas in assets/higgsfield/catalog.json; the runs go to a FAKE Higgsfield on localhost. No real calls, no money.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAGI_NO_ACCESS } from '../src/engines/purposes.js';
import { HF_IMAGE_MODELS, hfImagePrice, HiggsfieldImageEngine, soulRequest } from '../src/images/higgsfield.js';
import { ImageEngineError } from '../src/images/engines.js';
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

describe('Kling 3.0 Motion Control · New Swap engine', () => {
  const m = modelById('kling-v3-mc')!;
  it('a swap-only Higgsfield model: Standard 720p (std) $0.092/s, Pro 1080p (pro) $0.1189/s, 3–30 s, one character picture', () => {
    expect(m).toMatchObject({ provider: 'higgsfield', adapter: 'hf-kling-mc', modes: { text: false, image: false, reference: false }, duration: { min: 3, max: 30 } });
    expect(m.edit).toMatchObject({ sourceSeconds: [3, 30], maxImages: 1, keepsAudio: true, needsCharacter: true, tested: false, defaultResolution: '720p' });
    expect(m.resolutions.map(r => [r.id, r.label, r.perSec])).toEqual([['720p', '720p · standard', 0.092], ['1080p', '1080p · pro', 0.1189]]);
    expect(m.livePrice).toBeFalsy();
    expect(['720p', '1080p'].map(r => refFor(m, 'ref2v', r))).toEqual(['kling-video/v3/motion-control/std', 'kling-video/v3/motion-control/pro']);
  });
  it('the request: image_url, video_url, keep_original_sound yes|no, character_orientation video, prompt only when written; no duration', () => {
    const p = plan('ref2v', { mode: 'remix', remix: { keepAudio: true }, prompt: 'She wears <Image 1>.' });
    const b = buildInput(m, p, U);
    expect(b).toEqual({ image_url: U.refs[0], video_url: U.videos[0], keep_original_sound: 'yes', character_orientation: 'video', prompt: 'She wears image 1.' });
    for (const ref of ['kling-video/v3/motion-control/std', 'kling-video/v3/motion-control/pro']) fits(ref, b);
    const quiet = buildInput(m, plan('ref2v', { mode: 'remix', remix: { keepAudio: false }, prompt: ' ' }), U);
    expect(quiet).toEqual({ image_url: U.refs[0], video_url: U.videos[0], keep_original_sound: 'no', character_orientation: 'video' });
  });
});

describe('Soul 2 · request bodies and price', () => {
  const soul = HF_IMAGE_MODELS.find(x => x.id === 'higgsfield/soul-2')!;
  it('720p $0.0032, 1080p $0.0057 per image (Photo is 1080p, outfit and character stills 720p, edits 1080p)', () => {
    expect(soul.prices).toEqual({ '720p': 0.0032, '1080p': 0.0057 });
    expect(hfImagePrice(soul, { outMp: 2 })).toBe(0.0057);
    expect(hfImagePrice(soul, { outMp: 1 })).toBe(0.0032);
    expect(hfImagePrice(soul, { outMp: 1, edit: true })).toBe(0.0057);
  });
  it('words only → text to image; a picture (or an edit) → image to image; both fit their schemas', () => {
    const t = soulRequest(soul, { prompt: 'On the pier', width: 1152, height: 2048, referenceImages: [] }, 41);
    expect(t).toEqual({ ref: 'higgsfield-ai/soul/v2/standard', usd: 0.0057,
      body: { prompt: 'On the pier', resolution: '1080p', aspect_ratio: '9:16', enhance_prompt: false, batch_size: 1, seed: 42 } });
    fits(t.ref, t.body);
    const i = soulRequest(soul, { prompt: 'Same outfit, side view', width: 768, height: 1024, referenceImages: ['https://x/sheet.jpg'] });
    expect(i).toMatchObject({ ref: 'higgsfield-ai/soul/v2/image-to-image', usd: 0.0032, body: { image_url: 'https://x/sheet.jpg', resolution: '720p', aspect_ratio: '3:4' } });
    fits(i.ref, i.body);
    const e = soulRequest(soul, { prompt: 'Make the coat red', width: 768, height: 1024, referenceImages: ['https://x/r.jpg'], editOf: 'https://x/photo.jpg' });
    expect(e.body).toMatchObject({ image_url: 'https://x/photo.jpg', resolution: '1080p' });
    fits(e.ref, e.body);
    expect(soulRequest(soul, { prompt: 'x', width: 1, height: 1, referenceImages: [] }, 999_999_999).body.seed).toBeLessThanOrEqual(1_000_000);
  });
  it('the engine: submit, poll, the image and its price; a refusal for our account is engine_unavailable', async () => {
    const seen: { url: string; body?: unknown }[] = [];
    const ok = (async (url: string, init?: RequestInit) => {
      seen.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (String(url).endsWith('/status')) return new Response(JSON.stringify({ status: 'completed', images: [{ url: 'https://cdn.test/soul.jpg' }] }));
      return new Response(JSON.stringify({ request_id: 'r1', status_url: 'https://hf.test/requests/r1/status' }));
    }) as unknown as typeof fetch;
    const eng = new HiggsfieldImageEngine(() => ({ credentials: 'id:secret', base: 'https://hf.test', timeoutMs: 5000 }), ok, 1);
    const out = await eng.generate({ prompt: 'p', referenceImages: [], width: 1152, height: 2048, count: 2 }, { provider: 'higgsfield', model: 'higgsfield/soul-2' });
    expect(out.images).toEqual([{ url: 'https://cdn.test/soul.jpg', usd: 0.0057 }, { url: 'https://cdn.test/soul.jpg', usd: 0.0057 }]);
    expect(out.costUsd).toBeCloseTo(0.0114, 6);
    expect(seen.filter(s => s.body).map(s => s.url)).toEqual(['https://hf.test/higgsfield-ai/soul/v2/standard', 'https://hf.test/higgsfield-ai/soul/v2/standard']);
    const no = (async () => new Response('{"detail":"Forbidden"}', { status: 403 })) as unknown as typeof fetch;
    const e = await new HiggsfieldImageEngine(() => ({ credentials: 'id:secret', base: 'https://hf.test', timeoutMs: 5000 }), no, 1)
      .generate({ prompt: 'p', referenceImages: [], width: 1, height: 1, count: 1 }, { provider: 'higgsfield', model: 'higgsfield/soul-2' }).catch(x => x);
    expect(e).toBeInstanceOf(ImageEngineError);
    expect(e.code).toBe('engine_unavailable');
    const unset = await new HiggsfieldImageEngine(() => ({ base: 'https://hf.test', timeoutMs: 5000 }), ok, 1)
      .generate({ prompt: 'p', referenceImages: [], width: 1, height: 1, count: 1 }, { provider: 'higgsfield', model: 'higgsfield/soul-2' }).catch(x => x);
    expect(unset.message).toBe("Higgsfield isn't set up on the server");
  });
});

describe('Soul 2 · in the image pickers and runs (fake Higgsfield)', () => {
  let a: Awaited<ReturnType<typeof makeApp>>, owner: Client, member: Client, server: http.Server, base = '', char: { id: string };
  const hf: { url: string; input: Record<string, unknown> }[] = [];
  let magiQuote: number | null = null;
  beforeAll(async () => {
    const jpg = fs.readFileSync(path.join(HERE, '../assets/ref/g_front.jpg'));
    server = http.createServer((q, res) => {
      let body = '';
      q.on('data', c => (body += c));
      q.on('end', () => {
        const url = q.url ?? '';
        const json = (s: number, o: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (url === '/soul.jpg') { res.writeHead(200, { 'content-type': 'image/jpeg' }); res.end(jpg); return; }
        if (q.headers.authorization !== 'Key hfid:hfsecret') return json(401, { detail: 'Invalid credentials' });
        if (q.method === 'POST' && url.startsWith('/hf/estimate/sand/magi-2/')) return magiQuote == null ? json(403, { detail: 'Contact sales to use this model' }) : json(200, { usd: magiQuote, currency: 'USD' });
        if (q.method === 'POST' && url.startsWith('/hf/higgsfield-ai/soul/v2/')) {
          hf.push({ url: url.slice(3), input: JSON.parse(body) });
          return json(200, { status: 'queued', request_id: `r${hf.length}`, status_url: `${base}/hf/requests/r${hf.length}/status` });
        }
        if (/^\/hf\/requests\/r\d+\/status$/.test(url)) return json(200, { status: 'completed', images: [{ url: `${base}/soul.jpg` }] });
        json(404, {});
      });
    });
    await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    a = await makeApp({ SUITE_MODE: 'mock', IMAGE_PROVIDER: 'simulated', BALANCE_MODE: 'simulated', HIGGSFIELD_API_URL: `${base}/hf`, HF_CREDENTIALS: 'hfid:hfsecret' });
    ({ owner, members: [member] } = await people(a, 1, { topUp: 100 }) as any);
    char = await demoModel(owner);
  });
  afterAll(async () => { await a?.close(); await new Promise(ok => server?.close(ok)); });

  it('MAGI-2 is priced from Higgsfield’s quote, else at its known $0.08/s (a "contact sales" model may not be quoted)', async () => {
    const shot = { prompt: 'A walk on the beach.', engineModel: 'magi-2', resolution: '1080p', duration: 8, audio: false };
    magiQuote = null;
    const known = await owner.req('POST', '/v1/suite/shots/estimate', shot);
    expect(known.status, JSON.stringify(known.body)).toBe(200);
    expect(known.body.estimate).toBeCloseTo(0.64, 6);
    expect(JSON.stringify(known.body)).toContain('Higgsfield gave no quote');
    magiQuote = 0.6;
    const quoted = await owner.req('POST', '/v1/suite/shots/estimate', { ...shot, duration: 9 });
    expect(quoted.body.estimate).toBeCloseTo(0.6, 6);
  });
  it('Soul 2 is listed for Photo, Outfits, Character photos and Background plates, priced per image', async () => {
    for (const purpose of ['photo', 'outfit', 'character', 'plate']) {
      const list = (await owner.req('GET', `/v1/engines?purpose=${purpose}`)).body.engines as any[];
      expect(list.find(e => e.model === 'higgsfield/soul-2'), purpose).toMatchObject({ kind: 'image', provider: 'higgsfield', price: { basis: 'per_run', usd: 0.0057 } });
    }
  });
  it('Photo with imageModel higgsfield/soul-2: priced at its rate and made on Soul 2 (text to image at 1080p)', async () => {
    const est = (await owner.req('POST', '/v1/suite/photos/estimate', { prompt: 'A café window seat.', count: 2, imageModel: 'higgsfield/soul-2' })).body;
    expect(est.estimate).toBeGreaterThan(0);
    const one = (await owner.req('POST', '/v1/suite/photos/estimate', { prompt: 'A café window seat.', count: 1, imageModel: 'higgsfield/soul-2' })).body;
    expect(est.estimate).toBeCloseTo(2 * one.estimate, 6);
    const r = await owner.req('POST', '/v1/suite/photos', { prompt: 'A café window seat.', count: 1, imageModel: 'higgsfield/soul-2' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.takes).toHaveLength(1);
    expect(hf.at(-1)).toMatchObject({ url: '/higgsfield-ai/soul/v2/standard', input: { prompt: expect.any(String), resolution: '1080p', enhance_prompt: false, batch_size: 1 } });
    fits('higgsfield-ai/soul/v2/standard', hf.at(-1)!.input);
  });
  it('the studio Photo default can be Soul 2 and runs when nothing is picked', async () => {
    expect((await owner.req('PATCH', '/v1/engines/defaults', { photo: 'higgsfield/soul-2' })).status).toBe(200);
    const n = hf.length;
    const r = await owner.req('POST', '/v1/suite/photos', { modelId: char.id, prompt: 'On the pier', count: 1 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(hf.length).toBe(n + 1);
    // Her images go as one reference sheet to image-to-image.
    expect(hf.at(-1)).toMatchObject({ url: '/higgsfield-ai/soul/v2/image-to-image', input: { image_url: expect.stringMatching(/^http/) } });
    fits('higgsfield-ai/soul/v2/image-to-image', hf.at(-1)!.input);
    await owner.req('PATCH', '/v1/engines/defaults', { photo: null });
  });
  it('character photos (fill-angles) take Soul 2 as imageModel: priced at its 720p rate; members only a shown model', async () => {
    const r = await owner.req('POST', `/v1/models/${char.id}/fill-angles`, { imageModel: 'higgsfield/soul-2', dryRun: true });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.perShot).toBeCloseTo(0.0032, 6);
    await owner.req('PATCH', '/v1/engines/members', { hidden: { 'higgsfield/soul-2': true } });
    expect((await member.req('POST', `/v1/models/${char.id}/fill-angles`, { imageModel: 'higgsfield/soul-2', dryRun: true })).status).toBe(403);
    await owner.req('PATCH', '/v1/engines/members', { hidden: { 'higgsfield/soul-2': false } });
  });
});
