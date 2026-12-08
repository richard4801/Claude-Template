// Live vendor balances (owner 2026-12-08): each connected vendor account's real balance, read from the vendor's own API
// where one is documented, cached 60 s, for the owner only. Endpoints were checked in each vendor's docs (2026-12-08):
//   WaveSpeed  GET {WAVESPEED_API_URL}/balance                      Bearer key    → data.balance (USD)
//              https://wavespeed.ai/docs/docs-common-api/balance
//   fal        GET {FAL_PLATFORM_URL}/account/billing?expand=credits  Key <key>  → credits.current_balance (+ credits.currency)
//              https://fal.ai/docs/platform-apis/v1/account/billing (the key needs billing:usage:read)
//   Muapi      GET {MUAPI_API_URL}/account/balance                  x-api-key     → balance (USD)
//              https://muapi.ai/docs/credits
//   RunPod     the account's credit through the existing RunPod client (money.runpodBalance)
// No documented balance API (shown as "unavailable" with the reason, never guessed): Replicate (its HTTP API has no
// billing endpoint), Higgsfield (estimate and usage only), Anthropic (Console only; the Admin API reports past cost, not
// credit), AssemblyAI and Gemini (no reader written). Keys are used only in the auth header and never logged or returned.
import type { Ctx } from '../ctx.js';
import { VENDOR_NAMES, type Vendor } from './vendors.js';

export type VendorBalance = { vendor: Vendor; name: string; balanceUsd: number | null; source: 'vendor' | 'simulated' | 'unavailable'; reason?: string; checkedAt: number;
  /** Accounts of this vendor the studio has connected (the balance is their sum). */ accounts: number };

const NO_API: Partial<Record<Vendor, string>> = {
  replicate: 'Replicate has no balance API · see replicate.com/account/billing',
  higgsfield: 'Higgsfield has no balance API · see your Higgsfield dashboard',
  anthropic: 'Balance not available from Anthropic · see the Claude Console billing page',
  assemblyai: 'No balance reader for AssemblyAI',
  gemini: 'No balance reader for Google Gemini',
};
const TTL_MS = 60_000;

export class VendorBalances {
  private cache = new Map<string, { at: number; value: VendorBalance }>();
  constructor(private ctx: Ctx, private fetchFn: typeof fetch = fetch) {}

  /** The vendors this studio has an account on: keys on the server, connected providers, and the GPU when it's on. */
  async accounts(studioId: string): Promise<Map<Vendor, string[]>> {
    const c = this.ctx.config, out = new Map<Vendor, string[]>();
    const add = (v: Vendor, key: string | null | undefined) => { if (key) out.set(v, [...(out.get(v) ?? []), key]); };
    add('replicate', c.REPLICATE_API_TOKEN); add('fal', c.FAL_KEY); add('higgsfield', c.HF_CREDENTIALS);
    add('anthropic', c.ANTHROPIC_API_KEY); add('assemblyai', c.ASSEMBLYAI_API_KEY); add('gemini', c.GEMINI_API_KEY);
    for (const a of await this.ctx.suite.byo.accountKeys(studioId).catch(() => [])) {
      const v = a.kind as Vendor;
      if (out.get(v)?.includes(a.key)) continue; // the server's own account, connected again
      add(v, a.key);
    }
    if (this.ctx.gpu?.mode && this.ctx.gpu.mode !== 'off') out.set('runpod', ['runpod']);
    return out;
  }

  /** Every connected vendor's balance (60 s cache per vendor). */
  async list(studioId: string, fresh = false): Promise<VendorBalance[]> {
    const acc = await this.accounts(studioId);
    return Promise.all([...acc.entries()].map(([v, keys]) => this.one(studioId, v, keys, fresh)));
  }

