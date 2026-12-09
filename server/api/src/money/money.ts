// Money: per-user token wallets, holds, settlement, caps, and the owner-loaded studio balance.
//
// - Every user has a token wallet (1 token = TOKEN_USD). Members are funded by the owner (transfer / reclaim).
// - The studio balance (2026-11-04, plans/app-cleanup.md) = the owner's recorded top-ups − every engine's spending in
//   this ledger since `balanceSince`. The owner's wallet = studio balance − members' unspent tokens − owners' holds.
//   That number is also the owner's "available to send", so credit handed out can never exceed the money loaded.
//   RunPod's own balance no longer backs anything (it is only shown in owner Settings → Engines).
// - Jobs hold the estimated price from the requester's wallet, settle to the actual cost when done, and release the
//   hold in full on failure. Fixed-price work (shoots, outfit sets, sheet fills, LoRA sets) is charged at once.
// - Caps: per job, per user per day (owner-configurable per user), and per studio per day.
// - Per-vendor credit (owner 2026-12-08): the owner assigns a member credit on each vendor account ("$10 on WaveSpeed",
//   vendor_credits). A member's run holds and settles against their credit on THAT vendor only (owner 2026-12-08,
//   strict): not enough is a plain refusal before anything starts. "Unassigned" credit (the token wallet from before) is
//   not spendable on a vendor run: it is a pool the owner moves onto vendors (POST /v1/wallets/assign). Only a run that
//   bills no vendor (dev and simulated engines) uses it. Each open hold records where its tokens came from (money_holds)
//   so release and settle return them there.
//   Ledger rows carry the vendor, and spend rows say whether the amount is MUSE's quote (`estimated`) or metered.
// All money operations for a studio run one at a time (single API instance), so two jobs can't overspend a wallet.
import { assignmentsByUser } from '../auth/access.js';
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import type { Ctx, AuthUser } from '../ctx.js';
import { desc } from 'drizzle-orm';
import { ledger, moneyHolds, studioSettings, topups, users, vendorCredits, wallets } from '../db/schema.js';
import { VENDOR_NAMES, type Vendor } from './vendors.js';
import { ApiError } from '../errors.js';
import { compact, dayStart, monthStart, uid } from '../lib/util.js';
import { videosLeft } from '../pricing.js';
import { GPU_OFF_REASON } from '../gpu/controller.js';

export type RunpodBalance = { source: 'runpod' | 'simulated' | 'unavailable'; balance: number | null; spendPerHour?: number; reason?: string };
type Who = { id: string; studioId: string; role: 'owner' | 'member' };

const SPEND_KINDS = ['settle', 'charge', 'overhead', 'warmup', 'warm'];
const EPS = 1e-9;

class Mutex {
  private tail = new Map<string, Promise<unknown>>();
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tail.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.tail.set(key, next);
    next.finally(() => { if (this.tail.get(key) === next) this.tail.delete(key); }).catch(() => {});
    return next;
  }
}

export class Money {
  private lock = new Mutex();
  private rpCache: { at: number; value: RunpodBalance } | null = null;
  constructor(private ctx: Ctx) {}

  get rate() { return this.ctx.config.TOKEN_USD; }
  /** Dollars → tokens, rounded up to the next whole token (an estimate of $0.6739 holds 68 tokens at $0.01). */
  toTokens(usd: number) { return Math.ceil(Math.round((usd / this.rate) * 1e6) / 1e6 - EPS); }
  toUsd(tokens: number) { return Math.round(tokens * this.rate * 1e8) / 1e8; }

  // ------------------------------------------------------------------ RunPod balance
  /** The real RunPod credit (cached 30 s), the dev stand-in, or "unavailable". The API key is never logged. */
  async runpodBalance(studioId: string): Promise<RunpodBalance> {
    const c = this.ctx.config;
    if (c.balanceMode === 'simulated') {
      const s = await this.settings(studioId);
      return { source: 'simulated', balance: s.simBalance };
    }
    // The GPU is off (GPU_MODE=off, or runpod without a key): no RunPod call at all (plans/gpu-off.md).
    if (this.ctx.gpu?.mode === 'off') return { source: 'unavailable', balance: null, reason: GPU_OFF_REASON };
    if (!this.ctx.runpod.configured) return { source: 'unavailable', balance: null, reason: 'RUNPOD_API_KEY is not set' };
    if (this.rpCache && Date.now() - this.rpCache.at < c.BALANCE_CACHE_SEC * 1000) return this.rpCache.value;
    try {
      const me = await this.ctx.runpod.myself();
      const value: RunpodBalance = { source: 'runpod', balance: Number(me.clientBalance), spendPerHour: Number(me.currentSpendPerHr) };
      this.rpCache = { at: Date.now(), value };
      return value;
    } catch (e) {
      this.ctx.log.warn({ err: (e as Error).message }, 'RunPod balance unavailable');
      const value: RunpodBalance = { source: 'unavailable', balance: null, reason: 'RunPod did not answer' };
      this.rpCache = { at: Date.now() - (c.BALANCE_CACHE_SEC - 5) * 1000, value }; // retry in 5 s
      return value;
    }
  }
  invalidateRunpodCache() { this.rpCache = null; }

  async settings(studioId: string) {
    const [s] = await this.ctx.db.select().from(studioSettings).where(eq(studioSettings.studioId, studioId));
    if (s) {
      if (s.balanceSince != null) return s;
      const now = Date.now();
      await this.ctx.db.update(studioSettings).set({ balanceSince: now }).where(and(eq(studioSettings.studioId, studioId), sql`${studioSettings.balanceSince} is null`));
      return { ...s, balanceSince: now };
    }
    const now = Date.now();
    const [created] = await this.ctx.db.insert(studioSettings).values({ studioId, simBalance: 0, balanceSince: now }).onConflictDoNothing().returning();
    // Dev and tests (BALANCE_MODE=simulated): a new studio starts with SIM_START_BALANCE as an opening top-up.
    if (created && this.ctx.config.balanceMode === 'simulated' && this.ctx.config.SIM_START_BALANCE > 0) {
      await this.insertTopUp(studioId, null, this.ctx.config.SIM_START_BALANCE, 'Dev opening balance', now);
    }
    return (await this.ctx.db.select().from(studioSettings).where(eq(studioSettings.studioId, studioId)))[0]!;
  }

  // ------------------------------------------------------------------ studio balance (owner-loaded)
  private async insertTopUp(studioId: string, by: string | null, usd: number, note: string | null, paidAt: number) {
    const now = Date.now();
    const id = uid('top');
    await this.ctx.db.insert(topups).values({ id, studioId, amountUsd: usd, note, paidAt, createdBy: by, createdAt: now });
    await this.row({ studioId, userId: by, actorId: by, jobId: null, kind: 'topup', amountUsd: usd, tokens: 0, note: `Added $${usd.toFixed(2)}${note ? ` · ${note}` : ''}` });
    return id;
  }

