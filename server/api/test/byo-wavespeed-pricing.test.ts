// WaveSpeed pricing for models whose output follows the SOURCE video (owner 2026-12-08: "it should be accurate"). HappyWan
// Motion Control / Video Edit have no duration field and bill per second of the input clip, by resolution; a quote with a
// placeholder video can't know the length (it priced them "$0.38 per run"). Their published pricing tables (recorded from
// wavespeed.ai/models/<id>/llms.txt into test/fixtures/wavespeed) give the per-second rates; a finished run settles at
// WaveSpeed's own charge when the key may read billings. A FAKE WaveSpeed on localhost: no real key, calls or money.
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { byoModels, clips, jobs, ledger } from '../src/db/schema.js';
import { parsePricingTable, WaveSpeedAdapter } from '../src/byo/adapters.js';
import { billedSeconds } from '../src/suite/plan.js';
import { modelById } from '../src/suite/registry.js';
import { demoModel, makeApp, people, until, type Client } from './helpers.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const fixture = (n: string) => fs.readFileSync(path.join(HERE, 'fixtures/wavespeed', n), 'utf8');
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version']); return true; } catch { return false; } })();
const KEY = 'ws-good-key-0123456789abcdef', DEV_KEY = 'ws-developer-key-0123456789';
const SECRET = crypto.randomBytes(32).toString('hex');
const MC = 'alibaba/happywan/motion-control', MCP = 'alibaba/happywan-prime/motion-control', VE = 'alibaba/happywan/video-edit', VEP = 'alibaba/happywan-prime/video-edit', R2V = 'sand-ai/magi-2/reference-to-video';
const RES = { type: 'string', enum: ['480p', '720p', '1080p'], default: '720p' };
const SCHEMAS: Record<string, any> = {
  [MC]: { type: 'object', required: ['video'], properties: { video: { type: 'string' }, reference_images: { type: 'array', items: { type: 'string' }, maxItems: 50 },
    prompt: { type: 'string', maxLength: 5000 }, resolution: RES, generate_audio: { type: 'boolean', default: true } } },
  // As WaveSpeed's live list can give it (owner 2026-12-08: shown "per run $0.56"): no `required`, and the video has an
  // example default, so "needs a source video" can't be read from the schema; the page's input-billed table decides it.
  [MCP]: { type: 'object', properties: { video: { type: 'string', default: 'https://example.com/flower.mp4' }, reference_images: { type: 'array', items: { type: 'string' }, maxItems: 50 },
    prompt: { type: 'string', maxLength: 5000 }, resolution: RES, generate_audio: { type: 'boolean', default: true } } },
  [VE]: { type: 'object', required: ['video', 'prompt'], properties: { video: { type: 'string' }, prompt: { type: 'string' }, reference_images: { type: 'array', items: { type: 'string' } }, resolution: RES } },
  [VEP]: { type: 'object', required: ['video', 'prompt'], properties: { video: { type: 'string' }, prompt: { type: 'string' }, reference_images: { type: 'array', items: { type: 'string' } }, resolution: RES } },
  [R2V]: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' }, images: { type: 'array', items: { type: 'string' } }, videos: { type: 'array', items: { type: 'string' } },
    duration: { type: 'integer', enum: [4, 5, 6, 7, 8, 9, 10] } } },
};
const PAGES: Record<string, string> = { [MC]: 'happywan-motion-control.llms.txt', [MCP]: 'happywan-prime-motion-control.llms.txt', [VE]: 'happywan-video-edit.llms.txt', [VEP]: 'happywan-prime-video-edit.llms.txt' };

