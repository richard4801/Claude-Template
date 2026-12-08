// Postgres schema (Drizzle). Every studio-owned row carries `studioId`; every action records the `userId` that did it.
// Times are epoch milliseconds (bigint as JS number), money is US dollars (double precision, rounded at the edges).
import { sql } from 'drizzle-orm';
import { bigint, boolean, doublePrecision, index, integer, jsonb, pgTable, primaryKey, serial, text, uniqueIndex } from 'drizzle-orm/pg-core';

const ms = (name: string) => bigint(name, { mode: 'number' });
const money = (name: string) => doublePrecision(name);

export type ImageRef = { asset?: string; url?: string };
export type TemplateAfterEffects = { faceMotionBlur?: number; blurAngle?: number; grade?: string; grain?: number;
  /** Editor v2 look (workstream 3): the video editor's filter stack on the still (bundled looks only). */ look?: import('../editor/look.js').Look };
export type TemplateLayers = { style?: string; scene?: string; camera?: string; light?: string; negative?: string; product?: string; afterEffects?: TemplateAfterEffects };
export const POOL_SLOTS = ['pose', 'bodyAngle', 'framing', 'expression', 'background', 'hands', 'timeOfDay'] as const;
export type PoolSlot = (typeof POOL_SLOTS)[number];
export type VariationPool = Partial<Record<PoolSlot, string[]>>;
export type VariationDraw = Partial<Record<PoolSlot | 'direction', string>>;
export type SheetSlot = { key: string; image: ImageRef | null; source: 'upload' | 'generated'; busy: boolean };
export type SheetVersion = { id: string; createdAt: number; reason: 'enhance' | 'restore' | 'retake'; slots: SheetSlot[] };
/** One image of an Enhance or Dress up run (plans/api.md "Model tools" §6). */
export type ToolItem = { slot: string; label: string; before: ImageRef | null; results: { a?: ImageRef | null; b?: ImageRef | null };
  state: 'waiting' | 'running' | 'done' | 'failed'; decision: 'pending' | 'keep' | 'reject'; pick: 'a' | 'b' | null; cost: number; error?: string };

export const studios = pgTable('studios', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: ms('created_at').notNull(),
});

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  studioId: text('studio_id').notNull().references(() => studios.id),
  email: text('email').notNull(),
  passwordHash: text('password_hash').notNull(),
  role: text('role').notNull().$type<'owner' | 'member'>(),
  attestAdultRightsOriginalAt: ms('attest_adult_rights_original_at').notNull(),
  attestLabelAiAt: ms('attest_label_ai_at').notNull(),
  inviteId: text('invite_id'),
  createdAt: ms('created_at').notNull(),
  disabledAt: ms('disabled_at'),
  lastActiveAt: ms('last_active_at'),
  /** Per-user caps set by the owner (null = the studio default). */
  capPerJob: money('cap_per_job'),
  capPerDay: money('cap_per_day'),
}, t => [uniqueIndex('users_email_idx').on(sql`lower(${t.email})`)]);

export const sessions = pgTable('sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  studioId: text('studio_id').notNull(),
  /** sha256 of the bearer token. The token itself is never stored. */
  tokenHash: text('token_hash').notNull(),
  createdAt: ms('created_at').notNull(),
  expiresAt: ms('expires_at').notNull(),
  lastUsedAt: ms('last_used_at'),
  revokedAt: ms('revoked_at'),
}, t => [uniqueIndex('sessions_token_idx').on(t.tokenHash)]);

export const invites = pgTable('invites', {
  id: text('id').primaryKey(),
  studioId: text('studio_id').notNull().references(() => studios.id),
  codeHash: text('code_hash').notNull(),
  /** Optional: only this email can use it. */
  email: text('email'),
  role: text('role').notNull().$type<'owner' | 'member'>(),
  createdBy: text('created_by'),
  createdAt: ms('created_at').notNull(),
  expiresAt: ms('expires_at').notNull(),
  usedAt: ms('used_at'),
  usedBy: text('used_by'),
}, t => [uniqueIndex('invites_code_idx').on(t.codeHash)]);