  /** The owner records money they loaded ("Added $20"). */
  async recordTopUp(owner: Who, t: { amountUsd: number; note?: string | null; at?: number }, notify = true) {
    await this.lock.run(owner.studioId, async () => {
      await this.settings(owner.studioId);
      await this.insertTopUp(owner.studioId, owner.id, Math.round(t.amountUsd * 100) / 100, t.note?.trim() || null, t.at ?? Date.now());
    });
    if (notify) await this.notify(owner.studioId, [owner.id]);
  }

  /** The studio balance card and the top-up list moved: owners only (members never see the studio's money). */
  async notifyStudio(studioId: string) {
    try {
      if (!this.ctx.hub.connectedUsers(studioId).size) return;
      await this.ctx.hub.emitOwners(studioId, async () => ({ type: 'studio', studioBalance: await this.studioBalanceView(studioId) }));
    } catch (e) {
      this.ctx.log.warn({ err: (e as Error).message }, 'studio notify failed');
    }
  }

  async topUps(studioId: string, limit = 50) {
    const rows = await this.ctx.db.select().from(topups).where(eq(topups.studioId, studioId)).orderBy(desc(topups.createdAt)).limit(Math.min(500, Math.max(1, limit)));
    return rows.map(r => ({ id: r.id, amountUsd: r.amountUsd, note: r.note, paidAt: r.paidAt, createdAt: r.createdAt, createdBy: r.createdBy }));
  }

  /** Top-ups − every engine's spending since the studio ledger started. */
  async studioTotals(studioId: string) {
    const s = await this.settings(studioId);
    const since = s.balanceSince ?? 0;
    const [t] = await this.ctx.db.select({ s: sql<number>`coalesce(sum(${topups.amountUsd}), 0)`, n: sql<number>`count(*)` }).from(topups).where(eq(topups.studioId, studioId));
    const toppedUpUsd = r8(Number(t?.s ?? 0));
    const spentUsd = r8(await this.spend(studioId, since));
    return { since, toppedUpUsd, spentUsd, balanceUsd: r8(toppedUpUsd - spentUsd), topUpCount: Number(t?.n ?? 0) };
  }

  /** GET /v1/studio/balance */
  async studioBalanceView(studioId: string) {
    const t = await this.studioTotals(studioId);
    const a = await this.ownerAvailable(studioId);
    return {
      balanceUsd: t.balanceUsd, toppedUpUsd: t.toppedUpUsd, spentUsd: t.spentUsd, membersCreditUsd: a.membersUnspentUsd, heldUsd: a.ownersHeldUsd,
      availableUsd: a.usd, since: t.since, needsFirstTopUp: t.topUpCount === 0, topUps: await this.topUps(studioId, 20),
    };
  }

  // ------------------------------------------------------------------ wallets
  async wallet(userId: string, studioId: string) {
    const [w] = await this.ctx.db.select().from(wallets).where(eq(wallets.userId, userId));
    if (w) return w;
    await this.ctx.db.insert(wallets).values({ userId, studioId, tokens: 0, held: 0, updatedAt: Date.now() }).onConflictDoNothing();
    return (await this.ctx.db.select().from(wallets).where(eq(wallets.userId, userId)))[0]!;
  }

  /** Σ members' unspent tokens (spendable + held) and Σ owners' held tokens, for the studio. */
  private async pools(studioId: string) {
    const rows = await this.ctx.db.select({ role: users.role, tokens: wallets.tokens, held: wallets.held })
      .from(wallets).innerJoin(users, eq(users.id, wallets.userId)).where(eq(wallets.studioId, studioId));
    let membersUnspent = 0, ownersHeld = 0;
    for (const r of rows) {
      if (r.role === 'owner') ownersHeld += r.held;
      else membersUnspent += r.tokens + r.held;
    }
    // Credit assigned on vendors is members' unspent money too.
    const [v] = await this.ctx.db.select({ s: sql<number>`coalesce(sum(${vendorCredits.tokens} + ${vendorCredits.held}), 0)` }).from(vendorCredits).where(eq(vendorCredits.studioId, studioId));
    membersUnspent += Number(v?.s ?? 0);
    return { membersUnspent, ownersHeld };
  }

  /** What the owner can spend or send: studio balance − members' unspent tokens − owners' holds (USD). May be negative. */
  async ownerAvailable(studioId: string): Promise<{ usd: number; studioUsd: number; membersUnspentUsd: number; ownersHeldUsd: number }> {
    const t = await this.studioTotals(studioId);
    const p = await this.pools(studioId);
    const membersUnspentUsd = this.toUsd(p.membersUnspent), ownersHeldUsd = this.toUsd(p.ownersHeld);
    return { usd: r8(t.balanceUsd - membersUnspentUsd - ownersHeldUsd), studioUsd: t.balanceUsd, membersUnspentUsd, ownersHeldUsd };
  }

  async spend(studioId: string, since: number, userId?: string) {
    const conds = [eq(ledger.studioId, studioId), gte(ledger.createdAt, since), inArray(ledger.kind, SPEND_KINDS)];
    if (userId) conds.push(eq(ledger.userId, userId));
    const [r] = await this.ctx.db.select({ s: sql<number>`coalesce(sum(${ledger.amountUsd}), 0)` }).from(ledger).where(and(...conds));
    return Number(r?.s ?? 0);
  }
  private async heldUsd(studioId: string, userId?: string, vendor?: Vendor) {
    let n = 0;
    if (!vendor) {
      const conds = [eq(wallets.studioId, studioId)];
      if (userId) conds.push(eq(wallets.userId, userId));
      const [r] = await this.ctx.db.select({ s: sql<number>`coalesce(sum(${wallets.held}), 0)` }).from(wallets).where(and(...conds));
      n += Number(r?.s ?? 0);
    }
    const vc = [eq(vendorCredits.studioId, studioId)];
    if (userId) vc.push(eq(vendorCredits.userId, userId));
    if (vendor) vc.push(eq(vendorCredits.vendor, vendor));
    const [v] = await this.ctx.db.select({ s: sql<number>`coalesce(sum(${vendorCredits.held}), 0)` }).from(vendorCredits).where(and(...vc));
    return this.toUsd(n + Number(v?.s ?? 0));
  }
  /** Spend on one vendor (settle, charge, GPU lines), optionally by one user, since a time. */
  async vendorSpend(studioId: string, vendor: Vendor, since: number, userId?: string) {
    const conds = [eq(ledger.studioId, studioId), gte(ledger.createdAt, since), inArray(ledger.kind, SPEND_KINDS), eq(ledger.vendor, vendor)];
    if (userId) conds.push(eq(ledger.userId, userId));
    const [r] = await this.ctx.db.select({ s: sql<number>`coalesce(sum(${ledger.amountUsd}), 0)` }).from(ledger).where(and(...conds));
    return Number(r?.s ?? 0);
  }

