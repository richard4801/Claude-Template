// Bring your own provider · Higgsfield's LIVE model list (owner 2026-11-28: "new model releases should already be
// available on the app since we have the API connection"). Higgsfield has no keyed model-list API; two public pages
// tell us what it runs today:
//   1. dash.higgsfield.ai/api/v2/pricing/models/ (paginated JSON, no key): every model's endpoints ("modes") with
//      slug, output_type, operation_types, availability_state ("available" | "contact_sales" | …), resolutions,
//      durations and the list price per second / image.
//   2. open.higgsfield.ai/models/<slug>/playground (public HTML): its "Input JSON Schema" block, the request schema.
// The static assets/higgsfield/catalog.json (docs, 2026-11-11 + MAGI-2) is the fallback: its schemas win when both
// have one, and its models stay listed when the live list can't be read. Cached for hours; a failure keeps the last
// good list (or the static one) and is retried after a few minutes. No key is ever sent to these pages.
import type { Kind } from './classify.js';
import type { HfEntry } from './adapters.js';

export type HfAvailability = 'available' | 'contact_sales' | string;
/** A live entry: the catalog entry (schema may be missing) plus what the pricing page says. */
export type HfLiveEntry = HfEntry & { availability?: HfAvailability; listPrice?: { usd: number; unit: 'second' | 'image' } | null; releasedOn?: string | null;
  /** The schema came from: the static catalog, the playground page, or nowhere yet. */
  schemaFrom: 'catalog' | 'playground' | 'none' };
export type HfLiveOpts = { pricingUrl: string; schemaPage: string; ttlMs: number; retryMs: number; fetchFn?: typeof fetch; maxPages?: number };

/** Plain words for an availability state, for the owner (null when it is simply available). */
export function availabilityNote(a: HfAvailability | undefined): string | null {
  if (!a || a === 'available') return null;
  if (a === 'contact_sales') return 'Needs Higgsfield sales access';
  return `Higgsfield says: ${a.replace(/_/g, ' ')}`;
}

type PricingMode = { slug?: unknown; display_title?: unknown; title?: unknown; output_type?: unknown; availability_state?: unknown; released_on?: unknown;
  pricing?: { primary?: { amount?: unknown; currency?: unknown; unit?: unknown } } };
type PricingModel = PricingMode & { modes?: PricingMode[]; released_on?: unknown };

/** The pricing page's models as one row per endpoint. */
export function parsePricing(pages: { results?: PricingModel[] }[]): Omit<HfLiveEntry, 'schema' | 'schemaFrom' | 'docs'>[] {
  const out: Omit<HfLiveEntry, 'schema' | 'schemaFrom' | 'docs'>[] = [];
  const seen = new Set<string>();
  for (const p of pages) for (const m of p.results ?? []) for (const md of m.modes?.length ? m.modes : [m]) {
    const ref = typeof md.slug === 'string' ? md.slug : '';
    const kind = md.output_type === 'image' || md.output_type === 'video' ? md.output_type as Kind : null;
    if (!ref || !kind || seen.has(ref) || !/^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*){0,6}$/i.test(ref)) continue;
    seen.add(ref);
    const pr = md.pricing?.primary, usd = Number(pr?.amount);
    const unit = pr?.unit === 'second' || pr?.unit === 'image' ? pr.unit : null;
    out.push({ ref, kind, name: String(md.display_title ?? md.title ?? ref).slice(0, 120), availability: typeof md.availability_state === 'string' ? md.availability_state : undefined,
      listPrice: unit && Number.isFinite(usd) && usd >= 0 && (!pr?.currency || String(pr.currency).toUpperCase() === 'USD') ? { usd, unit } : null,
      releasedOn: typeof (md.released_on ?? m.released_on) === 'string' ? String(md.released_on ?? m.released_on) : null });
  }
  return out;
}