describe('published pricing tables (recorded WaveSpeed pages)', () => {
  it('Motion Control: $0.10 / $0.20 / $0.40 per second of the reference video, rounded up, 2–45 s', () => {
    expect(parsePricingTable(fixture('happywan-motion-control.llms.txt'))).toEqual({ perResolution: { '480p': 0.1, '720p': 0.2, '1080p': 0.4 }, inputBilling: { min: 2, max: 45, roundUp: true } });
  });
  it('Video Edit: input + output portions folded into the rate per input second (discounted price, not the struck-out one)', () => {
    expect(parsePricingTable(fixture('happywan-video-edit.llms.txt'))).toEqual({ perResolution: { '480p': 0.095, '720p': 0.19, '1080p': 0.38 }, inputBilling: { min: 2, max: 45, roundUp: true } });
    expect(parsePricingTable(fixture('happywan-prime-video-edit.llms.txt'))!.perResolution).toEqual({ '480p': 0.1064, '720p': 0.2128, '1080p': 0.4256 });
  });
  it('no table, or a table by duration only (MAGI-2: priced by its duration field), is not a per-input-second price', () => {
    expect(parsePricingTable('# nothing here')).toBeNull();
    expect(parsePricingTable('## Pricing\n\n| Duration | Price |\n|---|---:|\n| 5s (default) | $0.40 |\n| 10s | $0.80 |\n')).toBeNull();
  });
});