  // ------------------------------------------------------------------ per-vendor credit
  /** A member's credit row on a vendor (made at zero on first use). */
  async credit(userId: string, studioId: string, vendor: Vendor) {
    const [c] = await this.ctx.db.select().from(vendorCredits).where(and(eq(vendorCredits.userId, userId), eq(vendorCredits.vendor, vendor)));
    if (c) return c;
    await this.ctx.db.insert(vendorCredits).values({ userId, studioId, vendor, tokens: 0, held: 0, updatedAt: Date.now() }).onConflictDoNothing();
    return (await this.ctx.db.select().from(vendorCredits).where(and(eq(vendorCredits.userId, userId), eq(vendorCredits.vendor, vendor))))[0]!;
  }
  private async moveCredit(userId: string, vendor: Vendor, d: { tokens?: number; held?: number }) {
    if (!d.tokens && !d.held) return;
    await this.ctx.db.update(vendorCredits).set({
      tokens: sql`${vendorCredits.tokens} + ${d.tokens ?? 0}`, held: sql`greatest(${vendorCredits.held} + ${d.held ?? 0}, 0)`, updatedAt: Date.now(),
    }).where(and(eq(vendorCredits.userId, userId), eq(vendorCredits.vendor, vendor)));
  }
  private async moveWallet(userId: string, d: { tokens?: number; held?: number }) {
    if (!d.tokens && !d.held) return;
    await this.ctx.db.update(wallets).set({ tokens: sql`${wallets.tokens} + ${d.tokens ?? 0}`, held: sql`greatest(${wallets.held} + ${d.held ?? 0}, 0)`, updatedAt: Date.now() })
      .where(eq(wallets.userId, userId));
  }
  /** "Not enough WaveSpeed credit · ask the studio owner to add more" (a vendor run), else the plain token refusal. */
  private shortOf(vendor: Vendor | null | undefined, have: number) {
    return vendor
      // The same code the apps already handle (insufficient_tokens), the vendor named in the words and in `vendor`.
      ? Object.assign(new ApiError(402, 'insufficient_tokens', `Not enough ${VENDOR_NAMES[vendor]} credit · ask the studio owner to add more`), { extra: { vendor } })
      : new ApiError(402, 'insufficient_tokens', `Not enough tokens · ask the studio owner for more (you have ${have})`);
  }
  /**
   * A member's split of `tokens`: on a vendor run, all from their credit on THAT vendor (strict, owner 2026-12-08: never
   * from unassigned). A paid run that bills no vendor is refused in production (config noVendorRuns "refuse"); only dev
   * and simulated setups ("unassigned") pay it from unassigned. Throws when short.
   */
  private async splitFor(u: Who, tokens: number, vendor: Vendor | null | undefined) {
    if (vendor) {
      const c = await this.credit(u.id, u.studioId, vendor);
      if (tokens > Math.max(0, c.tokens)) throw this.shortOf(vendor, c.tokens);
      return { fromV: tokens, fromW: 0 };
    }
    if (tokens > 0 && this.ctx.config.noVendorRuns === 'refuse')
      throw new ApiError(402, 'no_vendor', "This can't be charged to a provider yet · ask the studio owner");
    const w = await this.wallet(u.id, u.studioId);
    if (tokens > Math.max(0, w.tokens)) throw this.shortOf(null, w.tokens);
    return { fromV: 0, fromW: tokens };
  }
  /** The owner's per-member daily cap on a vendor (spend today on it + its holds). */
  private async checkVendorCap(u: Who, vendor: Vendor, costUsd: number) {
    const [c] = await this.ctx.db.select({ cap: vendorCredits.capPerDay }).from(vendorCredits).where(and(eq(vendorCredits.userId, u.id), eq(vendorCredits.vendor, vendor)));
    if (c?.cap == null) return;
    const today = (await this.vendorSpend(u.studioId, vendor, dayStart(), u.id)) + (await this.heldUsd(u.studioId, u.id, vendor));
    if (today + costUsd > c.cap + EPS) throw new ApiError(402, 'over_vendor_day_limit',
      `Over your $${c.cap.toFixed(2)} daily ${VENDOR_NAMES[vendor]} limit · $${Math.max(0, c.cap - today).toFixed(2)} left today`);
  }
  private async openHold(refId: string, userId: string) {
    return (await this.ctx.db.select().from(moneyHolds).where(and(eq(moneyHolds.refId, refId), eq(moneyHolds.userId, userId))))[0] ?? null;
  }

  async caps(u: { id: string; studioId: string }) {
    const c = this.ctx.config, s = await this.settings(u.studioId);
    const [row] = await this.ctx.db.select({ capPerJob: users.capPerJob, capPerDay: users.capPerDay }).from(users).where(eq(users.id, u.id));
    return {
      perJob: row?.capPerJob ?? s.capPerJob ?? c.CAP_PER_JOB_USD,
      perUserDay: row?.capPerDay ?? s.capPerUserDay ?? c.CAP_PER_USER_DAY_USD,
      perDay: s.capPerDay ?? c.CAP_PER_DAY_USD,
    };
  }

  /** Refuses work that would go over a cap. Today's spend counts running holds too. */
  async checkCaps(u: Who, costUsd: number, opts: { perJob: boolean }) {
    const caps = await this.caps(u), since = dayStart();
    if (opts.perJob && costUsd > caps.perJob + EPS) throw new ApiError(402, 'over_job_limit', `Over your $${caps.perJob.toFixed(2)} per-job limit`);
    const mine = (await this.spend(u.studioId, since, u.id)) + (await this.heldUsd(u.studioId, u.id));
    if (mine + costUsd > caps.perUserDay + EPS) throw new ApiError(402, 'over_user_day_limit', `Over your $${caps.perUserDay.toFixed(2)} daily limit · $${Math.max(0, caps.perUserDay - mine).toFixed(2)} left today`);
    const studio = (await this.spend(u.studioId, since)) + (await this.heldUsd(u.studioId));
    if (studio + costUsd > caps.perDay + EPS) throw new ApiError(402, 'over_day_limit', `Over the studio's $${caps.perDay.toFixed(2)} daily limit`);
  }

  private async ensureCovered(u: Who, tokens: number) {
    if (u.role === 'owner') {
      const a = await this.ownerAvailable(u.studioId);
      if (this.toUsd(tokens) > a.usd + EPS) throw new ApiError(402, 'insufficient_balance', 'Not enough in the studio balance · add a top-up in Credits');
      return;
    }
    const w = await this.wallet(u.id, u.studioId);
    if (tokens > w.tokens) throw new ApiError(402, 'insufficient_tokens', `Not enough tokens · ask the studio owner for more (you have ${w.tokens})`);
  }