export const studioSettings = pgTable('studio_settings', {
  studioId: text('studio_id').primaryKey().references(() => studios.id),
  /** workstream 1: the owner's runtime switch for paid AI editing helpers (no redeploy), and their daily spend cap (null = EDITOR_CAP_PER_DAY_USD). */
  editorPaidOff: boolean('editor_paid_off').notNull().default(false),
  editorCapPerDay: money('editor_cap_per_day'),
  /** workstream 1: Recreate's "Strict link rules" (on: TikTok, Instagram Reels and YouTube only, and TikTok's downloads-off honoured). */
  recreateStrictLinks: boolean('recreate_strict_links').notNull().default(true),
  imageEngine: jsonb('image_engine').$type<{ provider: string; model: string; url?: string }>(),
  capPerJob: money('cap_per_job'),
  capPerDay: money('cap_per_day'),
  capPerUserDay: money('cap_per_user_day'),
  /** Stand-in for the RunPod credit when BALANCE_MODE=simulated (dev and tests). */
  simBalance: money('sim_balance').notNull().default(0),
  failNext: boolean('fail_next').notNull().default(false),
  /** Most pods at once (null = MAX_GPUS). */
  maxGpus: integer('max_gpus'),
  /** Who pays GPU warm-up and idle time on a user's pod: "user" (default) or "owner". */
  overheadPayer: text('overhead_payer').$type<'user' | 'owner'>(),
  /** Set while new jobs are paused because the RunPod balance is low. */
  lowBalanceSince: ms('low_balance_since'),
  /** Who may switch on "Keep GPU warm": "everyone" (null = default) or "owner". */
  warmGpuAllowed: text('warm_gpu_allowed').$type<'owner' | 'everyone'>(),
  /** Warm GPU auto-off after this many minutes without a render (null = WARM_IDLE_MINUTES). */
  warmIdleMinutes: integer('warm_idle_minutes'),
  /** Warm GPU session cap in minutes (null = WARM_MAX_MINUTES); "Keep warm" extends it once by the same amount. */
  warmMaxMinutes: integer('warm_max_minutes'),
  /** The studio ledger's start (epoch ms): spending from here on counts against the owner's top-ups (2026-11-04). */
  balanceSince: ms('balance_since'),
  /** The owner's model per image step (plans/api.md "Model tools" §2): {[step]: {model, extra}}; absent = the default. */
  imageModels: jsonb('image_models').$type<Record<string, { model: string; extra?: Record<string, unknown> }>>(),
  /** How many of a model's own images a photo step sends (1–7; null = 3: face, face ¾, one body image). */
  identityRefs: integer('identity_refs'),
});

/** Money the owner loaded into the studio ("Added $20"). Also written to the ledger as a `topup` row. */
export const topups = pgTable('topups', {
  id: text('id').primaryKey(),
  studioId: text('studio_id').notNull(),
  amountUsd: money('amount_usd').notNull(),
  note: text('note'),
  /** When the owner says they paid (defaults to when it was recorded). */
  paidAt: ms('paid_at').notNull(),
  createdBy: text('created_by'),
  createdAt: ms('created_at').notNull(),
}, t => [index('topups_studio_idx').on(t.studioId, t.createdAt)]);

export const models = pgTable('models', {
  id: text('id').primaryKey(),
  studioId: text('studio_id').notNull(),
  name: text('name').notNull(),
  age: integer('age').notNull(),
  niche: text('niche').notNull(),
  look: text('look').notNull().default(''),
  neverAdd: jsonb('never_add').$type<string[]>().notNull(),
  slots: jsonb('slots').$type<SheetSlot[]>().notNull(),
  outfitIds: jsonb('outfit_ids').$type<string[]>().notNull(),
  personality: text('personality'),
  notes: text('notes'),
  /** Archived (owner): hidden from every list and picker; nothing is deleted (plans/api.md "Model tools" §7). */
  archivedAt: ms('archived_at'),
  /** Earlier character sheets, newest first (≤ 10): saved before Enhance replaces images, and before a restore. */
  sheetVersions: jsonb('sheet_versions').$type<SheetVersion[]>().notNull().default([]),
  /** The one full-body sheet image her photos send (front, tq, side or back; null = front). */
  identityBodySlot: text('identity_body_slot'),
  /** AI suite (workstream 1): her default rig, filled into the composer's rows still on Auto when she's @-mentioned. */
  defaultRig: jsonb('default_rig').$type<import('../suite/drafts.js').Rig>(),
  createdBy: text('created_by'),
  createdAt: ms('created_at').notNull(),
}, t => [index('models_studio_idx').on(t.studioId)]);