describe('WaveSpeed models that follow their source video (fake WaveSpeed)', () => {
  let server: http.Server, base = '', dir = '';
  const calls: { method: string; url: string; auth?: string; body?: any }[] = [];
  const billing = 'ok' as 'ok' | 'forbidden';
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-ws-price-'));
    const mp4 = path.join(dir, 'out.mp4');
    if (hasFfmpeg) execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=288x512:rate=24', '-t', '4', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', mp4]);
    server = http.createServer((q, res) => {
      let raw = '';
      q.on('data', c => (raw += c));
      q.on('end', () => {
        const url = q.url ?? '', auth = q.headers.authorization, body = raw ? JSON.parse(raw) : undefined;
        calls.push({ method: q.method!, url, auth, body });
        const json = (s: number, o: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (url === '/out.mp4') { res.writeHead(200, { 'content-type': 'video/mp4' }); fs.createReadStream(mp4).pipe(res); return; }
        // The public model pages (no key).
        const page = /^\/docs\/models\/(.+)\/llms\.txt$/.exec(url);
        if (page) {
          if (auth) return json(400, { message: 'no keys here' });
          const f = PAGES[page[1]!];
          if (!f) { res.writeHead(404); res.end(''); return; }
          res.writeHead(200, { 'content-type': 'text/plain' }); res.end(fixture(f)); return;
        }
        const key = auth?.startsWith('Bearer ') ? auth.slice(7) : '';
        if (key !== KEY && key !== DEV_KEY) return json(401, { code: 401, message: 'Missing API key.' });
        const sub = url.replace(/^\/api\/v3/, '');
        if (sub === '/balance') return json(200, { code: 200, message: 'success', data: { balance: 20 } });
        if (sub === '/models') return json(200, { code: 200, message: 'success', data: Object.entries(SCHEMAS).map(([id, s]) => ({ model_id: id, name: id, base_price: 0.38,
          type: id === R2V ? 'reference-to-video' : id === MC || id === MCP ? 'motion-control' : 'video-to-video', description: '', api_schema: { api_schemas: [{ type: 'model_run', request_schema: s }] } })) });
        // The quote can't measure a placeholder video (the bug: "$0.38 per run", Prime Motion Control "$0.56 per run").
        if (sub === '/model/price') { const usd = body.model_id === R2V ? 0.08 * Number(body.input?.duration ?? 5) : body.model_id === MCP ? 0.56 : 0.38; return json(200, { code: 200, message: 'success', data: { price: usd, discounted_price: usd, currency: 'USD' } }); }
        if (sub === '/billings/search') {
          if (billing === 'forbidden' || key === DEV_KEY) return json(403, { code: 403, message: 'This API key was created by a Developer member, which cannot read billings.' });
          const id = body?.prediction_uuids?.[0];
          return json(200, { code: 200, message: 'success', data: { page: 1, has_more: false, items: [{ uuid: 'b1', billing_type: 'deduct', price: 0.55, prediction: { uuid: id, status: 'completed' } }] } });
        }
        const r = /^\/predictions\/([^/]+)\/result$/.exec(sub);
        if (r) return json(200, { code: 200, message: 'success', data: { id: r[1], status: 'completed', outputs: [`${base}/out.mp4`] } });
        if (q.method === 'POST' && SCHEMAS[sub.slice(1)]) return json(200, { code: 200, message: 'success', data: { id: crypto.randomBytes(8).toString('hex'), status: 'created' } });
        json(404, { code: 404, message: 'not found' });
      });
    });
    await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  afterAll(() => { server?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const ad = () => new WaveSpeedAdapter(() => `${base}/api/v3`, fetch, () => `${base}/docs`);
  it('priced per second of the clip from the published table (marked "list"), never the placeholder quote', async () => {
    const mc = (await ad().model(KEY, MC))!;
    expect(mc.analysis).toMatchObject({ map: { video: 'video', referenceImages: 'reference_images' }, videoRequired: true });
    expect(mc.price).toEqual({ basis: 'per_second', costUsd: 0.4, source: 'provider', from: 'list', perResolution: { '480p': 0.1, '720p': 0.2, '1080p': 0.4 }, inputBilling: { min: 2, max: 45, roundUp: true } });
    expect((await ad().model(KEY, VE))!.price).toMatchObject({ basis: 'per_second', from: 'list', perResolution: { '720p': 0.19 } });
    expect((await ad().model(KEY, VEP))!.price).toMatchObject({ basis: 'per_second', from: 'list', perResolution: { '480p': 0.1064 } });
    // The page is read without the key; models priced by their duration field keep the quote ("quote").
    expect(calls.filter(c => c.url.startsWith('/docs/')).every(c => !c.auth)).toBe(true);
    expect((await ad().model(KEY, R2V))!.price).toEqual({ basis: 'per_second', costUsd: 0.08, source: 'provider', from: 'quote' });
  });
  it('a finished run’s real charge: WaveSpeed billings by prediction id; a key that may not read them → null (estimate)', async () => {
    expect(await ad().cost!(KEY, JSON.stringify({ id: 'abc123' }))).toBe(0.55);
    expect(calls.at(-1)).toMatchObject({ method: 'POST', url: '/api/v3/billings/search', auth: `Bearer ${KEY}`, body: { prediction_uuids: ['abc123'] } });
    expect(await ad().cost!(DEV_KEY, JSON.stringify({ id: 'abc123' }))).toBeNull();
  });

  describe('in MUSE', () => {
    let a: Awaited<ReturnType<typeof makeApp>>, owner: Client, char: { id: string }, pid = '';
    const env = (mode: string) => ({ SUITE_MODE: mode, SUITE_POLL_MS: '10', PROVIDER_KEYS_SECRET: SECRET, WAVESPEED_API_URL: `${base}/api/v3`, WAVESPEED_DOCS_URL: `${base}/docs`,
      REPLICATE_API_URL: `${base}/none`, IMAGE_PROVIDER: 'simulated' });
    beforeAll(async () => {
      a = await makeApp(env('mock'));
      ({ owner } = await people(a, 0, { topUp: 100 }) as any);
      char = await demoModel(owner);
      const [o] = await a.ctx.db.execute(sql`select studio_id from users where id = ${owner.id}`).then((r: any) => r.rows ?? r);
      for (const [id, s] of [['c_7', 7.4], ['c_long', 60], ['c_short', 1.2]] as const)
        await a.ctx.db.insert(clips).values({ id, studioId: o.studio_id, name: id, durationSec: s, width: 720, height: 1280, fps: 30, meta: {}, checks: [], storageKey: `clips/${id}.mp4`, createdAt: Date.now() });
      pid = (await owner.req('POST', '/v1/providers', { kind: 'wavespeed', apiKey: KEY })).body.id;
    });
    afterAll(async () => { await a?.close(); });

    it('Settings shows them per second of the clip, by resolution, from the list price', async () => {
      const page = (await owner.req('GET', `/v1/providers/${pid}/models?q=happywan&limit=10`)).body.models;
      const row = (ref: string) => page.find((m: any) => m.ref === ref);
      expect(row(MC)).toMatchObject({ name: 'HappyWan · Motion Control', price: { basis: 'per_second', costUsd: 0.4, from: 'list', perResolution: { '720p': 0.2 }, inputBilling: { min: 2, max: 45 } } });
      expect(row(VE)).toMatchObject({ name: 'HappyWan · Video Edit', price: { basis: 'per_second', costUsd: 0.38, perResolution: { '480p': 0.095, '720p': 0.19, '1080p': 0.38 } } });
      expect(row(VEP)).toMatchObject({ name: 'HappyWan Prime · Video Edit', price: { basis: 'per_second', costUsd: 0.4256 } });
    });
    it('Swap: estimate and hold = rate at the picked resolution × the trimmed clip’s seconds, rounded up, within 2–45 s', async () => {
      const m = (await owner.req('POST', `/v1/providers/${pid}/models`, { ref: MC, enabled: true })).body;
      expect(m).toMatchObject({ enabled: true, swap: { on: true } });
      const spec = modelById(m.id)!;
      expect(spec.resolutions.map(r => [r.id, r.perSec])).toEqual([['480p', 0.1], ['720p', 0.2], ['1080p', 0.4]]);
      expect(spec.edit!.sourceSeconds).toEqual([2, 45]);
      expect([billedSeconds(spec, 7.4, { videoInput: true }), billedSeconds(spec, 8.04, { videoInput: true }), billedSeconds(spec, 1, { videoInput: true }), billedSeconds(spec, 60, { videoInput: true })]).toEqual([8, 9, 2, 45]);
      const est = (clipId: string, resolution: string) => owner.req('POST', '/v1/suite/shots/estimate', { mode: 'remix', clipId, engineModel: m.id, resolution, remix: { character: { kind: 'model', modelId: char.id } } });
      const e7 = await est('c_7', '720p');
      expect(e7.status, JSON.stringify(e7.body)).toBe(200);
      expect(e7.body.estimate).toBeCloseTo(8 * 0.2, 6); // 7.4 s → 8 s × $0.20 (WaveSpeed bills ≈ $1.60; it was "$0.38 per run")
      expect((await est('c_7', '1080p')).body.estimate).toBeCloseTo(8 * 0.4, 6);
      const long = await est('c_long', '480p');
      expect(long.body.estimate).toBeCloseTo(45 * 0.1, 6); // the first 45 s (the trimmer's limit)
      const hold = await owner.req('POST', '/v1/suite/shots', { mode: 'remix', clipId: 'c_7', engineModel: m.id, resolution: '720p', remix: { character: { kind: 'model', modelId: char.id } } });
      expect(hold.status, JSON.stringify(hold.body)).toBeLessThan(300);
      // The hold is the estimate: the job's cost (what the wallet holds for it).
      const [job] = await a.ctx.db.select().from(jobs).where(eq(jobs.id, hold.body.job?.id ?? hold.body.id));
      expect(job!.cost).toBeCloseTo(1.6, 6);
    });

    it('end to end, add → engines (suite_models) → Swap estimate: a schema that doesn’t say the video is needed (Prime Motion Control)', async () => {
      const added = await owner.req('POST', `/v1/providers/${pid}/models`, { ref: MCP, enabled: true });
      expect(added.status, JSON.stringify(added.body)).toBeLessThan(300);
      const m = added.body;
      // Stored per second of the clip from the page (Prime: $0.112 / $0.224 / $0.448), never the $0.56 placeholder quote per run.
      expect(m.price).toMatchObject({ basis: 'per_second', costUsd: 0.448, from: 'list', perResolution: { '480p': 0.112, '720p': 0.224, '1080p': 0.448 }, inputBilling: { min: 2, max: 45, roundUp: true } });
      expect(m).toMatchObject({ enabled: true, swap: { on: true } });
      const spec = modelById(m.id)!;
      expect(spec.byo!.perRunUsd).toBe(0);
      expect(spec.resolutions.map(r => [r.id, r.perSec])).toEqual([['480p', 0.112], ['720p', 0.224], ['1080p', 0.448]]);
      // What suite_models / the pickers read (GET /v1/engines): per second, not per run.
      const engines = (await owner.req('GET', '/v1/engines')).body;
      const list = (engines.engines ?? engines) as any[];
      const e = list.find(x => x.model === m.id);
      expect(e, JSON.stringify(list.map(x => x.model))).toBeTruthy();
      expect(e.price.basis).toBe('per_second');
      // Named "HappyWan" everywhere: the stored name, the engines entry and its "<Model> · <Provider>" label (what suite_models gives).
      expect([m.displayName, e.name, e.label]).toEqual(['HappyWan Prime · Motion Control', 'HappyWan Prime · Motion Control', 'HappyWan Prime · Motion Control · WaveSpeed']);
      expect(e.resolutions.map((r: any) => [r.id, r.perSec])).toEqual([['480p', 0.112], ['720p', 0.224], ['1080p', 0.448]]);
      expect(e.price.usd).toBe(e.resolutions.find((r: any) => r.id === e.resolution).perSec);
      // A row stored earlier with the provider's own casing ("Happywan", as on prod 2026-12-08) shows as "HappyWan" too.
      await a.ctx.db.update(byoModels).set({ displayName: 'Happywan Prime · Motion Control' }).where(eq(byoModels.id, m.id));
      await owner.req('PATCH', `/v1/providers/models/${m.id}`, { members: true }); // reloads the registry
      const again = ((await owner.req('GET', '/v1/engines')).body.engines ?? []).find((x: any) => x.model === m.id);
      const row = (await owner.req('GET', '/v1/providers/models')).body.models.find((x: any) => x.id === m.id);
      expect([row.displayName, again.name, again.label]).toEqual(['HappyWan Prime · Motion Control', 'HappyWan Prime · Motion Control', 'HappyWan Prime · Motion Control · WaveSpeed']);
      // New Swap: rate at the picked resolution × billed seconds (7.4 s → 8 s; 60 s → 45 s), and the hold equals it.
      const est = (clipId: string, resolution: string) => owner.req('POST', '/v1/suite/shots/estimate', { mode: 'remix', clipId, engineModel: m.id, resolution, remix: { character: { kind: 'model', modelId: char.id } } });
      const e7 = await est('c_7', '720p');
      expect(e7.status, JSON.stringify(e7.body)).toBe(200);
      expect(e7.body.estimate).toBeCloseTo(8 * 0.224, 2);
      expect((await est('c_7', '1080p')).body.estimate).toBeCloseTo(8 * 0.448, 2);
      expect((await est('c_long', '480p')).body.estimate).toBeCloseTo(45 * 0.112, 2);
      expect((await est('c_short', '480p')).body.estimate).toBeCloseTo(2 * 0.112, 2);
      const hold = await owner.req('POST', '/v1/suite/shots', { mode: 'remix', clipId: 'c_7', engineModel: m.id, resolution: '1080p', remix: { character: { kind: 'model', modelId: char.id } } });
      expect(hold.status, JSON.stringify(hold.body)).toBeLessThan(300);
      const [job] = await a.ctx.db.select().from(jobs).where(eq(jobs.id, hold.body.job?.id ?? hold.body.id));
      expect(job!.cost).toBeCloseTo(8 * 0.448, 2);
    });

    it.skipIf(!hasFfmpeg)('a live run settles at WaveSpeed’s own charge (× the price scale) when the key may read billings', async () => {
      const live = await makeApp(env('live'));
      try {
        const { owner: o2 } = await people(live, 0, { topUp: 100 });
        const p = (await o2.req('POST', '/v1/providers', { kind: 'wavespeed', apiKey: KEY })).body;
        const vm = (await o2.req('POST', `/v1/providers/${p.id}/models`, { ref: R2V, uses: ['shot'], enabled: true })).body;
        expect(vm.enabled).toBe(true);
        await o2.req('PATCH', `/v1/providers/models/${vm.id}`, { priceScale: 2 });
        const r = (await o2.req('POST', '/v1/suite/shots', { prompt: 'A lighthouse at night.', duration: 5, quality: 'standard', aspectRatio: '9:16', engineModel: vm.id })).body;
        const j = await until(async () => { const x = (await o2.req('GET', `/v1/suite/shots/${r.id}`)).body.job; return x?.state === 'done' || x?.state === 'failed' ? x : null; }, 20_000);
        expect(j.state, JSON.stringify(j)).toBe('done');
        const settle = (await live.ctx.db.select().from(ledger).where(eq(ledger.jobId, r.id))).find(x => x.kind === 'settle');
        expect(Math.abs(settle!.amountUsd!)).toBeCloseTo(0.55 * 2, 6); // WaveSpeed's $0.55 × 2, not the estimate's 5 s × $0.08 × 2
        expect(settle).toMatchObject({ vendor: 'wavespeed', estimated: false }); // the vendor's own number: actual
      } finally { await live.close(); }
    });
  });
});