  /** Holds the estimate for a job. Throws insufficient_* or a cap error before anything starts. */
  hold(u: Who, jobId: string, costUsd: number, opts: { perJob: boolean; note?: string; vendor?: Vendor | null }) {
    return this.lock.run(u.studioId, async () => {
      const tokens = this.toTokens(costUsd), vendor = opts.vendor ?? null;
      await this.checkCaps(u, costUsd, opts);
      await this.wallet(u.id, u.studioId);
      let fromV = 0, fromW = tokens;
      if (u.role === 'owner') {
        await this.ensureCovered(u, tokens);
        await this.moveWallet(u.id, { held: tokens });
      } else {
        if (vendor) await this.checkVendorCap(u, vendor, costUsd);
        ({ fromV, fromW } = await this.splitFor(u, tokens, vendor));
        if (fromV) await this.moveCredit(u.id, vendor!, { tokens: -fromV, held: fromV });
        await this.moveWallet(u.id, { tokens: -fromW, held: fromW });
      }
      await this.ctx.db.insert(moneyHolds).values({ refId: jobId, userId: u.id, studioId: u.studioId, vendor, vendorTokens: fromV, walletTokens: fromW, createdAt: Date.now() })
        .onConflictDoUpdate({ target: [moneyHolds.refId, moneyHolds.userId], set: {
          vendorTokens: sql`${moneyHolds.vendorTokens} + ${fromV}`, walletTokens: sql`${moneyHolds.walletTokens} + ${fromW}`, vendor } });
      await this.row({ studioId: u.studioId, userId: u.id, actorId: u.id, jobId, kind: 'hold', tokens: -tokens, vendor, note: opts.note ?? `hold $${costUsd.toFixed(4)}` });
      return tokens;
    }).finally(() => this.notify(u.studioId, [u.id]));
  }

  /** Failure or cancel: the whole hold goes back. */
  release(studioId: string, userId: string, jobId: string, tokens: number, note = 'job failed') {
    if (!tokens) return Promise.resolve();
    return this.lock.run(studioId, async () => {
      const role = await this.roleOf(userId);
      // Back where it came from: its vendor's credit first (as recorded at hold time), the rest to the wallet. A hold
      // from before per-vendor credit has no record: all of it goes back to the wallet, as it was taken.
      const h = await this.openHold(jobId, userId);
      const vt = h?.vendor ? Math.min(h.vendorTokens, tokens) : 0, wt = tokens - vt;
      if (vt) await this.moveCredit(userId, h!.vendor as Vendor, { tokens: vt, held: -vt });
      await this.moveWallet(userId, { tokens: role === 'owner' ? 0 : wt, held: -wt });
      await this.closeHold(jobId, userId, h, vt, wt);
      await this.row({ studioId, userId, actorId: userId, jobId, kind: 'release', tokens, vendor: h?.vendor ?? null, note });
    }).finally(() => this.notify(studioId, [userId]));
  }

  /**
   * Done: the hold becomes spend at the actual cost. A member pays at most the hold plus what's in the wallet;
   * anything beyond is recorded as studio overhead (the owner's real money).
   */
  settle(studioId: string, userId: string, jobId: string, holdTokens: number, actualUsd: number, note = 'job done',
    o: { vendor?: Vendor | null; estimated?: boolean } = {}) {
    return this.lock.run(studioId, async () => {
      const role = await this.roleOf(userId);
      const h = await this.openHold(jobId, userId);
      const vendor = (h?.vendor ?? o.vendor ?? null) as Vendor | null; // the hold's own vendor wins (its tokens came from there)
      // The hold's parts: from the vendor's credit (as recorded) and from the wallet.
      const vt = h?.vendor ? Math.min(h.vendorTokens, holdTokens) : 0, wt = holdTokens - vt;
      let want = this.toTokens(actualUsd), overheadUsd = 0;
      if (role === 'owner') {
        await this.moveWallet(userId, { held: -holdTokens });
      } else {
        // Spent from the hold (vendor part first), then any overrun from that vendor's credit; beyond it is studio
        // overhead (the owner's real money). Never from unassigned on a vendor run (strict); a run that bills no vendor
        // takes an overrun from unassigned, as before.
        const useV = Math.min(want, vt), useW = Math.min(want - useV, wt);
        let over = want - useV - useW, extraV = 0, extraW = 0;
        if (over > 0 && vendor) { const c = await this.credit(userId, studioId, vendor); extraV = Math.min(over, Math.max(0, c.tokens)); over -= extraV; }
        if (over > 0 && !vendor && this.ctx.config.noVendorRuns !== 'refuse') { const w = await this.wallet(userId, studioId); extraW = Math.min(over, Math.max(0, w.tokens)); over -= extraW; }
        if (over > 0) { overheadUsd = Math.max(0, actualUsd - this.toUsd(want - over)); want -= over; }
        if (vt || extraV) await this.moveCredit(userId, (h?.vendor ?? vendor) as Vendor, { tokens: vt - useV - extraV, held: -vt });
        await this.moveWallet(userId, { tokens: wt - useW - extraW, held: -wt });
      }
      await this.closeHold(jobId, userId, h, vt, wt);
      await this.row({ studioId, userId, actorId: userId, jobId, kind: 'settle', tokens: holdTokens - want, amountUsd: actualUsd - overheadUsd, vendor, estimated: o.estimated ?? null, note });
      if (overheadUsd > EPS) await this.row({ studioId, userId: null, actorId: userId, jobId, kind: 'overhead', amountUsd: overheadUsd, vendor, estimated: o.estimated ?? null, note: 'over the member wallet' });
    }).finally(() => this.notify(studioId, [userId]));
  }
  /** The hold's record shrinks by what went back (gone when nothing is left). */
  private async closeHold(refId: string, userId: string, h: typeof moneyHolds.$inferSelect | null, vt: number, wt: number) {
    if (!h) return;
    if (h.vendorTokens - vt <= 0 && h.walletTokens - wt <= 0) await this.ctx.db.delete(moneyHolds).where(and(eq(moneyHolds.refId, refId), eq(moneyHolds.userId, userId)));
    else await this.ctx.db.update(moneyHolds).set({ vendorTokens: Math.max(0, h.vendorTokens - vt), walletTokens: Math.max(0, h.walletTokens - wt) })
      .where(and(eq(moneyHolds.refId, refId), eq(moneyHolds.userId, userId)));
  }

  /** Fixed-price work: checked against caps and wallet, then spent at once. */
  charge(u: Who, costUsd: number, note: string, refId?: string, o: { vendor?: Vendor | null; estimated?: boolean } = {}) {
    if (costUsd <= 0) return Promise.resolve();
    return this.lock.run(u.studioId, async () => {
      const tokens = this.toTokens(costUsd), vendor = o.vendor ?? null;
      await this.checkCaps(u, costUsd, { perJob: false });
      await this.wallet(u.id, u.studioId);
      if (u.role === 'owner') await this.ensureCovered(u, tokens);
      else {
        if (vendor) await this.checkVendorCap(u, vendor, costUsd);
        const { fromV, fromW } = await this.splitFor(u, tokens, vendor);
        if (fromV) await this.moveCredit(u.id, vendor!, { tokens: -fromV });
        await this.moveWallet(u.id, { tokens: -fromW });
      }
      await this.row({ studioId: u.studioId, userId: u.id, actorId: u.id, jobId: refId ?? null, kind: 'charge', tokens: -tokens, amountUsd: costUsd, vendor, estimated: o.estimated ?? null, note });
    }).finally(() => this.notify(u.studioId, [u.id]));
  }