export const outfits = pgTable('outfits', {
  id: text('id').primaryKey(),
  studioId: text('studio_id').notNull(),
  modelId: text('model_id').notNull(),
  name: text('name').notNull(),
  mode: text('mode').notNull(),
  description: text('description').notNull().default(''),
  angles: jsonb('angles').$type<(ImageRef | null)[]>().notNull(),
  state: text('state').notNull(),
  prompt: text('prompt').notNull().default(''),
  seed: integer('seed'),
  /** What the set really cost (exact, settled; null before it's made or for older sets). */
  cost: money('cost'),
  /** Dress up outfits: the face close-ups wearing its accessories (face, face ¾, profile). */
  faces: jsonb('faces').$type<(ImageRef | null)[]>(),
  /** An outfit made "From a photo": the reference photo(s) it was made from, so Redo sends the original (owner 2026-11-17). */
  photos: jsonb('photos').$type<ImageRef[]>(),
  /** Pictures the person put in a slot themselves (owner 2026-11-17: "upload image manually"), by slot name; absent = generated. */
  sources: jsonb('sources').$type<Partial<Record<OutfitSlot, 'upload'>>>(),
  /** Pictures an upload replaced, newest last, so one can be put back (POST /v1/outfits/:id/slot with that image). */
  replaced: jsonb('replaced').$type<OutfitReplaced[]>(),
  createdBy: text('created_by'),
  createdAt: ms('created_at').notNull(),
}, t => [index('outfits_studio_idx').on(t.studioId)]);
/**
 * Models the owner hands to members (owner 2026-11-28, "member privacy"): shared use. The owner keeps full access; each
 * member listed here also sees the model and its outfits and can shoot with it (src/auth/access.ts). Takes stay their maker's.
 */
export const modelMembers = pgTable('model_members', {
  modelId: text('model_id').notNull(),
  userId: text('user_id').notNull(),
  studioId: text('studio_id').notNull(),
  assignedBy: text('assigned_by'),
  assignedAt: ms('assigned_at').notNull(),
}, t => [primaryKey({ columns: [t.modelId, t.userId] }), index('model_members_user_idx').on(t.userId)]);

/** An outfit's 7 picture slots (4 body angles, 3 face close-ups), as redo, reorder and slot name them. */
export const OUTFIT_SLOTS = ['front', 'tq', 'side', 'back', 'face', 'faceTq', 'profile'] as const;
export type OutfitSlot = (typeof OUTFIT_SLOTS)[number];
export type OutfitReplaced = { slot: OutfitSlot; image: ImageRef; source: 'upload' | 'generated'; at: number; by: string };

/** Every object we store (uploads, generated images, bundled stills copied to storage), with size and hash. */
export const uploads = pgTable('uploads', {
  id: text('id').primaryKey(),
  studioId: text('studio_id').notNull(),
  kind: text('kind').notNull().$type<'image' | 'clip' | 'generated' | 'asset' | 'output'>(),
  storageKey: text('storage_key').notNull(),
  contentType: text('content_type').notNull(),
  bytes: bigint('bytes', { mode: 'number' }),
  /** sha256 of the stored bytes, sent to GPU workers so they can verify downloads. */
  sha256: text('sha256'),
  state: text('state').notNull().$type<'pending' | 'ready'>(),
  createdBy: text('created_by'),
  createdAt: ms('created_at').notNull(),
});

export type ClipCheck = { label: string; value: string; status: 'good' | 'bad' | 'info'; fix?: string };
export const clips = pgTable('clips', {
  id: text('id').primaryKey(),
  studioId: text('studio_id').notNull(),
  name: text('name').notNull(),
  durationSec: doublePrecision('duration_sec').notNull(),
  width: integer('width').notNull(),
  height: integer('height').notNull(),
  fps: doublePrecision('fps').notNull(),
  meta: jsonb('meta').$type<Record<string, unknown>>().notNull(),
  checks: jsonb('checks').$type<ClipCheck[]>().notNull(),
  storageKey: text('storage_key'),
  createdBy: text('created_by'),
  createdAt: ms('created_at').notNull(),
}, t => [index('clips_studio_idx').on(t.studioId)]);

