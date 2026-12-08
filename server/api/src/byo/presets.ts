// Bring your own provider · provider presets (owner 2026-11-28: "Adding a new provider should be easy, with few clicks").
// Each provider kind MUSE supports is described here once: how the owner gets a key, how the key is sent, where its
// model list comes from, how runs are submitted and polled, how its errors read and where prices come from. Kinds whose
// API is the common async shape (submit → poll a result URL → output URLs) run on the generic engine
// (byo/generic.ts) from their preset alone; the others keep a hand-written adapter (byo/adapters.ts) and use their
// preset for what the owner sees. GET /v1/providers/kinds lists these, so a new preset reaches the apps by itself.
//
// Adding the next aggregator with the common shape: write its preset (below), add its kind to ProviderKind and its base
// URL to config.ts, and test it against a fake (test/byo-wavespeed.test.ts is the pattern). No adapter class.
//
// What a preset can't do, on purpose: point a studio's key at a URL the owner types in. Every preset's host is fixed in
// the server's config, so a key only ever goes to its own provider.
import type { Kind } from './classify.js';
import type { RefStyle } from '../suite/registry.js';

export type ProviderKind = 'replicate' | 'fal' | 'muapi' | 'higgsfield' | 'wavespeed';

/** A request schema as the generic engine fills it in when a model list can't be read (or doesn't list the model). */
export type CuratedModel = { id: string; name: string; type: string; description: string; perSecUsd?: number; perRunUsd?: number;
  /** What it makes when its schema has no resolution field (MAGI-2: always 1080p). */
  resolution?: string; schema: Record<string, any> };

/** The common async REST shape, as data. Paths are relative to the kind's base URL; `{ref}` / `{id}` are filled in. */
export type GenericSpec = {
  /** Answers come wrapped (WaveSpeed: {code, message, data}): the dotted path to the payload, and the success code. */
  envelope?: { dataAt: string; codeAt: string; ok: number };
  /** The free key check: a read-only call; these statuses mean the key is refused. */
  validate: { method: 'GET' | 'POST'; path: string; body?: Record<string, unknown>; invalidStatus: number[] };
  /** The model list (keyed). Each item: its id, name, type (→ kind via typeMap) and request schema (dotted paths). */
  list?: { path: string; itemsAt: string; idAt: string; nameAt: string; typeAt: string; descriptionAt?: string; typeMap: Record<string, Kind>;
    /** The request schema: the first entry of `schemasAt` whose `whereAt` equals `whereIs`, then `schemaAt` in it. */
    schemasAt?: string; whereAt?: string; whereIs?: string; schemaAt: string };
  /** Fields the provider types as plain strings / string lists that are media URLs (so classify.ts reads them as such). */
  mediaFields: RegExp;
  /** The free price quote for one input (USD), if the provider has one: body template and where the price is. */
  quote?: { path: string; bodyIdField: string; bodyInputField: string; usdAt: string[]; currencyAt?: string };
  submit: { path: string; idAt: string; idPattern: RegExp };
  /** Always this URL on the kind's own host (never one from an answer: the key goes nowhere else). */
  result: { path: string; statusAt: string; outputsAt: string; errorAt: string; codeAt?: string;
    done: string[]; failed: string[]; canceled: string[] };
  /**
   * The model's public page with its pricing table (markdown; path on the kind's docs host, `{ref}` filled in). Read for
   * models whose output follows their source video (no duration field), which a placeholder quote can't price by length.
   */
  listPrices?: { page: string };
  /** What a finished run actually cost (a keyed lookup by prediction id); sums `priceAt` over items of `chargeTypes`. */
  billing?: { path: string; idsField: string; itemsAt: string; priceAt: string; typeAt: string; chargeTypes: string[] };
  /** Has a cancel call (WaveSpeed: none; a started run finishes and is billed). */
  cancel?: { method: 'POST' | 'DELETE'; path: string };
  errors: { creditCodes: number[]; safetyCodes: number[]; serverCodes: number[]; creditRe: RegExp; keyRe: RegExp;
    /** A 403 whose words say the key's role can't run models (said as such, not "bad key"). */
    roleRe?: RegExp };
  /** How its models want references named in the prompt (WaveSpeed's examples: @image_1). */
  refStyle: RefStyle;
  /** Endpoints known to MUSE: the fallback when the list can't be read, and known prices when no quote comes back. */
  curated: CuratedModel[];
};