  /** Undo a fixed-price charge (the image engine failed). */
  refundCharge(u: Who, costUsd: number, note: string, refId?: string, o: { vendor?: Vendor | null } = {}) {
    if (costUsd <= 0) return Promise.resolve();
    return this.lock.run(u.studioId, async () => {
      const tokens = this.toTokens(costUsd), vendor = o.vendor ?? null;
      // Back to the vendor's credit when the charge was on one (the member keeps it for that vendor), else the wallet.
      if (u.role !== 'owner') {
        if (vendor) { await this.credit(u.id, u.studioId, vendor); await this.moveCredit(u.id, vendor, { tokens }); }
        else await this.moveWallet(u.id, { tokens });
      }
      await this.row({ studioId: u.studioId, userId: u.id, actorId: u.id, jobId: refId ?? null, kind: 'charge', tokens, amountUsd: -costUsd, vendor, note: `refund: ${note}` });
    }).finally(() => this.notify(u.studioId, [u.id]));
  }

  /**
   * Spend the owner's own work made directly on a vendor (the owner's in-app Claude turns): recorded so the studio balance
   * and per-vendor spend stay true. No hold and no cap: the owner's work is never refused for it after the fact.
   */
  async ownerSpend(u: Who, usd: number, note: string, refId: string | null, o: { vendor: Vendor; estimated: boolean }) {
    if (usd <= EPS) return;
    await this.lock.run(u.studioId, () => this.row({ studioId: u.studioId, userId: u.id, actorId: u.id, jobId: refId, kind: 'charge', amountUsd: usd, vendor: o.vendor, estimated: o.estimated, note }));
    await this.notify(u.studioId, [u.id]);
  }

  /** Pod idle and start-up time that no job paid for. */
  async overhead(studioId: string, usd: number, note: string) {
    if (usd <= EPS) return;
    await this.row({ studioId, userId: null, actorId: null, jobId: null, kind: 'overhead', amountUsd: usd, note });
  }

  /**
   * GPU warm-up and idle time on a user's own pod ("GPU warm-up" line), or a warm GPU's wall time (kind "warm", the
   * "Warm GPU" line). A member pays from their tokens, as far as they go (the rest is studio overhead); an owner's is
   * their own spend.
   */
  gpuOverhead(studioId: string, userId: string, usd: number, jobId: string | null, note: string, kind: 'warmup' | 'warm' = 'warmup', wantTokens?: number) {
    return this.lock.run(studioId, async () => {
      const role = await this.roleOf(userId);
      let paid = usd, rest = 0, tokens = 0;
      if (role !== 'owner') {
        // `wantTokens`: the caller rounds a running total (per-minute warm GPU lines), so small lines don't each round up.
        // GPU time is RunPod's: from the member's RunPod credit (never unassigned); the rest is studio overhead.
        const want = wantTokens ?? this.toTokens(usd);
        const c = await this.credit(userId, studioId, 'runpod');
        tokens = Math.min(want, Math.max(0, c.tokens));
        if (tokens < want) { paid = Math.min(usd, this.toUsd(tokens)); rest = usd - paid; }
        if (tokens) await this.moveCredit(userId, 'runpod', { tokens: -tokens });
      }
      await this.row({ studioId, userId, actorId: userId, jobId, kind, tokens: -tokens, amountUsd: paid, vendor: 'runpod', note });
      if (rest > EPS) await this.row({ studioId, userId: null, actorId: userId, jobId, kind: 'overhead', amountUsd: rest, vendor: 'runpod', note: `${note}: over the member wallet` });
      }).finally(() => this.notify(studioId, [userId]));
  }

  /** What this user can still spend in USD (member: wallet; owner: what the studio balance leaves). Null = unknown. */
  async spendableUsd(u: Who): Promise<number | null> {
    if (u.role === 'owner') return (await this.ownerAvailable(u.studioId)).usd;
    return this.toUsd((await this.vendorTokens(u.id)).tokens); // unassigned isn't spendable until the owner assigns it
  }

  async clearFailNext(studioId: string) {
    await this.ctx.db.update(studioSettings).set({ failNext: false }).where(eq(studioSettings.studioId, studioId));
  }


  // ------------------------------------------------------------------ owner: send and take back tokens
  /**
   * The owner sends credit to a member: onto one vendor (`vendor`), or unassigned (none, as before). Never more than the
   * studio balance leaves (recorded top-ups); on a vendor also never more than that vendor's live balance minus what is
   * already with members there, when the vendor's balance can be read.
   */
  transfer(owner: Who, toUserId: string, tokens: number, note?: string, vendor?: Vendor | null) {
    return this.lock.run(owner.studioId, async () => {
      const member = await this.memberOf(owner.studioId, toUserId);
      const a = await this.ownerAvailable(owner.studioId);
      const availTokens = Math.max(0, Math.floor(Math.round(a.usd / this.rate * 1e6) / 1e6 + EPS));
      if (tokens > availTokens) throw new ApiError(402, 'over_allocation', availTokens > 0
        ? `You can send at most ${availTokens} tokens ($${this.toUsd(availTokens).toFixed(2)}): the rest of the studio balance is already with members or on hold`
        : 'Nothing free to send · add a top-up first');
      await this.wallet(member.id, owner.studioId);
      if (vendor) {
        await this.checkVendorRoom(owner.studioId, vendor, tokens);
        await this.credit(member.id, owner.studioId, vendor);
        await this.moveCredit(member.id, vendor, { tokens });
      } else await this.moveWallet(member.id, { tokens });
      await this.row({ studioId: owner.studioId, userId: member.id, actorId: owner.id, jobId: null, kind: 'transfer', tokens, vendor: vendor ?? null, note: note ?? null });
    }).finally(() => this.notify(owner.studioId, [toUserId, owner.id]));
  }