/**
 * Render jobs (kind "render") and LoRA training runs (kind "lora-train"). The app-facing state is queued|running|done|failed;
 * `gpuState` tracks the worker side: pending (waiting for a worker) → claimed → done|failed.
 */
export const jobs = pgTable('jobs', {
  id: text('id').primaryKey(),
  studioId: text('studio_id').notNull(),
  userId: text('user_id'),
  kind: text('kind').notNull().$type<'render' | 'lora-train'>(),
  title: text('title').notNull(),
  modelId: text('model_id').notNull(),
  modelName: text('model_name').notNull(),
  outfitId: text('outfit_id').notNull().default(''),
  request: jsonb('request').$type<Record<string, any>>().notNull(),
  state: text('state').notNull().$type<'queued' | 'running' | 'done' | 'failed'>(),
  progress: doublePrecision('progress').notNull().default(0),
  take: integer('take').notNull().default(1),
  step: integer('step').notNull().default(0),
  totalSteps: integer('total_steps').notNull().default(0),
  phase: text('phase').notNull().default(''),
  secondsLeft: doublePrecision('seconds_left').notNull().default(0),
  totalSeconds: doublePrecision('total_seconds').notNull().default(0),
  cost: money('cost').notNull(),
  refunded: money('refunded').notNull().default(0),
  /** Tokens held from the requester's wallet while the job runs. */
  holdTokens: bigint('hold_tokens', { mode: 'number' }).notNull().default(0),
  /** GPU warm-up and idle time charged with this job (user-pays mode). */
  warmupCost: money('warmup_cost').notNull().default(0),
  /** Claimed on (or running when its user took) a warm GPU: GPU time inside the warm session is paid by the "Warm GPU" line. */
  warmSessionId: text('warm_session_id'),
  error: text('error'),
  retryable: boolean('retryable'),
  prompt: text('prompt').notNull().default(''),
  seed: integer('seed').notNull(),
  thumb: jsonb('thumb').$type<ImageRef | null>(),
  createdAt: ms('created_at').notNull(),
  startedAt: ms('started_at'),
  finishedAt: ms('finished_at'),
  hiddenAt: ms('hidden_at'),
  /** Why a waiting job isn't starting ("owner_balance_low"), or null. */
  blocked: text('blocked'),
  /** When it joined the GPU queue (charged and waiting). */
  queuedAt: ms('queued_at'),
  gpuState: text('gpu_state').$type<'pending' | 'claimed' | 'done' | 'failed' | 'cancelled'>(),
  podId: text('pod_id'),
  claimedAt: ms('claimed_at'),
  lastProgressAt: ms('last_progress_at'),
  gpuSeconds: doublePrecision('gpu_seconds'),
  actualCost: money('actual_cost'),
  outputs: jsonb('outputs').$type<Record<string, unknown>[]>(),
  /** Worker timing stats from done: {load_s, gen_s, step_times_s, peak_vram_gb, attention}. */
  stats: jsonb('stats').$type<Record<string, unknown>>(),
  /** AI suite (workstream 1): the composer's full draft (tokens, rig, slots, tool, bottom bar) for "Reuse settings". */
  draft: jsonb('draft').$type<import('../suite/drafts.js').Draft>(),
}, t => [index('jobs_studio_idx').on(t.studioId, t.createdAt), index('jobs_gpu_idx').on(t.gpuState, t.createdAt)]);

