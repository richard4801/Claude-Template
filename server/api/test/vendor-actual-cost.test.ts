// Settling at the vendor's own number (coordinator 2026-12-08): fal's billing events (cost_total), Muapi's result
// (cost.amount_usd or X-MuAPI-Cost-USD) and WaveSpeed's billings (byo-wavespeed-pricing.test.ts) are what a finished run
// cost; the ledger marks it actual (estimated: false). Without one the run settles at MUSE's estimate, marked estimated.
// Fakes only: no real keys, no paid calls.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { falRequestCost, muapiCost } from '../src/money/actualCost.js';
import { FalAdapter, MuapiAdapter } from '../src/byo/adapters.js';
import { FalEngine } from '../src/images/engines.js';
import { FalProvider } from '../src/suite/providers.js';
import { PhotoBill } from '../src/images/bill.js';
import { ledger } from '../src/db/schema.js';
import { ensureStudio } from '../src/auth/auth.js';
import { fund, makeApp, people, type Client } from './helpers.js';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const PLATFORM = 'https://fal.test/v1';

/** fal's platform API as documented: billing events per request id, for a key with billing:usage:read. */
function fakeFal(events: Record<string, unknown[]>, o: { key?: string; seen?: string[] } = {}) {
  return (async (url: string, init?: RequestInit) => {
    const u = new URL(String(url));
    o.seen?.push(String(url));
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
    if (u.pathname === '/v1/models/billing-events') {
      if (auth !== `Key ${o.key ?? 'fal-key'}`) return json(403, { detail: 'missing billing:usage:read' });
      const id = u.searchParams.get('request_id') ?? '';
      return json(200, { next_cursor: null, has_more: false, billing_events: events[id] ?? [] });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
}
const ev = (request_id: string, cost_total: unknown) => ({ request_id, endpoint_id: 'fal-ai/x', timestamp: '2026-12-08T10:00:00Z', quantity: 1, unit: 'video', cost_subtotal: cost_total, cost_discount: 0, cost_total });

describe('vendor-reported cost readers', () => {
  it('fal: the request\'s billing events, summed; refused, missing or unusable is null (never a guess)', async () => {
    const seen: string[] = [];
    const f = fakeFal({ req_a: [ev('req_a', 0.25), ev('req_a', 0.125)], req_bad: [ev('req_bad', 'n/a')], req_other: [ev('someone_else', 9)] }, { seen });
    expect(await falRequestCost(f, `${PLATFORM}/`, 'fal-key', 'req_a')).toBe(0.375);
    expect(seen[0]).toBe(`${PLATFORM}/models/billing-events?request_id=req_a&limit=50`);
    expect(await falRequestCost(f, PLATFORM, 'wrong-key', 'req_a')).toBeNull(); // the key may not read billing
    expect(await falRequestCost(f, PLATFORM, 'fal-key', 'req_bad')).toBeNull();
    // Not recorded yet: asked again (`tries`), then the estimate stands.
    seen.length = 0;
    expect(await falRequestCost(f, PLATFORM, 'fal-key', 'req_other', { tries: 3, waitMs: 1 })).toBeNull();
    expect(seen.length).toBe(3);
    expect(await falRequestCost(f, PLATFORM, null, 'req_a')).toBeNull(); // no key: nothing asked
    const down = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    expect(await falRequestCost(down, PLATFORM, 'fal-key', 'req_a')).toBeNull();
  });

  it('Muapi: cost.amount_usd in the result, else the X-MuAPI-Cost-USD header; a refunded charge costs nothing', () => {
    expect(muapiCost({ cost: { amount_usd: 0.0042, amount_credits: 1, refunded: false } })).toBe(0.0042);
    expect(muapiCost({ status: 'completed' }, new Headers({ 'X-MuAPI-Cost-USD': '0.31' }))).toBe(0.31);
    expect(muapiCost({ cost: { amount_usd: 0.5, refunded: true } })).toBe(0);
    expect(muapiCost({ cost: { amount_usd: 'x' } })).toBeNull();
    expect(muapiCost({}, new Headers())).toBeNull();
    expect(muapiCost(null)).toBeNull();
  });

  it('the BYO adapters report it: fal from billing events, Muapi from its result', async () => {
    const fal = new FalAdapter(() => ({ falPlatform: PLATFORM, falQueue: 'https://q.test' }), fakeFal({ req_v: [ev('req_v', 0.8)] }));
    expect(await fal.cost('fal-key', JSON.stringify({ id: 'req_v', s: 'x', r: 'x', c: 'x' }))).toBe(0.8);
    expect(await fal.cost('fal-key', JSON.stringify({ id: 'req_none', s: 'x', r: 'x', c: 'x' }))).toBeNull();
    const mu = new MuapiAdapter(() => 'https://mu.test/api/v1', (async (url: string) => {
      if (String(url).endsWith('/predictions/p1/result')) return json(200, { id: 'p1', status: 'completed', outputs: ['https://cdn.test/a.mp4'], cost: { amount_usd: 0.62, refunded: false } });
      if (String(url).endsWith('/predictions/p2/result')) return json(200, { id: 'p2', status: 'completed', outputs: ['https://cdn.test/b.mp4'] }, { 'X-MuAPI-Cost-USD': '0.4' });
      if (String(url).endsWith('/predictions/p3/result')) return json(200, { id: 'p3', status: 'completed', outputs: ['https://cdn.test/c.mp4'] });
      throw new Error(`unexpected fetch ${url}`);
    }) as unknown as typeof fetch);
    expect(await mu.get('mu-key', JSON.stringify({ id: 'p1' }))).toMatchObject({ status: 'succeeded', costUsd: 0.62 });
    expect(await mu.get('mu-key', JSON.stringify({ id: 'p2' }))).toMatchObject({ status: 'succeeded', costUsd: 0.4 });
    expect((await mu.get('mu-key', JSON.stringify({ id: 'p3' }))).costUsd).toBeNull();
  });

  it('fal photos (server key): the request\'s billed cost, marked actual; without it the per-image price', async () => {
    const queue = (billed: boolean) => (async (url: string, init?: RequestInit) => {
      const s = String(url);
      if (s.startsWith(PLATFORM)) return fakeFal(billed ? { img_1: [ev('img_1', 0.045)] } : {})(url, init);
      if (s === 'https://q.test/fal-ai/flux' && init?.method === 'POST') return json(200, { request_id: 'img_1' });
      if (s.endsWith('/requests/img_1/status')) return json(200, { status: 'COMPLETED' });
      if (s.endsWith('/requests/img_1')) return json(200, { images: [{ url: 'https://cdn.test/1.png' }, { url: 'https://cdn.test/2.png' }], seed: 3 });
      throw new Error(`unexpected fetch ${url}`);
    }) as unknown as typeof fetch;
    const req = { prompt: 'p', referenceImages: [], width: 512, height: 512, count: 2 };
    const sel = { provider: 'fal' as const, model: 'fal-ai/flux' };
    expect(await new FalEngine('fal-key', 'https://q.test', 0.03, 5000, queue(true), 1, PLATFORM).generate(req, sel)).toMatchObject({ costUsd: 0.045, costActual: true });
    const est = await new FalEngine('fal-key', 'https://q.test', 0.03, 5000, queue(false), 1, PLATFORM).generate(req, sel);
    expect(est.costUsd).toBeCloseTo(0.06, 6); expect(est.costActual).toBeUndefined();
  });
});

describe('settling at the reported cost', () => {
  let a: Awaited<ReturnType<typeof makeApp>>, owner: Client, member: Client, studioId: string;
  beforeAll(async () => {
    a = await makeApp({ BALANCE_MODE: 'simulated', FAL_KEY: 'fal-key', FAL_QUEUE_URL: 'https://q.test', FAL_PLATFORM_URL: PLATFORM }, { startLoops: false });
    const p = await people(a, 1, { topUp: 100 }); owner = p.owner; member = p.members[0]!;
    studioId = (await ensureStudio(a.ctx)).id;
    await fund(owner, member.id, 1000, ['fal']);
  });
  afterAll(async () => { await a.close(); });

  it('the suite\'s fal provider (server key) reports the billed cost with the result', async () => {
    const f = (async (url: string, init?: RequestInit) => {
      const s = String(url);
      if (s.startsWith(PLATFORM)) return fakeFal({ vid_1: [ev('vid_1', 1.1)] })(url, init);
      if (s.endsWith('/status')) return json(200, { status: 'COMPLETED', metrics: { inference_time: 12 } });
      if (s.endsWith('/requests/vid_1')) return json(200, { video: { url: 'https://cdn.test/v.mp4' } });
      throw new Error(`unexpected fetch ${url}`);
    }) as unknown as typeof fetch;
    const p = new FalProvider(a.ctx, f);
    const id = JSON.stringify({ id: 'vid_1', s: 'https://q.test/fal-ai/v/requests/vid_1/status', r: 'https://q.test/fal-ai/v/requests/vid_1', c: 'x' });
    expect(await p.get(id)).toMatchObject({ status: 'succeeded', costUsd: 1.1, computeSec: 12 });
  });

  it('photos: every cost reported → settled actual; any at the price list → estimated', async () => {
    const who = { id: member.id, studioId, role: 'member' as const };
    const settleOf = async (ref: string) => (await a.ctx.db.select().from(ledger).where(and(eq(ledger.jobId, ref), eq(ledger.kind, 'settle'))))[0];
    const b1 = await new PhotoBill(a.ctx, who, 'ph_actual', 0.5, 'Photo', { vendor: 'fal' }).start();
    b1.add(0.045, true); await b1.finish();
    expect(await settleOf('ph_actual')).toMatchObject({ vendor: 'fal', estimated: false });
    const b2 = await new PhotoBill(a.ctx, who, 'ph_mixed', 0.5, 'Photo', { vendor: 'fal' }).start();
    b2.add(0.045, true); b2.add(0.03); await b2.finish();
    expect(await settleOf('ph_mixed')).toMatchObject({ vendor: 'fal', estimated: true });
  });

});