  /** The owner takes unused credit back: from one vendor (`vendor`), or from the unassigned wallet. */
  reclaim(owner: Who, fromUserId: string, tokens: number, note?: string, vendor?: Vendor | null) {
    return this.lock.run(owner.studioId, async () => {
      const member = await this.memberOf(owner.studioId, fromUserId);
      if (vendor) {
        const c = await this.credit(member.id, owner.studioId, vendor);
        if (tokens > c.tokens) throw new ApiError(400, 'bad_request', `They have ${c.tokens} unused tokens on ${VENDOR_NAMES[vendor]}${c.held ? ` (${c.held} more are on hold for running jobs)` : ''}`);
        await this.moveCredit(member.id, vendor, { tokens: -tokens });
      } else {
        const w = await this.wallet(member.id, owner.studioId);
        if (tokens > w.tokens) throw new ApiError(400, 'bad_request', `They have ${w.tokens} unused tokens${w.held ? ` (${w.held} more are on hold for running jobs)` : ''}`);
        await this.moveWallet(member.id, { tokens: -tokens });
      }
      await this.row({ studioId: owner.studioId, userId: member.id, actorId: owner.id, jobId: null, kind: 'reclaim', tokens: -tokens, vendor: vendor ?? null, note: note ?? null });
    }).finally(() => this.notify(owner.studioId, [fromUserId, owner.id]));
  }

  /** Moves a member's credit between their unassigned wallet and a vendor (`tokens` > 0: onto the vendor; < 0: back). */
  assign(owner: Who, userId: string, vendor: Vendor, tokens: number, note?: string) {
    return this.lock.run(owner.studioId, async () => {
      const member = await this.memberOf(owner.studioId, userId);
      const w = await this.wallet(member.id, owner.studioId), c = await this.credit(member.id, owner.studioId, vendor);
      if (tokens > 0) {
        if (tokens > w.tokens) throw new ApiError(400, 'bad_request', `They have ${w.tokens} unassigned tokens`);
        await this.checkVendorRoom(owner.studioId, vendor, tokens);
      } else if (-tokens > c.tokens) throw new ApiError(400, 'bad_request', `They have ${c.tokens} unused tokens on ${VENDOR_NAMES[vendor]}`);
      await this.moveWallet(member.id, { tokens: -tokens });
      await this.moveCredit(member.id, vendor, { tokens });
      await this.row({ studioId: owner.studioId, userId: member.id, actorId: owner.id, jobId: null, kind: 'assign', tokens, vendor, note: note ?? (tokens > 0 ? 'from unassigned' : 'back to unassigned') });
      await this.row({ studioId: owner.studioId, userId: member.id, actorId: owner.id, jobId: null, kind: 'assign', tokens: -tokens, vendor: null, note: tokens > 0 ? `to ${VENDOR_NAMES[vendor]}` : `from ${VENDOR_NAMES[vendor]}` });
    }).finally(() => this.notify(owner.studioId, [userId, owner.id]));
  }

  /** The owner's per-member daily cap on a vendor (USD; null = none). */
  async setVendorCap(owner: Who, userId: string, vendor: Vendor, capPerDay: number | null) {
    const member = await this.memberOf(owner.studioId, userId);
    await this.credit(member.id, owner.studioId, vendor);
    await this.ctx.db.update(vendorCredits).set({ capPerDay, updatedAt: Date.now() }).where(and(eq(vendorCredits.userId, member.id), eq(vendorCredits.vendor, vendor)));
    await this.notify(owner.studioId, [userId]);
  }

  /** Members' credit on a vendor (spendable + held), in tokens. */
  async allocated(studioId: string, vendor: Vendor) {
    const [r] = await this.ctx.db.select({ s: sql<number>`coalesce(sum(${vendorCredits.tokens} + ${vendorCredits.held}), 0)` }).from(vendorCredits)
      .where(and(eq(vendorCredits.studioId, studioId), eq(vendorCredits.vendor, vendor)));
    return Number(r?.s ?? 0);
  }
  /** On a vendor whose live balance can be read, members' credit there can't exceed it. */
  private async checkVendorRoom(studioId: string, vendor: Vendor, tokens: number) {
    const live = await this.ctx.vendorBalances?.liveUsd(studioId, vendor).catch(() => null);
    if (live == null) return; // unreadable: the studio balance (recorded top-ups) is the limit, checked by the caller
    const room = Math.max(0, Math.floor(Math.round((live - this.toUsd(await this.allocated(studioId, vendor))) / this.rate * 1e6) / 1e6 + EPS));
    if (tokens > room) throw new ApiError(402, 'over_vendor_balance', room > 0
      ? `${VENDOR_NAMES[vendor]} has room for ${room} more tokens ($${this.toUsd(room).toFixed(2)}): its balance is $${live.toFixed(2)} and the rest is already with members`
      : `Nothing left to give on ${VENDOR_NAMES[vendor]} · its balance ($${live.toFixed(2)}) is already with members · top up ${VENDOR_NAMES[vendor]} first`);
  }

  private async memberOf(studioId: string, userId: string) {
    const [m] = await this.ctx.db.select().from(users).where(and(eq(users.id, userId), eq(users.studioId, studioId)));
    if (!m) throw new ApiError(404, 'not_found', 'Member not found');
    if (m.role === 'owner') throw new ApiError(400, 'bad_request', "The owner's wallet is the studio balance; send credit to members only");
    return m;
  }
  private async roleOf(userId: string) {
    const [u] = await this.ctx.db.select({ role: users.role }).from(users).where(eq(users.id, userId));
    return u?.role ?? 'member';
  }
  private async row(r: { studioId: string; userId: string | null; actorId: string | null; jobId: string | null; kind: string; tokens?: number; amountUsd?: number; note?: string | null;
    vendor?: Vendor | string | null; estimated?: boolean | null }) {
    await this.ctx.db.insert(ledger).values({ ...r, vendor: r.vendor ?? null, estimated: r.estimated ?? null, tokens: r.tokens ?? 0, amountUsd: r.amountUsd ?? 0, createdAt: Date.now() });
  }
  /** Σ a member's credit on every vendor (spendable and held). */
  async vendorTokens(userId: string) {
    const [r] = await this.ctx.db.select({ t: sql<number>`coalesce(sum(${vendorCredits.tokens}), 0)`, h: sql<number>`coalesce(sum(${vendorCredits.held}), 0)` }).from(vendorCredits).where(eq(vendorCredits.userId, userId));
    return { tokens: Number(r?.t ?? 0), held: Number(r?.h ?? 0) };
  }