export const takes = pgTable('takes', {
  id: text('id').primaryKey(),
  studioId: text('studio_id').notNull(),
  userId: text('user_id'),
  kind: text('kind').notNull().$type<'take' | 'shot'>(),
  jobId: text('job_id'),
  modelId: text('model_id'),
  index: integer('index').notNull(),
  of: integer('of').notNull(),
  title: text('title').notNull(),
  label: text('label').notNull(),
  engineLabel: text('engine_label').notNull().default(''),
  cost: money('cost').notNull(),
  seed: integer('seed').notNull(),
  status: text('status').notNull().$type<'test' | 'final'>(),
  thumb: jsonb('thumb').$type<ImageRef | null>(),
  prompt: text('prompt').notNull().default(''),
  /** Storage key of the rendered video (renders) or still (shots). */
  mediaKey: text('media_key'),
  /** What the GPU really produced: {width, height, fps, durationSec, bytes} (renders are 768×1344). */
  media: jsonb('media').$type<Record<string, unknown>>(),
  /** Photoshoot stills: the layers that made it (template layers, or scene/camera/light of a plain shoot). Never sent to apps. */
  layers: jsonb('layers').$type<TemplateLayers>(),
  /** Template shots: the template, its owner (who alone sees the hidden prompt), the variation options drawn and the draw seed. */
  templateId: text('template_id'),
  templateName: text('template_name'),
  templateOwnerId: text('template_owner_id'),
  variation: jsonb('variation').$type<VariationDraw>(),
  shuffleSeed: integer('shuffle_seed'),
  /** Photoshoot stills: the reference images it was shot with (plans/api.md "Shoot references"). */
  refs: jsonb('refs').$type<{ image: ImageRef; guides: ('pose' | 'look' | 'scene')[] }[]>(),
  /** The prompt as non-owners of the template see it ("Template: <name>" plus their own layers). */
  publicPrompt: text('public_prompt'),
  /** AI suite (workstream 1): the composer's draft it was made with (photos carry their own; suite takes copy the job's). */
  draft: jsonb('draft').$type<import('../suite/drafts.js').Draft>(),
  createdAt: ms('created_at').notNull(),
}, t => [index('takes_studio_idx').on(t.studioId, t.createdAt), index('takes_template_idx').on(t.templateId, t.createdAt)]);

/** Every generated image, with the recipe to reproduce it. */
export const generatedImages = pgTable('generated_images', {
  id: text('id').primaryKey(),
  studioId: text('studio_id').notNull(),
  userId: text('user_id'),
  purpose: text('purpose').notNull(),
  refId: text('ref_id'),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  prompt: text('prompt').notNull(),
  negative: text('negative'),
  seed: bigint('seed', { mode: 'number' }),
  costUsd: money('cost_usd').notNull().default(0),
  image: jsonb('image').$type<ImageRef>().notNull(),
  storageKey: text('storage_key'),
  createdAt: ms('created_at').notNull(),
});

export type LoraCandidate = { id: string; image: ImageRef; label: string; flag?: string; keep: boolean };
export type LoraPart = { state: string; progress: number };
export const loras = pgTable('loras', {
  modelId: text('model_id').primaryKey(),
  studioId: text('studio_id').notNull(),
  version: integer('version').notNull().default(0),
  state: text('state').notNull(),
  use: boolean('use').notNull().default(true),
  candidates: jsonb('candidates').$type<LoraCandidate[]>().notNull(),
  progress: doublePrecision('progress').notNull().default(0),
  photo: jsonb('photo').$type<LoraPart>().notNull(),
  video: jsonb('video').$type<LoraPart>().notNull(),
  cost: money('cost').notNull().default(0),
  trainedOn: integer('trained_on'),
  jobId: text('job_id'),
  /** Storage keys of trained weights per version: [{version, photo, video}] */
  weights: jsonb('weights').$type<{ version: number; photo?: string; video?: string }[]>().notNull().default([]),
});

export const accounts = pgTable('accounts', {
  studioId: text('studio_id').notNull(),
  modelId: text('model_id').notNull(),
  platform: text('platform').notNull(),
  handle: text('handle').notNull(),
  connectedAt: ms('connected_at').notNull(),
  canPostDirect: boolean('can_post_direct').notNull().default(false),
  /** Encrypted platform token (stage 2). Never sent to clients. */
  tokenEnc: text('token_enc'),
  connectedBy: text('connected_by'),
}, t => [primaryKey({ columns: [t.modelId, t.platform] })]);

export const posts = pgTable('posts', {
  id: text('id').primaryKey(),
  studioId: text('studio_id').notNull(),
  userId: text('user_id'),
  modelId: text('model_id').notNull(),
  takeId: text('take_id').notNull(),
  title: text('title').notNull(),
  thumb: jsonb('thumb').$type<ImageRef | null>(),
  platforms: jsonb('platforms').$type<string[]>().notNull(),
  caption: text('caption').notNull().default(''),
  aiLabel: boolean('ai_label').notNull().default(false),
  paidPartnership: boolean('paid_partnership').notNull().default(false),
  when: text('when').notNull(),
  dueAt: ms('due_at').notNull(),
  state: text('state').notNull().$type<'scheduled' | 'handoff' | 'posted' | 'failed'>(),
  createdAt: ms('created_at').notNull(),
  handoffAt: ms('handoff_at'),
  postedAt: ms('posted_at'),
  stats: jsonb('stats').$type<{ views: number; likes: number; comments: number }>(),
}, t => [index('posts_due_idx').on(t.state, t.dueAt)]);

