// Higgsfield image models (owner 2026-11-28): Soul 2, Higgsfield's realistic photo model, as an image engine for Photo,
// Outfits, Character photos and Background plates. Schemas: docs.higgsfield.ai/docs/models/soul-2/generate (text to
// image) and the open.higgsfield.ai playground of higgsfield-ai/soul/v2/image-to-image (read 2026-11-28; both in
// assets/higgsfield/catalog.json). Soul 2 takes ONE picture at most (image-to-image `image_url`), so several references
// go as one reference sheet (images/service.ts). Billed per image: 720p $0.0032, 1080p $0.0057 (failed and nsfw
// requests are not charged by Higgsfield). The key is the server's HF_CREDENTIALS, never logged.
import { sleep } from '../lib/util.js';
import { CREDIT_RE, errorText, SAFETY_RE } from '../replicate/client.js';
import { hfDetail } from '../suite/providers.js';
import { ImageEngineError, RATIOS, type EngineImage, type EngineSelection, type ImageEngine, type ImageRequest, type ImageResult } from './engines.js';

export type HfImageModel = {
  /** MUSE's id for it (an owner/name, so the pickers and `imageModel` take it like any image model). */
  id: string; name: string;
  /** Text to image (no picture) and image to image (one picture: the reference sheet, or the photo being edited). */
  t2i: string; i2i: string;
  /** USD per image at each resolution. */
  prices: Record<'720p' | '1080p', number>;
  aspects: string[];
};
export const HF_IMAGE_MODELS: HfImageModel[] = [
  { id: 'higgsfield/soul-2', name: 'Soul 2', t2i: 'higgsfield-ai/soul/v2/standard', i2i: 'higgsfield-ai/soul/v2/image-to-image',
    prices: { '720p': 0.0032, '1080p': 0.0057 }, aspects: ['9:16', '16:9', '4:3', '3:4', '1:1', '2:3', '3:2'] },
];
export const hfImageModel = (id: string | null | undefined) => HF_IMAGE_MODELS.find(m => m.id === id);
export const isHfImageModel = (id: string | null | undefined) => !!hfImageModel(id);

/** The resolution tier for an output of `outMp` megapixels: 1080p above about one megapixel (Photo's 2 MP), else 720p. */
export const hfImageResolution = (outMp: number): '720p' | '1080p' => (outMp > 1.05 ? '1080p' : '720p');
/** One image's price. Edits run at 1080p (the photo being edited keeps its detail). */
export const hfImagePrice = (m: HfImageModel, o: { outMp: number; edit?: boolean }) => m.prices[o.edit ? '1080p' : hfImageResolution(o.outMp)];
/** The nearest aspect ratio the model takes. */
export function hfImageAspect(m: HfImageModel, w: number, h: number) {
  const ok = RATIOS.filter(r => m.aspects.includes(r[0]));
  return ok.reduce((a, b) => (Math.abs(Math.log(b[1] / (w / h))) < Math.abs(Math.log(a[1] / (w / h))) ? b : a))[0];
}

/**
 * The request for one image: image to image with the photo being edited, else with the first reference (the sheet when
 * there are several), else text to image. `enhance_prompt` off (MUSE writes the prompt; image-to-image defaults it on).
 * Seeds are 1–1,000,000 here.
 */
export function soulRequest(m: HfImageModel, req: Pick<ImageRequest, 'prompt' | 'width' | 'height' | 'editOf' | 'referenceImages'>, seed?: number) {
  const picture = req.editOf ?? req.referenceImages[0];
  const outMp = (req.width * req.height) / 1e6;
  const body: Record<string, unknown> = { prompt: req.prompt.slice(0, 8000), resolution: req.editOf ? '1080p' : hfImageResolution(outMp),
    aspect_ratio: hfImageAspect(m, req.width, req.height), enhance_prompt: false, batch_size: 1 };
  if (seed != null) body.seed = 1 + (Math.abs(Math.round(seed)) % 1_000_000);
  if (picture) body.image_url = picture;
  return { ref: picture ? m.i2i : m.t2i, body, usd: m.prices[body.resolution as '720p' | '1080p'] };
}