export type ProviderPreset = {
  kind: ProviderKind;
  label: string;
  keyHint: string;
  keyUrl: string;
  /** How the key is sent (only ever to the kind's configured host). */
  auth: { header: 'authorization' | 'x-api-key'; scheme: 'Bearer' | 'Key' | 'Token' | null };
  /** Where browse gets models from (shown to the owner in Settings). */
  catalog: 'live' | 'live+docs';
  /** Where a model's price comes from: the provider's own quote, its list price, or the owner. */
  price: 'quote' | 'quote+list' | 'list';
  /** 'generic': runs on byo/generic.ts from `generic`; 'adapter': a hand-written adapter in byo/adapters.ts. */
  engine: 'generic' | 'adapter';
  generic?: GenericSpec;
};

const WS_DURATIONS = Array.from({ length: 27 }, (_, i) => i + 4);
const MAGI_ASPECTS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];

/**
 * WaveSpeed (wavespeed.ai/docs, read 2026-11-28): Bearer key on api.wavespeed.ai/api/v3. GET /balance (key check),
 * GET /models (keyed list with request schemas), POST /model/price (free quote), POST /{model-id} (run), GET
 * /predictions/{id}/result (status created | processing | completed | failed | cancelled | timeout | deleted). Error codes:
 * 1200 content moderation, 1407 insufficient credits, 5000/5003/5004 server. MAGI-2: the three endpoints' schemas from
 * wavespeed.ai/models/sand-ai/magi-2/<mode>/llms.txt; $0.08/s (5 s $0.40, 30 s $2.40).
 */
export const WAVESPEED: ProviderPreset = {
  kind: 'wavespeed', label: 'WaveSpeed', keyHint: 'An API key from wavespeed.ai → Access Keys (made by an Owner, Admin or Developer)',
  keyUrl: 'https://wavespeed.ai/accesskey', auth: { header: 'authorization', scheme: 'Bearer' }, catalog: 'live', price: 'quote+list', engine: 'generic',
  generic: {
    envelope: { dataAt: 'data', codeAt: 'code', ok: 200 },
    validate: { method: 'GET', path: '/balance', invalidStatus: [401, 403] },
    list: { path: '/models', itemsAt: 'data', idAt: 'model_id', nameAt: 'name', typeAt: 'type', descriptionAt: 'description',
      typeMap: { 'text-to-video': 'video', 'image-to-video': 'video', 'video-to-video': 'video', 'reference-to-video': 'video', 'text-to-image': 'image', 'image-to-image': 'image' },
      schemasAt: 'api_schema.api_schemas', whereAt: 'type', whereIs: 'model_run', schemaAt: 'request_schema' },
    mediaFields: /^(images?|last_image|first_image|start_image|end_image|videos?|audios?|reference_(images?|videos?)|.*_(image|video|audio)s?(_urls?)?)$/,
    quote: { path: '/model/price', bodyIdField: 'model_id', bodyInputField: 'input', usdAt: ['data.discounted_price', 'data.price'], currencyAt: 'data.currency' },
    submit: { path: '/{ref}', idAt: 'data.id', idPattern: /^[A-Za-z0-9_-]{1,100}$/ },
    result: { path: '/predictions/{id}/result', statusAt: 'data.status', outputsAt: 'data.outputs', errorAt: 'data.error', codeAt: 'data.code',
      done: ['completed'], failed: ['failed', 'timeout'], canceled: ['cancelled', 'canceled', 'deleted'] },
    errors: { creditCodes: [1407], safetyCodes: [1200], serverCodes: [5000, 5003], creditRe: /insufficient[ _](credits?|balance|funds)|not enough (credits?|balance)|top[ -]?up|recharge/i,
      keyRe: /api[ _-]?key|unauthori[sz]ed|invalid (access )?key/i, roleRe: /role|member|permission/i },
    refStyle: 'at',
    // Per-model pricing tables (wavespeed.ai/models/<id>/llms.txt "## Pricing"); billings/search needs a key made by an
    // Owner, Admin or Billing member (a Developer key gets 403: the run is then settled at its estimate).
    listPrices: { page: '/models/{ref}/llms.txt' },
    billing: { path: '/billings/search', idsField: 'prediction_uuids', itemsAt: 'data.items', priceAt: 'price', typeAt: 'billing_type', chargeTypes: ['deduct'] },
    curated: [
      { id: 'sand-ai/magi-2/text-to-video', name: 'MAGI-2 · Text to Video', type: 'text-to-video', perSecUsd: 0.08, resolution: '1080p', description: 'Sand AI MAGI-2: 1080p video with sound from text.',
        schema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string', maxLength: 15000 },
          aspect_ratio: { type: 'string', enum: MAGI_ASPECTS, default: '16:9' }, duration: { type: 'integer', enum: WS_DURATIONS, default: 5 }, generate_audio: { type: 'boolean', default: true } } } },
      { id: 'sand-ai/magi-2/image-to-video', name: 'MAGI-2 · Image to Video', type: 'image-to-video', perSecUsd: 0.08, resolution: '1080p', description: 'Sand AI MAGI-2: a first (and last) frame to 1080p video with sound.',
        schema: { type: 'object', required: ['image', 'prompt'], properties: { image: { type: 'string' }, prompt: { type: 'string', maxLength: 15000 }, last_image: { type: 'string' },
          aspect_ratio: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:3', '3:4'] }, duration: { type: 'integer', enum: WS_DURATIONS, default: 5 }, generate_audio: { type: 'boolean', default: true } } } },
      { id: 'sand-ai/magi-2/reference-to-video', name: 'MAGI-2 · Reference to Video', type: 'reference-to-video', perSecUsd: 0.08, resolution: '1080p',
        description: 'Sand AI MAGI-2: 1080p video with sound from reference images (≤ 10), videos (≤ 5, 30 s together) and audio (≤ 5). Name them @image_1, @video_1 in the prompt.',
        schema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string', maxLength: 15000 },
          images: { type: 'array', items: { type: 'string' }, maxItems: 10 }, videos: { type: 'array', items: { type: 'string' }, maxItems: 5 }, audios: { type: 'array', items: { type: 'string' }, maxItems: 5 },
          aspect_ratio: { type: 'string', enum: MAGI_ASPECTS, default: '16:9' }, duration: { type: 'integer', enum: WS_DURATIONS, default: 5 }, generate_audio: { type: 'boolean', default: true } } } },
    ],
  },
};