/**
 * Per-user token wallets (1 token = TOKEN_USD, default $0.01). `tokens` is spendable, `held` is reserved for running jobs.
 * Members are funded by the owner. Owners have no stored tokens: an owner's wallet is the RunPod balance minus every
 * member's unspent tokens minus the owners' holds; `held` still tracks the owner's running jobs.
 */
export const wallets = pgTable('wallets', {
  userId: text('user_id').primaryKey(),
  studioId: text('studio_id').notNull(),
  tokens: bigint('tokens', { mode: 'number' }).notNull().default(0),
  held: bigint('held', { mode: 'number' }).notNull().default(0),
  updatedAt: ms('updated_at').notNull(),
});

/**
 * Every token movement and every dollar spent. `userId` is whose wallet moved, `actorId` who caused it.
 * kinds: transfer (owner → member, +) | reclaim (member → owner, −) | hold (−spendable, +held) | release (hold returned on
 * failure) | settle (hold turned into spend at the actual cost; `amountUsd` = the spend) | charge (fixed-price work, spend)
 * | overhead (pod idle/start-up, studio spend with no user) | topup (the owner loaded money: `amountUsd` > 0; old dev rows are 0).
 * "Today" and "this month" are sums of `amountUsd` over settle, charge and overhead rows.
 */
export const ledger = pgTable('ledger', {
  id: serial('id').primaryKey(),
  studioId: text('studio_id').notNull(),
  userId: text('user_id'),
  actorId: text('actor_id'),
  jobId: text('job_id'),
  kind: text('kind').notNull(),
  tokens: bigint('tokens', { mode: 'number' }).notNull().default(0),
  amountUsd: money('amount_usd').notNull().default(0),
  note: text('note'),
  /** Per-vendor money (2026-12-08): the vendor account the money moved on (replicate, fal, wavespeed, …); null = not tied to one. */
  vendor: text('vendor'),
  /** A spend row whose amount is MUSE's quote, not the vendor's own reported cost. */
  estimated: boolean('estimated'),
  createdAt: ms('created_at').notNull(),
}, t => [index('ledger_studio_time_idx').on(t.studioId, t.createdAt), index('ledger_user_time_idx').on(t.userId, t.createdAt)]);

/**
 * A member's credit on one vendor account (owner 2026-12-08: the owner assigns credit per vendor, "$10 on WaveSpeed").
 * `tokens` spendable, `held` reserved for running work on that vendor. The member's old `wallets.tokens` stays as their
 * "unassigned" credit (spent after vendor credit runs out; the owner can move it onto a vendor). `capPerDay`: the owner's
 * per-member daily cap on this vendor (null = none).
 */
export const vendorCredits = pgTable('vendor_credits', {
  userId: text('user_id').notNull(),
  studioId: text('studio_id').notNull(),
  vendor: text('vendor').notNull(),
  tokens: bigint('tokens', { mode: 'number' }).notNull().default(0),
  held: bigint('held', { mode: 'number' }).notNull().default(0),
  capPerDay: money('cap_per_day'),
  updatedAt: ms('updated_at').notNull(),
}, t => [primaryKey({ columns: [t.userId, t.vendor] }), index('vendor_credits_studio_idx').on(t.studioId)]);

/** Where an open hold's tokens came from (its vendor's credit and the unassigned wallet), so release and settle return them there. */
export const moneyHolds = pgTable('money_holds', {
  refId: text('ref_id').notNull(),
  userId: text('user_id').notNull(),
  studioId: text('studio_id').notNull(),
  vendor: text('vendor'),
  vendorTokens: bigint('vendor_tokens', { mode: 'number' }).notNull().default(0),
  walletTokens: bigint('wallet_tokens', { mode: 'number' }).notNull().default(0),
  createdAt: ms('created_at').notNull(),
}, t => [primaryKey({ columns: [t.refId, t.userId] })]);

