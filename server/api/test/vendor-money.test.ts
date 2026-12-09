// Per-vendor money (owner 2026-12-08): the owner assigns a member credit per vendor; a member's run holds and settles
// against that vendor's credit only (strict: never unassigned, the old wallet, which waits for the owner to assign it); the owner sees each vendor's live balance read from
// the vendor's own API (fakes here: no real keys, no paid calls). Owner A, member B (and C, another member).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { ledger, moneyHolds, vendorCredits } from '../src/db/schema.js';
import { ensureStudio } from '../src/auth/auth.js';
import { makeApp, people, type Client } from './helpers.js';

type Who = { id: string; studioId: string; role: 'owner' | 'member' };

describe('per-vendor credit', () => {
  let a: Awaited<ReturnType<typeof makeApp>>, A: Client, B: Client, C: Client, studioId: string;
  let wsBalance = 5, falCurrency = 'USD', falStatus = 200;
  const seen: { url: string; headers: Record<string, string> }[] = [];
  /** WaveSpeed, fal and Muapi as their docs describe them; anything else fails the test. */
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    const h = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    seen.push({ url: String(url), headers: h });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (String(url) === 'https://ws.test/api/v3/balance') return h.authorization === 'Bearer ws-key' ? json(200, { code: 200, message: 'success', data: { balance: wsBalance } }) : json(401, {});
    if (String(url) === 'https://fal.test/v1/account/billing?expand=credits') return falStatus !== 200 ? json(falStatus, {}) : json(200, { username: 'x', credits: { current_balance: 12.5, currency: falCurrency } });
    if (String(url) === 'https://mu.test/api/v1/account/balance') return h['x-api-key'] === 'mu-key' ? json(200, { balance: 3.25 }) : json(401, {});
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
  const who = (c: Client): Who => ({ id: c.id, studioId, role: c.role as Who['role'] });
  const credit = async (c: Client, v: string) => (await a.ctx.db.select().from(vendorCredits).where(and(eq(vendorCredits.userId, c.id), eq(vendorCredits.vendor, v))))[0];
  const wallet = async (c: Client) => a.ctx.money.wallet(c.id, studioId);

  beforeAll(async () => {
    a = await makeApp({ BALANCE_MODE: 'simulated', PROVIDER_KEYS_SECRET: 'ab'.repeat(32), FAL_KEY: 'fal-key', ANTHROPIC_API_KEY: 'test-not-a-real-key',
      REPLICATE_API_TOKEN: 'r8_test_not_real', FAL_PLATFORM_URL: 'https://fal.test/v1', WAVESPEED_API_URL: 'https://ws.test/api/v3', MUAPI_API_URL: 'https://mu.test/api/v1',
      CAP_PER_USER_DAY_USD: '1000', CAP_PER_DAY_USD: '1000', CAP_PER_JOB_USD: '1000' }, { fetchFn: fakeFetch, startLoops: false });
    const p = await people(a, 2, { topUp: 100 }); A = p.owner; [B, C] = p.members as [Client, Client];
    studioId = (await ensureStudio(a.ctx)).id;
    // The owner connected WaveSpeed and Muapi with their own keys (stored encrypted, as POST /v1/providers does).
    const { sealKey, keyFromSecret } = await import('../src/byo/crypto.js');
    const { byoProviders } = await import('../src/db/schema.js');
    const secret = keyFromSecret('ab'.repeat(32))!;
    for (const [id, kind, key] of [['prv_ws', 'wavespeed', 'ws-key'], ['prv_mu', 'muapi', 'mu-key']] as const)
      await a.ctx.db.insert(byoProviders).values({ id, studioId, kind, label: kind, keyEnc: sealKey(secret, key, id), keyLast4: key.slice(-4), status: 'ok', createdAt: Date.now(), updatedAt: Date.now() });
  });
  afterAll(async () => { await a.close(); });

  it('migration: a member\'s old tokens are their "unassigned" credit: kept, but not spendable on a vendor run until assigned', async () => {
    // Credit sent the old way (no vendor) is unassigned. Strict (owner 2026-12-08): a Replicate run with no Replicate
    // credit is refused before it starts, however much unassigned credit there is, and nothing is taken.
    expect((await A.req('POST', '/v1/wallets/transfer', { toUserId: B.id, tokens: 300 })).status).toBe(200);
    const e = await a.ctx.money.hold(who(B), 'job_legacy0', 1, { perJob: false, vendor: 'replicate' }).catch(x => x);
    expect(e).toMatchObject({ status: 402, code: 'insufficient_tokens', message: 'Not enough Replicate credit · ask the studio owner to add more', extra: { vendor: 'replicate' } });
    expect(await wallet(B)).toMatchObject({ tokens: 300, held: 0 });
    expect(await a.ctx.db.select().from(moneyHolds).where(eq(moneyHolds.refId, 'job_legacy0'))).toEqual([]);
    // The member's views: unassigned is shown apart, marked not spendable, and not in what they can spend.
    expect((await B.req('GET', '/v1/wallet')).body).toMatchObject({ tokens: 0, usd: 0, unassignedTokens: 300 });
    let b = (await B.req('GET', '/v1/balances')).body;
    expect(b).toMatchObject({ role: 'member', total: { usd: 0 }, unassigned: { leftUsd: 3, spendable: false, note: 'Not spendable until the studio owner assigns it to a vendor' } });
    expect((await A.req('GET', '/v1/members')).body.find((m: any) => m.id === B.id)).toMatchObject({ unassignedTokens: 300, spendableTokens: 0 });
    expect((await A.req('GET', '/v1/balances')).body.membersUnassignedNote).toMatch(/can't spend unassigned credit until you assign it/);
    // The owner moves 100 of it onto Replicate: now the run goes, on Replicate credit only.
    expect((await A.req('POST', '/v1/wallets/assign', { userId: B.id, vendor: 'replicate', tokens: 100 })).status).toBe(200);
    const h = await a.ctx.money.hold(who(B), 'job_legacy', 1, { perJob: false, vendor: 'replicate' });
    expect(h).toBe(100);
    expect(await credit(B, 'replicate')).toMatchObject({ tokens: 0, held: 100 });
    expect((await wallet(B)).tokens).toBe(200);
    await a.ctx.money.settle(studioId, B.id, 'job_legacy', h, 0.6, 'test', { estimated: false });
    expect(await credit(B, 'replicate')).toMatchObject({ tokens: 40, held: 0 });
    expect(await wallet(B)).toMatchObject({ tokens: 200, held: 0 });
    const [row] = await a.ctx.db.select().from(ledger).where(and(eq(ledger.jobId, 'job_legacy'), eq(ledger.kind, 'settle')));
    expect(row).toMatchObject({ vendor: 'replicate', estimated: false, amountUsd: 0.6 });
    // A run that bills no vendor (dev and simulated engines) still uses unassigned.
    const hn = await a.ctx.money.hold(who(B), 'job_sim', 0.1, { perJob: false, vendor: null });
    expect(await wallet(B)).toMatchObject({ tokens: 190, held: 10 });
    await a.ctx.money.release(studioId, B.id, 'job_sim', hn);
    // A hold from before this release has no record: released in full to the wallet, as it was taken.
    await a.ctx.money.release(studioId, B.id, 'job_old_release_noop', 0);
    expect(await wallet(B)).toMatchObject({ tokens: 200, held: 0 });
    b = (await B.req('GET', '/v1/balances')).body;
    expect(b).toMatchObject({ unassigned: { leftUsd: 2, spendable: false }, total: { usd: 0.4 } });
    expect(b.vendors.find((v: any) => v.vendor === 'replicate')).toMatchObject({ spentUsd: 0.6, leftUsd: 0.4 });
  });

  it('a run holds and settles on THAT vendor\'s credit only; release returns it there', async () => {
    expect((await A.req('POST', '/v1/wallets/transfer', { toUserId: B.id, tokens: 200, vendor: 'muapi' })).status).toBe(200);
    expect((await credit(B, 'muapi'))).toMatchObject({ tokens: 200, held: 0 });
    const h = await a.ctx.money.hold(who(B), 'job_mu', 1.5, { perJob: false, vendor: 'muapi' });
    expect(await credit(B, 'muapi')).toMatchObject({ tokens: 50, held: 150 });
    expect((await wallet(B)).tokens).toBe(200); // unassigned untouched
    expect((await a.ctx.db.select().from(moneyHolds).where(eq(moneyHolds.refId, 'job_mu')))[0]).toMatchObject({ vendor: 'muapi', vendorTokens: 150, walletTokens: 0 });
    await a.ctx.money.settle(studioId, B.id, 'job_mu', h, 1.0, 'Video', { estimated: false });
    expect(await credit(B, 'muapi')).toMatchObject({ tokens: 100, held: 0 });
    expect(await a.ctx.db.select().from(moneyHolds).where(eq(moneyHolds.refId, 'job_mu'))).toEqual([]);
    // A failed run gives it all back to the vendor credit.
    const h2 = await a.ctx.money.hold(who(B), 'job_mu2', 0.8, { perJob: false, vendor: 'muapi' });
    await a.ctx.money.release(studioId, B.id, 'job_mu2', h2, 'failed');
    expect(await credit(B, 'muapi')).toMatchObject({ tokens: 100, held: 0 });
    // Short on the vendor with unassigned to spare (200): refused, never topped up from unassigned; nothing held.
    const e = await a.ctx.money.hold(who(B), 'job_mu3', 1.5, { perJob: false, vendor: 'muapi' }).catch(x => x);
    expect(e).toMatchObject({ status: 402, code: 'insufficient_tokens', message: 'Not enough Muapi credit · ask the studio owner to add more', extra: { vendor: 'muapi' } });
    expect(await credit(B, 'muapi')).toMatchObject({ tokens: 100, held: 0 });
    expect(await wallet(B)).toMatchObject({ tokens: 200, held: 0 });
    expect(await a.ctx.db.select().from(moneyHolds).where(eq(moneyHolds.refId, 'job_mu3'))).toEqual([]);
  });

  it('an overrun settles from that vendor\'s credit, then studio overhead; never from unassigned', async () => {
    const h = await a.ctx.money.hold(who(B), 'job_over', 0.5, { perJob: false, vendor: 'muapi' }); // 50 of B's 100 muapi tokens
    await a.ctx.money.settle(studioId, B.id, 'job_over', h, 4.0, 'ran long', { estimated: false });
    // $0.50 held + the other $0.50 of Muapi credit; the last $3.00 is the studio's overhead.
    expect(await credit(B, 'muapi')).toMatchObject({ tokens: 0, held: 0 });
    expect(await wallet(B)).toMatchObject({ tokens: 200, held: 0 }); // unassigned untouched
    const over = await a.ctx.db.select().from(ledger).where(and(eq(ledger.jobId, 'job_over'), eq(ledger.kind, 'overhead')));
    expect(over[0]!.amountUsd).toBeCloseTo(3.0, 6);
    expect(await a.ctx.db.select().from(moneyHolds).where(eq(moneyHolds.refId, 'job_over'))).toEqual([]);
  });

  it('no credit on that vendor is a plain refusal before anything starts, whatever is unassigned', async () => {
    const e = await a.ctx.money.hold(who(B), 'job_fal', 0.2, { perJob: false, vendor: 'fal' }).catch(x => x);
    expect(e).toMatchObject({ status: 402, code: 'insufficient_tokens', message: 'Not enough fal credit · ask the studio owner to add more' });
    expect(e.extra).toEqual({ vendor: 'fal' }); // the apps' existing insufficient_tokens handling, with the vendor named
    expect(await a.ctx.db.select().from(moneyHolds).where(eq(moneyHolds.refId, 'job_fal'))).toEqual([]);
    // Members' Claude too: unassigned credit doesn't count, only Anthropic credit.
    await A.req('POST', '/v1/wallets/transfer', { toUserId: B.id, tokens: 500 });
    const s = await a.ctx.money.hold(who(B), 'turn_x', 0.2, { perJob: false, vendor: 'anthropic' }).catch(x => x);
    expect(s).toMatchObject({ code: 'insufficient_tokens', message: 'Not enough Claude (Anthropic) credit · ask the studio owner to add more' });
    expect((await wallet(B)).tokens).toBe(700);
  });

  it('allocation limits: a vendor with a live balance caps what members can hold there; others follow the studio balance', async () => {
    // WaveSpeed's live balance is $5 (fake): $6 more can't be handed out on it.
    const r = await A.req('POST', '/v1/wallets/transfer', { toUserId: B.id, tokens: 600, vendor: 'wavespeed' });
    expect(r.status).toBe(402);
    expect(r.body.code).toBe('over_vendor_balance');
    expect((await A.req('POST', '/v1/wallets/transfer', { toUserId: B.id, tokens: 400, vendor: 'wavespeed' })).status).toBe(200);
    const r2 = await A.req('POST', '/v1/wallets/transfer', { toUserId: C.id, tokens: 200, vendor: 'wavespeed' });
    expect(r2.body.code).toBe('over_vendor_balance');
    expect(r2.body.error).toMatch(/room for 100 more tokens/);
    // Moving unassigned credit onto a vendor obeys the same room; and back again.
    expect((await A.req('POST', '/v1/wallets/assign', { userId: B.id, vendor: 'wavespeed', tokens: 150 })).body.code).toBe('over_vendor_balance');
    const m = (await A.req('POST', '/v1/wallets/assign', { userId: B.id, vendor: 'wavespeed', tokens: 100 })).body.member;
    expect(m.vendors.find((v: any) => v.vendor === 'wavespeed')).toMatchObject({ tokens: 500 });
    expect(m.unassignedTokens).toBe(600);
    expect((await A.req('POST', '/v1/wallets/assign', { userId: B.id, vendor: 'wavespeed', tokens: -50 })).body.member.unassignedTokens).toBe(650);
    expect((await A.req('POST', '/v1/wallets/assign', { userId: B.id, vendor: 'wavespeed', tokens: -5000 })).status).toBe(400);
    // Replicate has no balance API: only the studio balance (recorded top-ups) limits it.
    expect((await A.req('POST', '/v1/wallets/transfer', { toUserId: C.id, tokens: 2000, vendor: 'replicate' })).status).toBe(200);
    expect((await A.req('POST', '/v1/wallets/transfer', { toUserId: C.id, tokens: 1_000_000, vendor: 'replicate' })).body.code).toBe('over_allocation');
    // Reclaim from one vendor.
    expect((await A.req('POST', '/v1/wallets/reclaim', { fromUserId: C.id, tokens: 500, vendor: 'replicate' })).status).toBe(200);
    expect(await credit(C, 'replicate')).toMatchObject({ tokens: 1500 });
    expect((await A.req('POST', '/v1/wallets/reclaim', { fromUserId: C.id, tokens: 5000, vendor: 'replicate' })).status).toBe(400);
    // The studio's money never double-counts: vendor credit is members' unspent money.
    const owner = (await A.req('GET', '/v1/studio/balance')).body;
    expect(owner.membersCreditUsd).toBeGreaterThanOrEqual(15 + 4.5 + 4.5);
  });

  it('a per-member daily cap on one vendor', async () => {
    expect((await A.req('PATCH', `/v1/members/${C.id}/vendors/replicate`, { capPerDay: 1 })).body.vendors.find((v: any) => v.vendor === 'replicate')).toMatchObject({ capPerDayUsd: 1 });
    const h = await a.ctx.money.hold(who(C), 'job_cap1', 0.7, { perJob: false, vendor: 'replicate' });
    const e = await a.ctx.money.hold(who(C), 'job_cap2', 0.7, { perJob: false, vendor: 'replicate' }).catch(x => x);
    expect(e).toMatchObject({ code: 'over_vendor_day_limit' });
    expect(e.message).toMatch(/daily Replicate limit/);
    await a.ctx.money.release(studioId, C.id, 'job_cap1', h);
    expect((await A.req('PATCH', `/v1/members/${C.id}/vendors/replicate`, { capPerDay: null })).status).toBe(200);
    expect((await B.req('PATCH', `/v1/members/${C.id}/vendors/replicate`, { capPerDay: 50 })).status).toBe(403);
    expect((await A.req('PATCH', `/v1/members/${C.id}/vendors/nope`, { capPerDay: 1 })).status).toBe(400);
  });

  it('the owner sees each vendor\'s LIVE balance from its API (60 s cache); vendors without a balance API say so', async () => {
    a.ctx.vendorBalances.clear();
    const before = seen.length;
    const o = (await A.req('GET', '/v1/balances')).body;
    const byV = Object.fromEntries(o.vendors.map((v: any) => [v.vendor, v]));
    expect(byV.wavespeed).toMatchObject({ balanceUsd: 5, source: 'vendor', allocatedUsd: 4.5, unallocatedUsd: 0.5 });
    expect(byV.muapi).toMatchObject({ balanceUsd: 3.25, source: 'vendor' });
    expect(byV.fal).toMatchObject({ balanceUsd: 12.5, source: 'vendor' });
    expect(byV.replicate).toMatchObject({ balanceUsd: null, source: 'unavailable', reason: expect.stringMatching(/no balance API/) });
    expect(byV.anthropic).toMatchObject({ balanceUsd: null, source: 'unavailable', reason: expect.stringMatching(/Balance not available from Anthropic/) });
    expect(o.total).toMatchObject({ usd: 20.75, complete: false });
    expect(o.total.missing).toEqual(expect.arrayContaining(['Replicate', 'Claude (Anthropic)']));
    expect(o.total.label).toMatch(/^\$20\.75 \+ \d+ not readable$/);
    // The keys went only into the documented headers; never into an answer.
    const calls = seen.slice(before);
    expect(calls.find(c => c.url.includes('ws.test'))!.headers.authorization).toBe('Bearer ws-key');
    expect(calls.find(c => c.url.includes('mu.test'))!.headers['x-api-key']).toBe('mu-key');
    expect(calls.find(c => c.url.includes('fal.test'))!.headers.authorization).toBe('Key fal-key');
    expect(JSON.stringify(o)).not.toMatch(/ws-key|mu-key|fal-key|r8_test/);
    // Cached for 60 s; ?fresh=1 reads again.
    await A.req('GET', '/v1/balances');
    expect(seen.length).toBe(before + calls.length);
    wsBalance = 7;
    expect((await A.req('GET', '/v1/balances?fresh=1')).body.vendors.find((v: any) => v.vendor === 'wavespeed').balanceUsd).toBe(7);
  });

  it('a vendor that refuses the key or answers in another currency shows the reason, not a guess', async () => {
    falStatus = 403;
    let fal = (await A.req('GET', '/v1/balances?fresh=1')).body.vendors.find((v: any) => v.vendor === 'fal');
    expect(fal).toMatchObject({ balanceUsd: null, source: 'unavailable', reason: expect.stringMatching(/billing:usage:read/) });
    falStatus = 200; falCurrency = 'EUR';
    fal = (await A.req('GET', '/v1/balances?fresh=1')).body.vendors.find((v: any) => v.vendor === 'fal');
    expect(fal.reason).toMatch(/EUR, not USD/);
    falCurrency = 'USD';
  });

  it('privacy: a member sees only their own credit and history, never the owner\'s vendor balances or another member\'s', async () => {
    const mb = (await B.req('GET', '/v1/balances?fresh=1')).body;
    expect(mb.role).toBe('member');
    expect(JSON.stringify(mb)).not.toMatch(/balanceUsd|allocatedUsd|unallocated|"studio"|studioBalance/);
    expect(mb.vendors.map((v: any) => v.vendor)).not.toContain('fal');
    expect(mb.vendors.find((v: any) => v.vendor === 'wavespeed')).toMatchObject({ loadedUsd: 4.5, leftUsd: 4.5 });
    // History: B's own, whatever userId says; the owner may read C's.
    const hb = (await B.req('GET', `/v1/balances/history?userId=${C.id}`)).body.items;
    expect(hb.length).toBeGreaterThan(0);
    expect(hb.every((x: any) => !String(x.note ?? '').includes('job_cap'))).toBe(true);
    const ids = (await a.ctx.db.select({ id: ledger.id }).from(ledger).where(eq(ledger.userId, B.id))).map(r => r.id);
    expect(hb.every((x: any) => ids.includes(x.id))).toBe(true);
    const settle = hb.find((x: any) => x.kind === 'settle' && x.vendor === 'muapi');
    expect(settle).toMatchObject({ cost: 'actual', name: 'Muapi' });
    const hc = (await A.req('GET', `/v1/balances/history?userId=${C.id}&vendor=replicate`)).body.items;
    expect(hc.every((x: any) => x.vendor === 'replicate')).toBe(true);
    expect((await A.req('GET', '/v1/balances/history?userId=u_nobody')).status).toBe(404);
    // Owner-only money endpoints stay owner-only.
    for (const [m, u, body] of [['POST', '/v1/wallets/transfer', { toUserId: C.id, tokens: 1, vendor: 'muapi' }], ['POST', '/v1/wallets/assign', { userId: B.id, vendor: 'muapi', tokens: 1 }],
      ['GET', '/v1/ledger', undefined], ['GET', '/v1/members', undefined]] as const)
      expect([(await B.req(m, u, body)).status, u]).toEqual([403, u]);
  });
});

// Strict-mode audit (coordinator 2026-12-08): every paid path names its vendor; a member's paid run that still bills no
// vendor in production (simulated photos, the mock suite, a custom-http image endpoint) is refused plainly, never paid
// from unassigned. Dev setups keep spending unassigned on those (NO_VENDOR_RUNS, default by NODE_ENV + DEV_MODE).
describe('no-vendor runs in production', () => {
  let a: Awaited<ReturnType<typeof makeApp>>, A: Client, B: Client, studioId: string;
  const who = (c: Client) => ({ id: c.id, studioId, role: c.role as 'owner' | 'member' });
  beforeAll(async () => {
    a = await makeApp({ BALANCE_MODE: 'simulated', NO_VENDOR_RUNS: 'refuse', IMAGE_PROVIDER: 'simulated', CAP_PER_USER_DAY_USD: '1000', CAP_PER_DAY_USD: '1000', CAP_PER_JOB_USD: '1000' });
    const p = await people(a, 1, { topUp: 100 }); A = p.owner; B = p.members[0]!;
    studioId = (await ensureStudio(a.ctx)).id;
    expect((await A.req('POST', '/v1/wallets/transfer', { toUserId: B.id, tokens: 500 })).status).toBe(200); // unassigned
  });
  afterAll(async () => { await a.close(); });

  it('the default: refuse in production, unassigned in dev', async () => {
    const { loadConfig } = await import('../src/config.js');
    expect(loadConfig({ NODE_ENV: 'production', DATABASE_URL: 'postgres://u@h/db' }).noVendorRuns).toBe('refuse');
    expect(loadConfig({ NODE_ENV: 'production', DEV_MODE: 'true' }).noVendorRuns).toBe('unassigned');
    expect(loadConfig({ NODE_ENV: 'development' }).noVendorRuns).toBe('unassigned');
    expect(a.ctx.config.noVendorRuns).toBe('refuse');
  });

  it('a member\'s paid run with no vendor is refused before it starts, with unassigned credit to spare', async () => {
    const e = await a.ctx.money.hold(who(B), 'job_nov', 0.2, { perJob: false, vendor: null }).catch(x => x);
    expect(e).toMatchObject({ status: 402, code: 'no_vendor', message: "This can't be charged to a provider yet · ask the studio owner" });
    expect(await a.ctx.money.wallet(B.id, studioId)).toMatchObject({ tokens: 500, held: 0 });
    expect(await a.ctx.db.select().from(moneyHolds).where(eq(moneyHolds.refId, 'job_nov'))).toEqual([]);
    // Free runs, the owner's own runs and vendor runs aren't affected.
    expect(Math.abs(await a.ctx.money.hold(who(B), 'job_free', 0, { perJob: false, vendor: null }))).toBe(0);
    const ho = await a.ctx.money.hold(who(A), 'job_own', 0.2, { perJob: false, vendor: null });
    await a.ctx.money.release(studioId, A.id, 'job_own', ho);
    expect((await A.req('POST', '/v1/wallets/transfer', { toUserId: B.id, tokens: 100, vendor: 'replicate' })).status).toBe(200);
    const hv = await a.ctx.money.hold(who(B), 'job_rep', 0.2, { perJob: false, vendor: 'replicate' });
    await a.ctx.money.release(studioId, B.id, 'job_rep', hv);
  });

  it('over HTTP: a member\'s photos on the simulated engine are refused plainly; nothing is made or held', async () => {
    const { demoModel } = await import('./helpers.js');
    const modelId = (await demoModel(A, { share: true })).id;
    const r = await B.req('POST', '/v1/shoots', { modelId, count: 1 });
    expect(r.status).toBe(402);
    expect(r.body).toMatchObject({ code: 'no_vendor', error: "This can't be charged to a provider yet · ask the studio owner" });
    expect(await a.ctx.money.wallet(B.id, studioId)).toMatchObject({ tokens: 500, held: 0 });
  });

  it('an overrun on a hold that billed no vendor (a free estimate) is studio overhead, never unassigned', async () => {
    const h = await a.ctx.money.hold(who(B), 'job_free2', 0, { perJob: false, vendor: null });
    await a.ctx.money.settle(studioId, B.id, 'job_free2', h, 0.3, 'ran');
    expect((await a.ctx.money.wallet(B.id, studioId)).tokens).toBe(500);
    const over = await a.ctx.db.select().from(ledger).where(and(eq(ledger.jobId, 'job_free2'), eq(ledger.kind, 'overhead')));
    expect(over[0]!.amountUsd).toBeCloseTo(0.3, 6);
  });
});