/** Higgsfield's queue for images: submit → status_url (queued | in_progress | completed | failed | nsfw) → images[0].url. */
export class HiggsfieldImageEngine implements ImageEngine {
  readonly provider = 'higgsfield' as const;
  constructor(private cfg: () => { credentials?: string; base: string; timeoutMs: number }, private fetchFn: typeof fetch = fetch, private pollMs = 1500) {}
  private headers() { return { authorization: `Key ${this.cfg().credentials}`, 'content-type': 'application/json', accept: 'application/json' }; }
  async generate(req: ImageRequest, sel: EngineSelection): Promise<ImageResult> {
    const m = hfImageModel(sel.model);
    if (!m) throw new ImageEngineError(`Higgsfield has no image model ${sel.model}`, 'engine_unavailable');
    const c = this.cfg();
    if (!c.credentials) throw new ImageEngineError("Higgsfield isn't set up on the server", 'engine_unavailable');
    const base = c.base.replace(/\/$/, '');
    const images: EngineImage[] = [];
    let costUsd = 0;
    const fail = (e: ImageEngineError) => { e.partial = images.slice(); return e; };
    for (let i = 0; i < req.count; i++) {
      const { ref, body, usd } = soulRequest(m, req, req.seed != null ? req.seed + i : undefined);
      const res = await this.fetchFn(`${base}/${ref}`, { method: 'POST', headers: this.headers(), body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) })
        .catch(e => { throw fail(new ImageEngineError(`Higgsfield unreachable (${(e as Error).name})`, 'engine_unavailable')); });
      const text = await res.text().catch(() => '');
      if (res.status === 401) throw fail(new ImageEngineError("Higgsfield refused the server's key", 'engine_unavailable'));
      if (res.status === 402 || CREDIT_RE.test(text) || /not enough credits/i.test(text)) throw fail(new ImageEngineError('Higgsfield is out of credit', 'provider_out_of_credit'));
      if (res.status === 403 || res.status === 404) throw fail(new ImageEngineError(`Higgsfield won't run ${m.name} for our account (${res.status}: ${hfDetail(text)})`, 'engine_unavailable'));
      if (res.status === 429) throw fail(new ImageEngineError('Higgsfield is busy', 'provider_rate_limited'));
      if (!res.ok) throw fail(new ImageEngineError(`Higgsfield rejected the request (${res.status}: ${hfDetail(text)})`, SAFETY_RE.test(text) ? 'provider_refused' : undefined));
      let j: { request_id?: string; status_url?: string; cancel_url?: string };
      try { j = JSON.parse(text); } catch { throw fail(new ImageEngineError('Higgsfield answered without a request id')); }
      const statusUrl = j.status_url ?? `${base}/requests/${j.request_id}/status`;
      const t0 = Date.now();
      for (;;) {
        // A status check that didn't get through is asked again (the image may be on its way).
        const s = await this.fetchFn(statusUrl, { headers: this.headers(), signal: AbortSignal.timeout(30_000) }).catch(() => null);
        const st = (s?.ok ? await s.json().catch(() => ({})) : {}) as { status?: string; error?: unknown; images?: { url?: string }[] };
        if (st.status === 'completed') {
          const url = st.images?.find(x => typeof x.url === 'string')?.url;
          // Higgsfield bills a completed request: an empty one is recorded as spent.
          if (!url) throw fail(Object.assign(new ImageEngineError('Higgsfield finished without an image'), { wastedUsd: usd }));
          images.push({ url, usd }); costUsd += usd;
          break;
        }
        if (st.status === 'nsfw') throw fail(new ImageEngineError('Higgsfield’s content check refused this photo', 'provider_refused'));
        if (st.status === 'failed') { const t = errorText(st.error ?? 'failed'); throw fail(new ImageEngineError(`Higgsfield could not make the image: ${t.slice(0, 200)}`, SAFETY_RE.test(t) ? 'provider_refused' : undefined)); }
        if (st.status === 'canceled') throw fail(new ImageEngineError('Higgsfield cancelled the image'));
        if (Date.now() - t0 > c.timeoutMs) {
          // Ask it to stop; it may already have been made (and billed), so the cost is recorded.
          if (j.cancel_url) await this.fetchFn(j.cancel_url, { method: 'POST', headers: this.headers() }).catch(() => null);
          throw fail(Object.assign(new ImageEngineError('Higgsfield took too long'), { wastedUsd: usd }));
        }
        await sleep(this.pollMs);
      }
    }
    return { images, seed: req.seed, costUsd };
  }
}