/**
 * GPU pods (RunPod, or virtual ones in simulated mode). One pod per user: a user's jobs run FIFO on their own pod.
 * An idle warm pod can be handed to another user (`assignedUserId` changes while idle).
 */
export const pods = pgTable('pods', {
  id: text('id').primaryKey(),
  runpodId: text('runpod_id'),
  simulated: boolean('simulated').notNull().default(false),
  studioId: text('studio_id').notNull(),
  workerTokenHash: text('worker_token_hash').notNull(),
  state: text('state').notNull().$type<'starting' | 'running' | 'stopping' | 'stopped' | 'failed'>(),
  gpuType: text('gpu_type').notNull(),
  assignedUserId: text('assigned_user_id'),
  /** The job that made us start it (its user pays the warm-up). */
  startedForJobId: text('started_for_job_id'),
  currentJobId: text('current_job_id'),
  /** What the worker advertised in its last claim (h3, latentsync, viggle, ...). */
  capabilities: jsonb('capabilities').$type<string[]>(),
  /** Worker-reported state from heartbeats (idle | loading | <phase> | stopping). */
  workerState: text('worker_state'),
  costPerHr: doublePrecision('cost_per_hr').notNull().default(0),
  startedAt: ms('started_at').notNull(),
  readyAt: ms('ready_at'),
  lastHeartbeatAt: ms('last_heartbeat_at'),
  busy: boolean('busy').notNull().default(false),
  /** When it last became idle (no job). Idle time since then is charged to the assigned user. */
  idleSince: ms('idle_since'),
  warmupCharged: boolean('warmup_charged').notNull().default(false),
  stoppedAt: ms('stopped_at'),
  error: text('error'),
  /** Held by a "Keep GPU warm" session: no idle shutdown, no hand-over, no warm-up/idle lines (the session pays). */
  warmSessionId: text('warm_session_id'),
}, t => [index('pods_state_idx').on(t.state)]);

/**
 * "Keep GPU warm" sessions (plans/backend.md): a user holds a dedicated pod and pays its wall time per minute.
 * One active session (state starting | warm | stopping) per user.
 */
export const warmSessions = pgTable('warm_sessions', {
  id: text('id').primaryKey(),
  studioId: text('studio_id').notNull(),
  userId: text('user_id').notNull(),
  podId: text('pod_id'),
  state: text('state').notNull().$type<'starting' | 'warm' | 'stopping' | 'off'>(),
  startedAt: ms('started_at').notNull(),
  readyAt: ms('ready_at'),
  /** The idle clock: when it became ready, the last time a render was seen on it, or the last "Keep warm". */
  lastActiveAt: ms('last_active_at'),
  /** Wall time up to here is charged. */
  settledUntil: ms('settled_until').notNull(),
  costUsd: money('cost_usd').notNull().default(0),
  ratePerHr: money('rate_per_hr').notNull(),
  idleMinutes: integer('idle_minutes').notNull(),
  maxMinutes: integer('max_minutes').notNull(),
  extended: boolean('extended').notNull().default(false),
  /** `<reason>:<autoOffAt>` of the last warning sent, so each one goes out once. */
  warnedFor: text('warned_for'),
  endedAt: ms('ended_at'),
  endReason: text('end_reason'),
}, t => [index('warm_sessions_user_idx').on(t.userId, t.startedAt), index('warm_sessions_state_idx').on(t.state)]);

/**
 * Photo templates (plans/templates.md): a reusable look. `layers` and `variationPool` are hidden from everyone but the owner.
 * Starter-pack templates carry a stable `slug` (unique per studio) so the start-up seed can add missing ones idempotently.
 */
export const templates = pgTable('templates', {
  id: text('id').primaryKey(),
  studioId: text('studio_id').notNull(),
  ownerId: text('owner_id').notNull(),
  visibility: text('visibility').notNull().$type<'private' | 'public'>(),
  name: text('name').notNull(),
  tags: jsonb('tags').$type<string[]>().notNull(),
  layers: jsonb('layers').$type<TemplateLayers>().notNull(),
  variationPool: jsonb('variation_pool').$type<VariationPool>().notNull(),
  /** Storage key (R2) of the cover image. */
  coverKey: text('cover_key'),
  createdFromShotId: text('created_from_shot_id'),
  slug: text('slug'),
  uses: integer('uses').notNull().default(0),
  createdAt: ms('created_at').notNull(),
  updatedAt: ms('updated_at').notNull(),
}, t => [index('templates_studio_idx').on(t.studioId, t.updatedAt), uniqueIndex('templates_slug_idx').on(t.studioId, t.slug)]);