/** The "Input JSON Schema" block of a playground page (a ```json fence in its markdown, JSON-escaped in the HTML). */
export function schemaFromPlayground(html: string): HfEntry['schema'] | null {
  const i = html.indexOf('### Input JSON Schema');
  if (i < 0) return null;
  const s = html.slice(i, i + 200_000);
  for (const fence of ['```json\\n', '```json\n']) {
    const a = s.indexOf(fence);
    if (a < 0) continue;
    const start = a + fence.length, end = s.indexOf(fence.endsWith('\\n') ? '\\n```' : '\n```', start);
    if (end < 0) continue;
    let raw = s.slice(start, end);
    if (fence.endsWith('\\n')) { try { raw = JSON.parse(`"${raw.replace(/\\x3C/gi, '<')}"`) as string; } catch { continue; } }
    try {
      const j = JSON.parse(raw) as HfEntry['schema'];
      if (j && typeof j === 'object' && j.properties && typeof j.properties === 'object') return j;
    } catch { /* not this one */ }
  }
  return null;
}

/** The live list, cached. `entries(static)` never throws: the static list is the floor. */
export class HfLiveCatalog {
  private list: { at: number; ok: boolean; value: HfLiveEntry[] } | null = null;
  private pending: Promise<HfLiveEntry[]> | null = null;
  private schemas = new Map<string, { at: number; schema: HfEntry['schema'] | null }>();
  constructor(private o: HfLiveOpts) {}
  private get f() { return this.o.fetchFn ?? fetch; }

  async entries(staticList: HfEntry[]): Promise<HfLiveEntry[]> {
    const l = this.list;
    if (l && Date.now() - l.at < (l.ok ? this.o.ttlMs : this.o.retryMs)) return l.value;
    if (!this.pending) this.pending = this.load(staticList).finally(() => { this.pending = null; });
    return this.pending;
  }

  private async load(staticList: HfEntry[]): Promise<HfLiveEntry[]> {
    const byRef = new Map(staticList.map(e => [e.ref, e]));
    const fallback = this.list?.ok ? this.list.value : staticList.map(e => ({ ...e, schemaFrom: 'catalog' as const }));
    let rows: ReturnType<typeof parsePricing>;
    try { rows = parsePricing(await this.pages()); }
    catch { this.list = { at: Date.now(), ok: !!this.list?.ok, value: fallback }; return fallback; }
    if (!rows.length) { this.list = { at: Date.now(), ok: !!this.list?.ok, value: fallback }; return fallback; }
    const live: HfLiveEntry[] = rows.map(r => {
      const st = byRef.get(r.ref);
      return { ...r, kind: st?.kind ?? r.kind, docs: st?.docs ?? this.page(r.ref), schema: st?.schema ?? { type: 'object', properties: {} }, schemaFrom: st ? 'catalog' : 'none' };
    });
    // Documented models the live list doesn't name (yet) stay listed.
    const named = new Set(live.map(e => e.ref));
    for (const e of staticList) if (!named.has(e.ref)) live.push({ ...e, schemaFrom: 'catalog' });
    this.list = { at: Date.now(), ok: true, value: live };
    return live;
  }

  private async pages() {
    const out: { results?: PricingModel[] }[] = [];
    let url: string | null = this.o.pricingUrl;
    for (let i = 0; url && i < (this.o.maxPages ?? 10); i++) {
      const r = await this.f(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
      if (!r.ok) throw new Error(`pricing ${r.status}`);
      const j = (await r.json()) as { results?: PricingModel[]; next?: unknown };
      out.push(j);
      url = typeof j.next === 'string' && /^https:\/\//.test(j.next) ? j.next : null;
    }
    return out;
  }

  private page(ref: string) { return this.o.schemaPage.replace('{ref}', ref); }

  /** A live entry with its schema filled from the playground page when the static catalog has none (cached). */
  async withSchema(e: HfLiveEntry): Promise<HfLiveEntry> {
    if (e.schemaFrom !== 'none') return e;
    const hit = this.schemas.get(e.ref);
    if (hit && Date.now() - hit.at < (hit.schema ? this.o.ttlMs : this.o.retryMs)) return hit.schema ? { ...e, schema: hit.schema, schemaFrom: 'playground' } : e;
    const html = await this.f(this.page(e.ref), { headers: { accept: 'text/html' }, signal: AbortSignal.timeout(15_000) })
      .then(r => (r.ok ? r.text() : '')).catch(() => '');
    const schema = html ? schemaFromPlayground(html) : null;
    this.schemas.set(e.ref, { at: Date.now(), schema });
    if (this.schemas.size > 500) this.schemas.delete(this.schemas.keys().next().value!);
    return schema ? { ...e, schema, schemaFrom: 'playground' } : e;
  }
}