  private async one(studioId: string, vendor: Vendor, keys: string[], fresh: boolean): Promise<VendorBalance> {
    const ck = `${studioId}:${vendor}`, hit = this.cache.get(ck);
    if (!fresh && hit && Date.now() - hit.at < TTL_MS) return hit.value;
    const base = { vendor, name: VENDOR_NAMES[vendor], checkedAt: Date.now(), accounts: keys.length };
    let value: VendorBalance;
    if (vendor === 'runpod') {
      const r = await this.ctx.money.runpodBalance(studioId);
      value = { ...base, balanceUsd: r.balance, source: r.source === 'runpod' ? 'vendor' : r.source, ...(r.reason ? { reason: r.reason } : {}) };
    } else if (NO_API[vendor]) value = { ...base, balanceUsd: null, source: 'unavailable', reason: NO_API[vendor] };
    else {
      let sum = 0, read = 0, why = '';
      for (const k of keys) {
        try { sum += await this.read(vendor, k); read++; } catch (e) { why = (e as Error).message; }
      }
      value = read === keys.length
        ? { ...base, balanceUsd: round2(sum), source: 'vendor' }
        : read ? { ...base, balanceUsd: round2(sum), source: 'vendor', reason: `${keys.length - read} of ${keys.length} accounts couldn't be read · ${why}` }
          : { ...base, balanceUsd: null, source: 'unavailable', reason: why || `${VENDOR_NAMES[vendor]} didn't answer` };
      if (!read) this.ctx.log.warn({ vendor, reason: why }, 'vendor balance unavailable');
    }
    this.cache.set(ck, { at: value.source === 'unavailable' && !NO_API[vendor] ? Date.now() - TTL_MS + 10_000 : Date.now(), value }); // a failed read is retried in 10 s
    return value;
  }

  /** One account's balance in USD from the vendor's documented endpoint. Throws a plain reason (no key in it). */
  private async read(vendor: Vendor, key: string): Promise<number> {
    const c = this.ctx.config, trim = (u: string) => u.replace(/\/+$/, '');
    const get = async (url: string, headers: Record<string, string>) => {
      const r = await this.fetchFn(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(15_000) })
        .catch(e => { throw new Error(`${VENDOR_NAMES[vendor]} didn't answer (${(e as Error).name})`); });
      if (r.status === 401 || r.status === 403) throw new Error(`${VENDOR_NAMES[vendor]} refused the key for billing (HTTP ${r.status}${vendor === 'fal' ? ': the key needs billing:usage:read' : ''})`);
      if (!r.ok) throw new Error(`${VENDOR_NAMES[vendor]} answered HTTP ${r.status}`);
      return r.json().catch(() => { throw new Error(`${VENDOR_NAMES[vendor]} sent something that isn't JSON`); }) as Promise<any>;
    };
    const num = (v: unknown) => { const n = typeof v === 'string' ? Number(v) : v; if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`${VENDOR_NAMES[vendor]}'s answer has no balance`); return n; };
    if (vendor === 'wavespeed') return num((await get(`${trim(c.WAVESPEED_API_URL)}/balance`, { authorization: `Bearer ${key}` }))?.data?.balance);
    if (vendor === 'muapi') return num((await get(`${trim(c.MUAPI_API_URL)}/account/balance`, { 'x-api-key': key }))?.balance);
    if (vendor === 'fal') {
      const b = await get(`${trim(c.FAL_PLATFORM_URL)}/account/billing?expand=credits`, { authorization: `Key ${key}` });
      const cur = String(b?.credits?.currency ?? 'USD').toUpperCase();
      if (cur !== 'USD') throw new Error(`fal reports the balance in ${cur}, not USD`);
      return num(b?.credits?.current_balance);
    }
    throw new Error(`No balance reader for ${VENDOR_NAMES[vendor]}`);
  }

  /** One vendor's live balance, or null when it can't be read (callers then fall back to the recorded top-ups). */
  async liveUsd(studioId: string, vendor: Vendor): Promise<number | null> {
    const acc = await this.accounts(studioId);
    if (!acc.has(vendor)) return null;
    const b = await this.one(studioId, vendor, acc.get(vendor)!, false);
    return b.source === 'vendor' ? b.balanceUsd : null; // a dev stand-in (simulated) isn't a real balance: no limit from it
  }
  clear() { this.cache.clear(); }
}
const round2 = (v: number) => Math.round(v * 100) / 100;