/**
 * Built-in content a studio has already been given (starter templates, …), one row per item ever seeded. Seeding skips
 * anything listed here, so an item the owner deleted stays deleted across restarts and deploys (owner bug 2026-11-11).
 */
export const studioSeeds = pgTable('studio_seeds', {
  studioId: text('studio_id').notNull(),
  kind: text('kind').notNull(),
  slug: text('slug').notNull(),
  seededAt: ms('seeded_at').notNull(),
}, t => [primaryKey({ columns: [t.studioId, t.kind, t.slug] })]);

/**
 * Edit style kits (plans/edit-parity.md, M): an edit's look, colour, transition, caption and text styles and background
 * (editor/kit.ts StyleKit), saved by name. Members see their own; the owner sees the studio's.
 */
export const editKits = pgTable('edit_kits', {
  id: text('id').primaryKey(),
  studioId: text('studio_id').notNull(),
  createdBy: text('created_by').notNull(),
  name: text('name').notNull(),
  kit: jsonb('kit').$type<Record<string, unknown>>().notNull(),
  createdAt: ms('created_at').notNull(),
  updatedAt: ms('updated_at').notNull(),
}, t => [index('edit_kits_studio_idx').on(t.studioId, t.updatedAt)]);

export const templateFavourites = pgTable('template_favourites', {
  userId: text('user_id').notNull(),
  templateId: text('template_id').notNull().references(() => templates.id, { onDelete: 'cascade' }),
  createdAt: ms('created_at').notNull(),
}, t => [primaryKey({ columns: [t.userId, t.templateId] })]);

/** Enhance and Dress up runs on a model's character sheet (plans/api.md "Model tools" §4–6). */
export const toolRuns = pgTable('tool_runs', {
  id: text('id').primaryKey(),
  studioId: text('studio_id').notNull(),
  modelId: text('model_id').notNull(),
  kind: text('kind').notNull().$type<'enhance' | 'dressup'>(),
  state: text('state').notNull().$type<'running' | 'review' | 'applied' | 'failed' | 'discarded'>(),
  options: jsonb('options').$type<Record<string, unknown>>().notNull(),
  engines: jsonb('engines').$type<('a' | 'b')[]>().notNull(),
  /** The Replicate model per step used by this run (owner only in views). */
  models: jsonb('models').$type<Record<string, string>>().notNull(),
  items: jsonb('items').$type<ToolItem[]>().notNull(),
  estimate: money('estimate').notNull(),
  cost: money('cost').notNull().default(0),
  progress: doublePrecision('progress').notNull().default(0),
  phase: text('phase').notNull().default(''),
  error: text('error'),
  outfitId: text('outfit_id'),
  createdBy: text('created_by'),
  createdAt: ms('created_at').notNull(),
  finishedAt: ms('finished_at'),
  appliedAt: ms('applied_at'),
}, t => [index('tool_runs_studio_idx').on(t.studioId, t.createdAt)]);

/** Owner overrides of the prompt library (plans/api.md "Shoot references and the prompt library" §3). */
export const promptOverrides = pgTable('prompt_overrides', {
  studioId: text('studio_id').notNull(),
  key: text('key').notNull(),
  text: text('text').notNull(),
  updatedBy: text('updated_by'),
  updatedAt: ms('updated_at').notNull(),
}, t => [primaryKey({ columns: [t.studioId, t.key] })]);

// AI suite (workstream 1, migration 0007)
export * from '../suite/schema.js';
export * from '../recreate/schema.js';

// Workstream 2 (camera sessions + MCP tokens, migration 0008).
export * from '../camera/schema.js';

// Editor v2 (workstream 3): AI helper jobs, migration 0009.
export * from '../editor/schema.js';

// Prompt scripts (workstream 4): the owner's rule edits per script.
export * from '../prompt/scripts/schema.js';

// Bring your own provider (WS5, migration 0024).
export * from '../byo/schema.js';
// One Claude (plans/one-claude.md, step 6b): per-person Claude preferences.
export * from '../claude/schema.js';