/** Every kind, in the order the Add-provider list shows them. The hand-written adapters read their label and key text here. */
export const PRESETS: Record<ProviderKind, ProviderPreset> = {
  replicate: { kind: 'replicate', label: 'Replicate', keyHint: 'An API token from replicate.com → Account → API tokens (starts with r8_)', keyUrl: 'https://replicate.com/account/api-tokens',
    auth: { header: 'authorization', scheme: 'Bearer' }, catalog: 'live', price: 'list', engine: 'adapter' },
  fal: { kind: 'fal', label: 'fal.ai', keyHint: 'An API key from fal.ai → Dashboard → API keys', keyUrl: 'https://fal.ai/dashboard/keys',
    auth: { header: 'authorization', scheme: 'Key' }, catalog: 'live', price: 'list', engine: 'adapter' },
  muapi: { kind: 'muapi', label: 'Muapi', keyHint: 'An API key from muapi.ai → Access keys', keyUrl: 'https://muapi.ai/access-keys',
    auth: { header: 'x-api-key', scheme: null }, catalog: 'live', price: 'quote', engine: 'adapter' },
  higgsfield: { kind: 'higgsfield', label: 'Higgsfield', keyHint: 'An API key from console.higgsfield.ai, as KEY_ID:KEY_SECRET', keyUrl: 'https://console.higgsfield.ai',
    auth: { header: 'authorization', scheme: 'Key' }, catalog: 'live+docs', price: 'quote+list', engine: 'adapter' },
  wavespeed: WAVESPEED,
};
export const KINDS = Object.keys(PRESETS) as ProviderKind[];

/**
 * The output resolution of a model whose schema has no resolution field: its curated entry, else what the provider's
 * own description says when it names exactly one (e.g. "generates 1080p videos"), else null (shown as Auto).
 */
export function knownResolution(kind: string | null | undefined, ref: string, description?: string | null): string | null {
  const c = kind && kind in PRESETS ? PRESETS[kind as ProviderKind].generic?.curated.find(x => x.id === ref) : undefined;
  if (c?.resolution) return c.resolution;
  const found = new Set([...(description ?? '').matchAll(/\b(2160p|1440p|1080p|720p|480p|4k|2k)\b/gi)].map(m => m[1]!.toLowerCase()));
  return found.size === 1 ? [...found][0]!.replace(/^4k$/, '4K').replace(/^2k$/, '2K') : null;
}