  // ------------------------------------------------------------------ per-vendor views (GET /v1/balances)
  /**
   * A member: per vendor, what the owner loaded for them, what they spent, what is on hold and what is left; plus their
   * unassigned credit; `total` (the sidebar) = everything left. Never another member's numbers, never the owner's
   * vendor balances.
   */
  async memberBalances(u: Who) {
    const rows = await this.ctx.db.select().from(vendorCredits).where(eq(vendorCredits.userId, u.id));
    const loaded = await this.ctx.db.select({ vendor: ledger.vendor, t: sql<number>`coalesce(sum(${ledger.tokens}), 0)` }).from(ledger)
      .where(and(eq(ledger.userId, u.id), inArray(ledger.kind, ['transfer', 'reclaim', 'assign']))).groupBy(ledger.vendor);
    const spent = await this.ctx.db.select({ vendor: ledger.vendor, s: sql<number>`coalesce(sum(${ledger.amountUsd}), 0)` }).from(ledger)
      .where(and(eq(ledger.userId, u.id), inArray(ledger.kind, SPEND_KINDS))).groupBy(ledger.vendor);
    const vendors = new Set<string>([...rows.map(r => r.vendor), ...loaded.filter(l => l.vendor).map(l => l.vendor!), ...spent.filter(x => x.vendor).map(x => x.vendor!)]);
    const day = dayStart();
    const list = await Promise.all([...vendors].sort().map(async v => {
      const c = rows.find(r => r.vendor === v);
      const out = {
        vendor: v, name: VENDOR_NAMES[v as Vendor] ?? v,
        loadedUsd: this.toUsd(Number(loaded.find(l => l.vendor === v)?.t ?? 0)),
        spentUsd: r8(Number(spent.find(x => x.vendor === v)?.s ?? 0)),
        heldUsd: this.toUsd(c?.held ?? 0), leftUsd: this.toUsd(Math.max(0, c?.tokens ?? 0)), leftTokens: Math.max(0, c?.tokens ?? 0),
        capPerDayUsd: c?.capPerDay ?? null,
        todayUsd: r8(await this.vendorSpend(u.studioId, v as Vendor, day, u.id)),
      };
      return out;
    }));
    // A vendor with nothing loaded, spent, held or left (a refusal made the row) isn't shown.
    const shown = list.filter(x => x.loadedUsd || x.spentUsd || x.heldUsd || x.leftUsd || x.capPerDayUsd != null);
    const w = await this.wallet(u.id, u.studioId);
    // Unassigned: credit the owner sent without a vendor (and every member's credit from before per-vendor money). Not
    // spendable on a run until the owner assigns it to a vendor, so it isn't in the total.
    const unassigned = { leftUsd: this.toUsd(Math.max(0, w.tokens)), leftTokens: Math.max(0, w.tokens), heldUsd: this.toUsd(w.held),
      spentUsd: r8(Number(spent.find(x => !x.vendor)?.s ?? 0)), spendable: false as const,
      note: w.tokens > 0 ? 'Not spendable until the studio owner assigns it to a vendor' : undefined };
    const total = r8(list.reduce((a, x) => a + x.leftUsd, 0));
    return { role: 'member' as const, total: { usd: total, label: `$${total.toFixed(2)} left` }, vendors: shown, unassigned, tokenUsd: this.rate };
  }

  /**
   * The owner: each connected vendor's LIVE balance (from the vendor's own API, cached 60 s; "unavailable" with the reason
   * where the vendor has no balance API), what members hold there, and what is still unallocated. The sidebar total is the
   * sum of the balances that could be read; `total.missing` names the vendors that couldn't (shown as "+ n not readable").
   */
  async ownerBalances(u: Who, fresh = false) {
    const live = await this.ctx.vendorBalances.list(u.studioId, fresh);
    const allocs = await this.ctx.db.select({ vendor: vendorCredits.vendor, t: sql<number>`coalesce(sum(${vendorCredits.tokens} + ${vendorCredits.held}), 0)` })
      .from(vendorCredits).where(eq(vendorCredits.studioId, u.studioId)).groupBy(vendorCredits.vendor);
    const month = monthStart();
    const spentMonth = await this.ctx.db.select({ vendor: ledger.vendor, s: sql<number>`coalesce(sum(${ledger.amountUsd}), 0)`, est: sql<number>`coalesce(sum(case when ${ledger.estimated} then ${ledger.amountUsd} else 0 end), 0)` })
      .from(ledger).where(and(eq(ledger.studioId, u.studioId), gte(ledger.createdAt, month), inArray(ledger.kind, SPEND_KINDS))).groupBy(ledger.vendor);
    const names = new Set<string>([...live.map(l => l.vendor), ...allocs.map(a => a.vendor)]);
    const vendors = [...names].sort().map(v => {
      const l = live.find(x => x.vendor === v);
      const allocatedUsd = this.toUsd(Number(allocs.find(a => a.vendor === v)?.t ?? 0));
      const balanceUsd = l?.balanceUsd ?? null;
      const sm = spentMonth.find(x => x.vendor === v);
      return {
        vendor: v, name: VENDOR_NAMES[v as Vendor] ?? v, balanceUsd, source: l?.source ?? 'unavailable', reason: l?.reason ?? (l ? undefined : 'No account connected any more'),
        checkedAt: l?.checkedAt ?? null, allocatedUsd, unallocatedUsd: balanceUsd == null ? null : r8(balanceUsd - allocatedUsd),
        spentMonthUsd: r8(Number(sm?.s ?? 0)), estimatedMonthUsd: r8(Number(sm?.est ?? 0)),
      };
    });
    const readable = vendors.filter(v => v.balanceUsd != null);
    const total = r8(readable.reduce((a, v) => a + (v.balanceUsd ?? 0), 0));
    const missing = vendors.filter(v => v.balanceUsd == null).map(v => v.name);
    const unassignedAll = await this.ctx.db.select({ s: sql<number>`coalesce(sum(${wallets.tokens} + ${wallets.held}), 0)` }).from(wallets).innerJoin(users, eq(users.id, wallets.userId))
      .where(and(eq(wallets.studioId, u.studioId), eq(users.role, 'member')));
    return {
      role: 'owner' as const,
      total: { usd: total, complete: missing.length === 0, missing, label: missing.length ? `$${total.toFixed(2)} + ${missing.length} not readable` : `$${total.toFixed(2)}` },
      vendors, membersUnassignedUsd: this.toUsd(Number(unassignedAll[0]?.s ?? 0)),
      membersUnassignedNote: 'Members can\'t spend unassigned credit until you assign it to a vendor (Members → assign)',
      studio: await this.studioTotals(u.studioId), tokenUsd: this.rate,
    };
  }

  /** Spending and credit moves, newest first: one member's (a member: their own), optionally on one vendor. */
  async vendorHistory(studioId: string, userId: string, o: { vendor?: Vendor | 'unassigned' | null; limit?: number } = {}) {
    const conds = [eq(ledger.studioId, studioId), eq(ledger.userId, userId), inArray(ledger.kind, [...SPEND_KINDS, 'transfer', 'reclaim', 'assign'])];
    if (o.vendor === 'unassigned') conds.push(sql`${ledger.vendor} is null`);
    else if (o.vendor) conds.push(eq(ledger.vendor, o.vendor));
    const rows = await this.ctx.db.select().from(ledger).where(and(...conds)).orderBy(desc(ledger.id)).limit(Math.min(500, Math.max(1, o.limit ?? 100)));
    return rows.map(r => compact({
      id: r.id, at: r.createdAt, kind: r.kind, vendor: r.vendor ?? 'unassigned', name: r.vendor ? VENDOR_NAMES[r.vendor as Vendor] ?? r.vendor : 'Unassigned',
      usd: SPEND_KINDS.includes(r.kind) ? r8(r.amountUsd) : this.toUsd(r.tokens), cost: SPEND_KINDS.includes(r.kind) ? (r.estimated ? 'estimated' : r.estimated === false ? 'actual' : undefined) : undefined,
      jobId: r.jobId ?? undefined, note: r.note ?? undefined,
    }));
  }

