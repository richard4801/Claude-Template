// What a finished run actually cost, as the vendor reports it (coordinator 2026-12-08: settle at the vendor's own number
// and mark it actual; without one, settle at MUSE's estimate and mark it estimated). Checked in the vendors' docs:
//   WaveSpeed  POST {WAVESPEED_API_URL}/billings/search {prediction_uuids}   → data.items[].price (deduct rows)
//              (byo/presets.ts `billing`, read by GenericAdapter.cost)
//   fal        GET {FAL_PLATFORM_URL}/models/billing-events?request_id=<id>  → billing_events[].cost_total (USD, after
//              discounts) · https://fal.ai/docs/platform-apis/v1/models/billing-events (the key needs billing:usage:read)
//   Muapi      the result's `cost.amount_usd`, else its `X-MuAPI-Cost-USD` header · https://muapi.ai/docs/credits
// A reader never throws and never logs the key: no answer (refused key, not billed yet, another currency) is null.

type Fetch = typeof fetch;
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;
const usd = (v: unknown) => { const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v; return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null; };

/**
 * fal's billed cost for one request: the sum of its billing events' cost_total. fal may record the event a moment after
 * the result is ready, so a reachable answer without it is asked again (`tries`, `waitMs` apart).
 */
export async function falRequestCost(f: Fetch, platformUrl: string, key: string | null | undefined, requestId: string,
  o: { tries?: number; waitMs?: number } = {}): Promise<number | null> {
  if (!key || !requestId) return null;
  const url = `${platformUrl.replace(/\/+$/, '')}/models/billing-events?request_id=${encodeURIComponent(requestId)}&limit=50`;
  const tries = Math.max(1, o.tries ?? 3);
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise(r => setTimeout(r, o.waitMs ?? 1500));
    const r = await f(url, { headers: { authorization: `Key ${key}`, accept: 'application/json' }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (!r?.ok) return null; // refused (no billing:usage:read), not there, unreachable: the estimate stands
    const j = (await r.json().catch(() => null)) as { billing_events?: unknown } | null;
    const ev = Array.isArray(j?.billing_events) ? (j!.billing_events as any[]).filter(e => e?.request_id === requestId) : [];
    const costs = ev.map(e => usd(e?.cost_total));
    if (costs.length && costs.every(c => c != null)) return round6(costs.reduce((a, c) => a + c!, 0));
    if (costs.length) return null; // an event without a usable cost: don't guess
  }
  return null;
}

/** Muapi's charge for a finished prediction: `cost.amount_usd` in the body, else the X-MuAPI-Cost-USD header. A refunded
 *  charge cost nothing. */
export function muapiCost(body: unknown, headers?: Headers | null): number | null {
  const c = (body as { cost?: { amount_usd?: unknown; refunded?: unknown } } | null)?.cost;
  if (c && typeof c === 'object') {
    if (c.refunded === true) return 0;
    const v = usd(c.amount_usd);
    if (v != null) return round6(v);
  }
  const h = usd(headers?.get('x-muapi-cost-usd') ?? undefined);
  return h != null ? round6(h) : null;
}