  // ------------------------------------------------------------------ views
  /** GET /v1/wallet */
  async walletView(u: Who) {
    const w = await this.wallet(u.id, u.studioId);
    const now = Date.now();
    const owner = u.role === 'owner';
    const today = owner ? await this.spend(u.studioId, dayStart(now), u.id) : await this.spend(u.studioId, dayStart(now), u.id);
    const month = await this.spend(u.studioId, monthStart(now), u.id);
    const vt = owner ? { tokens: 0, held: 0 } : await this.vendorTokens(u.id);
    const base = { userId: u.id, role: u.role, tokenUsd: this.rate, heldTokens: w.held + vt.held, heldUsd: this.toUsd(w.held + vt.held), todayUsd: today, monthUsd: month };
    // A member's tokens: what they can spend (their credit on every vendor). Unassigned credit isn't spendable until the
    // owner assigns it to a vendor: shown apart (`unassignedTokens`); GET /v1/balances splits it per vendor.
    if (!owner) return { ...base, tokens: vt.tokens, usd: this.toUsd(vt.tokens), unassignedTokens: w.tokens, balanceSource: 'wallet' as const };
    const a = await this.ownerAvailable(u.studioId);
    const tokens = Math.max(0, Math.floor(Math.round(a.usd / this.rate * 1e6) / 1e6 + EPS));
    return { ...base, tokens, usd: a.usd, availableToSend: a.usd, studioBalance: a.studioUsd, balanceSource: 'studio' as const, membersUnspentUsd: a.membersUnspentUsd };
  }

  /**
   * GET /v1/balance (the app's Credits card). Members: `balance` is their wallet in USD. The owner: `balance` is what they
   * can spend or send (studio balance − members' unspent credit − holds; may be negative), with `studioBalance`.
   */
  async balanceView(u: Who) {
    const w = await this.walletView(u);
    const caps = await this.caps(u);
    const now = Date.now();
    const today = u.role === 'owner' ? await this.spend(u.studioId, dayStart(now)) : w.todayUsd;
    const month = u.role === 'owner' ? await this.spend(u.studioId, monthStart(now)) : w.monthUsd;
    const balance = u.role === 'owner' ? r8(w.usd) : Math.max(0, r8(w.usd));
    return {
      balance, month, today, perJobLimit: caps.perJob, perDayLimit: u.role === 'owner' ? caps.perDay : caps.perUserDay,
      perUserDayLimit: caps.perUserDay, videos: videosLeft(Math.max(0, balance)), tokens: w.tokens, tokenUsd: this.rate, role: u.role,
      heldUsd: w.heldUsd, balanceSource: w.balanceSource,
      ...(u.role === 'owner' ? { availableToSend: (w as any).availableToSend, studioBalance: (w as any).studioBalance,
        needsFirstTopUp: (await this.studioTotals(u.studioId)).topUpCount === 0 } : {}),
    };
  }

  /** One row of GET /v1/members (owner only). */
  async memberView(studioId: string, id: string) {
    const [u] = await this.ctx.db.select().from(users).where(and(eq(users.id, id), eq(users.studioId, studioId)));
    if (!u) throw new ApiError(404, 'not_found', 'Member not found');
    const w = await this.wallet(u.id, studioId);
    const caps = await this.caps(u);
    const vc = u.role === 'member' ? await this.ctx.db.select().from(vendorCredits).where(eq(vendorCredits.userId, u.id)) : [];
    const vTokens = vc.reduce((a, c) => a + c.tokens, 0), vHeld = vc.reduce((a, c) => a + c.held, 0);
    return compact({
      id: u.id, email: u.email, role: u.role, tokens: w.tokens + vTokens, usd: this.toUsd(w.tokens + vTokens), heldTokens: w.held + vHeld,
      // Per-vendor credit (2026-12-08): unassigned + each vendor's left / held / daily cap.
      unassignedTokens: u.role === 'member' ? w.tokens : undefined,
      spendableTokens: u.role === 'member' ? vTokens : undefined, // only vendor credit is spendable; unassigned waits to be assigned
      vendors: u.role === 'member' ? vc.map(c => ({ vendor: c.vendor, name: VENDOR_NAMES[c.vendor as Vendor] ?? c.vendor, tokens: c.tokens, usd: this.toUsd(c.tokens), heldTokens: c.held, capPerDayUsd: c.capPerDay ?? null })) : undefined,
      todayUsd: await this.spend(studioId, dayStart(), u.id), monthUsd: await this.spend(studioId, monthStart(), u.id),
      lastActiveAt: u.lastActiveAt, disabled: !!u.disabledAt, capPerJob: caps.perJob, capPerDay: caps.perUserDay, createdAt: u.createdAt,
      // Member privacy (owner 2026-11-28): the models handed to this member (shared use), [{id, name}]; owners see everything.
      assignedModels: u.role === 'member' ? (await assignmentsByUser(this.ctx, studioId)).get(u.id) ?? [] : undefined,
    });
  }

  /** Sends `balance` and `wallet` events to the affected users and to every owner (whose pool moved too). */
  async notify(studioId: string, userIds: string[]) {
    try {
      const connected = this.ctx.hub.connectedUsers(studioId);
      if (!connected.size) return;
      const owners = await this.ctx.db.select({ id: users.id }).from(users).where(and(eq(users.studioId, studioId), eq(users.role, 'owner')));
      const targets = new Set([...userIds, ...owners.map(o => o.id)].filter(id => connected.has(id)));
      for (const id of targets) {
        const [row] = await this.ctx.db.select({ id: users.id, studioId: users.studioId, role: users.role }).from(users).where(eq(users.id, id));
        if (!row) continue;
        const who = row as Who;
        this.ctx.hub.emitTo(id, { type: 'balance', balance: await this.balanceView(who) });
        if (userIds.includes(id)) this.ctx.hub.emitTo(id, { type: 'wallet', wallet: await this.walletView(who) });
      }
      // The owners' Members list (credit, holds, spend today) for each member whose wallet moved.
      if (owners.some(o => connected.has(o.id))) {
        for (const id of new Set(userIds)) {
          if (owners.some(o => o.id === id)) continue;
          const m = await this.memberView(studioId, id).catch(() => null);
          if (m) this.ctx.hub.emitOwners(studioId, { type: 'member', member: m });
        }
        await this.notifyStudio(studioId);
      }
    } catch (e) {
      this.ctx.log.warn({ err: (e as Error).message }, 'money notify failed');
    }
  }
}

const r8 = (v: number) => Math.round(v * 1e8) / 1e8;

export type { Who };
export const whoOf = (u: AuthUser): Who => ({ id: u.id, studioId: u.studioId, role: u.role });
