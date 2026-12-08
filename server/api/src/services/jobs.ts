// Jobs: render requests from the apps and LoRA training runs, from request to takes.
//
// Life of a job: POST /v1/jobs → hold the estimate from the requester's wallet (caps + balance checked first) →
// GPU queue (state "running", gpuState "pending") → a GPU slot claims it (fair round-robin between users) →
// progress → done (takes created, hold settled to the actual cost) or failed (hold released in full).
// `queue: true` parks a job as "queued" (nothing held) until POST /v1/queue/run.
import { canSeeModel, canSeeRow, mineWhere, type Scope } from '../auth/access.js';
import { jobVendor } from '../money/vendors.js';
import { suiteSourceTooLong } from '../imports/limits.js';
import { and, desc, eq, getTableColumns, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AuthUser, Ctx } from '../ctx.js';
import { clips, jobs, loras, models, outfits, takes, type ImageRef } from '../db/schema.js';
import { ApiError, badRequest, notFound, ownerOrCreator } from '../errors.js';
import { compact, uid } from '../lib/util.js';
import type { ProviderFailure } from '../lib/failure.js';
import { whoOf } from '../money/money.js';
import * as P from '../pricing.js';
import { loraToken } from '../prompt/engine.js';
import { replicateSwap, videoSwap } from '../prompt/scripts/builders.js';
import { resolveSpeaking } from '../audio/service.js';
import { gpuCanRun, gpuOffError, type JobRow, type PodRow, type WaitingJob } from '../gpu/controller.js';
import { pods } from '../db/schema.js';
import { resultsOf } from '../claude/results.js';
import { shotPromptFor } from '../templates/service.js';
import { OUT_OF_CREDIT as OUT_OF_CREDIT_MESSAGE } from '../images/service.js';
import { draftOf } from '../suite/drafts.js';
import { applySent, sentImagesOf } from '../images/sent.js';
import { outfitRefs } from '../images/identity.js';
import { planRefSent, sentPlanRef } from '../suite/plan.js';
import { swapEngineById } from '../engines/purposes.js';
import { applySwapEngine, modelChoice, type Choice } from '../engines/service.js'; // WS13: model choice everywhere

export const JobRequestSchema = z.object({
  title: z.string().max(200).optional(),
  modelId: z.string(),
  outfitId: z.string().optional().default(''),
  clipId: z.string().optional().default(''),
  /** Absent: the server's default engine (VIDEO_ENGINE_DEFAULT). */
  engine: z.enum(['replicate', 'h3', 'viggle']).nullish().transform(v => v ?? undefined),
  /** Absent or null: VIDEO_QUALITY_DEFAULT (draft). */
  quality: z.enum(['draft', 'standard', 'hd']).nullish().transform(v => v ?? undefined),
  steps: z.number().int().optional().default(P.STEPS_DEFAULT),
  use: z.enum(['first', 'full']).optional().default('first'),
  takes: z.number().int().optional().default(1),
  keepAudio: z.boolean().optional().default(true),
  lipSync: z.boolean().optional().default(false),
  /** keep: the clip's place; photo: a new background picture; describe: the direction's words set the new place (owner 2026-11-11). */
  background: z.enum(['keep', 'photo', 'describe']).optional().default('keep'),
  backgroundMotion: z.enum(['still', 'subtle', 'busy']).optional().default('subtle'),
  clipSeconds: z.number().positive().max(600).nullable().optional(),
  queue: z.boolean().optional(),
  seed: z.number().int().optional(),
  direction: z.string().max(500).optional(),
  /** Prompt scripts: the studio's "Performer is speaking" switch. Absent: the clip's detection. */
  speaking: z.boolean().nullish(),
  /**
   * Edit with `background: "photo"` (workstream 1, Recreate's "Use your own setting"): the new background, sent as the
   * last reference image labelled "background" (the model's own references then stop at 5).
   */
  backgroundImage: z.object({ asset: z.string().max(500).optional(), url: z.string().max(2000).optional() }).strict().optional(),
}).passthrough();

const MOTION_WORDS: Record<string, string> = { still: 'still', subtle: 'subtly alive', busy: 'busy' };
const mins = (s: number) => s >= 60 ? `~${Math.ceil(s / 60)} min` : `~${Math.ceil(s)}s`;
/** Member-facing phases and messages (plans/api.md "App clean-up" §1): no GPU, steps, start-up or provider names. */
export const WAITING_PHASE = 'Waiting to start';
export const SOMETHING_WENT_WRONG = "Something went wrong · you weren't charged";
/** "Waiting to start" (first in line) or "#2 in line", plus " · starts in ~3 min" when known. */
export const linePhase = (position: number, startsIn: number) =>
  `${position > 1 ? `#${position} in line` : WAITING_PHASE}${startsIn > 0 ? ` · starts in ${mins(startsIn)}` : ''}`;

type QueueInfo = { queuePosition: number; etaSeconds: number; startsInSeconds: number };

/** What the dispatcher reads of a waiting job (no draft, outputs, stats, prompt or thumb: it never looks at them). */
export const waitingCols = (({ draft: _d, outputs: _o, stats: _s, prompt: _p, thumb: _t, ...rest }) => rest)(getTableColumns(jobs));
/**
 * What view() and emitJob() read of a job: every column but outputs, and of stats only the keys view() shows
 * (errorCode, replicate/suite billedSeconds, photo takeIds). Used where a hot write returns the row only to emit it.
 */
export const jobViewCols = {
  ...(({ outputs: _o, stats: _s, ...rest }) => rest)(getTableColumns(jobs)),
  stats: sql<Record<string, unknown> | null>`case when ${jobs.stats} is null then null else jsonb_strip_nulls(jsonb_build_object(
    'errorCode', ${jobs.stats}->'errorCode',
    'replicate', jsonb_strip_nulls(jsonb_build_object('billedSeconds', ${jobs.stats}#>'{replicate,billedSeconds}')),
    'suite', jsonb_strip_nulls(jsonb_build_object('billedSeconds', ${jobs.stats}#>'{suite,billedSeconds}')),
    'photo', jsonb_strip_nulls(jsonb_build_object('takeIds', ${jobs.stats}#>'{photo,takeIds}')),
    'failure', ${jobs.stats}->'failure')) end`.as('stats'),
};
/** A job row as jobViewCols returns it: enough for view() and emitJob(). */
export type JobViewRow = Omit<JobRow, 'outputs'>;

const isRep = (j: { request: Record<string, any> }) => j.request?.engine === 'replicate';
// AI suite (workstream 1): suite shots run on their own line (suite/runner.ts), never on a pod.
const isSuite = (j: { request: Record<string, any> }) => j.request?.engine === 'suite';
// WS19: a Photo run (POST /v1/suite/photos) shown as a job; it runs in the request, never on a line or a pod.
const isPhoto = (j: { request: Record<string, any> }) => j.request?.engine === 'photo';
const isHosted = (j: { request: Record<string, any> }) => isRep(j) || isSuite(j);

export class JobService {
  private queueInfo = new Map<string, QueueInfo>();
  /** The Replicate line (kept apart: the GPU queue pass prunes queueInfo to the jobs it saw). */
  private lineInfo = new Map<string, QueueInfo>();
  private loop: NodeJS.Timeout | null = null;
  private ticking = false;
  private current: Promise<void> | null = null;
  /**
   * After the last pass: "quiet" (nothing waiting, no pod up, no hosted run): poll only every IDLE_POLL_SECONDS (lets the
   * database sleep). "hosted" (only Suite / Replicate runs, which poll their providers themselves and kick() when they
   * end): every HOSTED_POLL_MS. "busy" (a pod up or a GPU job waiting): every DISPATCH_MS.
   */
  private mode: 'busy' | 'hosted' | 'quiet' = 'busy';
  private lastPassAt = 0;
  constructor(private ctx: Ctx) {}

  // ------------------------------------------------------------------ views
  /**
   * A job as the apps see it. `viewer`: who asks; only the studio owner gets `failure` on a failed job (the provider's own
   * words, lib/failure.ts). Hub events have no viewer: they never carry it.
   */
  view(j: JobViewRow, viewer?: Pick<AuthUser, 'role'> | null) {
    const q = j.state === 'running' && j.gpuState === 'pending' ? this.queueInfo.get(j.id) ?? this.lineInfo.get(j.id) : undefined;
    return compact({
      id: j.id, title: j.title, modelId: j.modelId, modelName: j.modelName, outfitId: j.outfitId, request: withoutChat(j.request), state: j.state,
      progress: j.progress, take: j.take, step: j.step, totalSteps: j.totalSteps, phase: j.phase, secondsLeft: q ? q.etaSeconds : j.secondsLeft,
      totalSeconds: j.totalSeconds, cost: j.cost, refunded: j.refunded, error: j.error, createdAt: j.createdAt, finishedAt: j.finishedAt,
      prompt: j.prompt, seed: j.seed, thumb: j.thumb ?? undefined, queuePosition: q?.queuePosition, etaSeconds: q?.etaSeconds,
      blocked: j.blocked, userId: j.userId, warmupCost: j.warmupCost || undefined, warm: j.warmSessionId ? true : undefined,
      engineLabel: j.kind === 'render' ? (isSuite(j) || isPhoto(j) ? j.request.engineLabel : P.engineLabel(j.request)) : undefined, errorCode: (j.stats as any)?.errorCode,
      billedSeconds: j.state === 'done' ? (j.stats as any)?.replicate?.billedSeconds ?? (j.stats as any)?.suite?.billedSeconds : undefined,
      draft: j.draft ?? undefined, // AI suite (workstream 1): the composer draft, for "Reuse settings"
      takeIds: isPhoto(j) ? (j.stats as any)?.photo?.takeIds : undefined, // WS19: a photo job's stills (jobless takes)
      failure: j.state === 'failed' && viewer?.role === 'owner' ? (j.stats as { failure?: ProviderFailure } | null)?.failure ?? undefined : undefined,
    });
  }
  emitJob(j: JobViewRow, extra: Record<string, unknown> = {}) {
    if (j.kind !== 'render' || j.hiddenAt) return;
    this.ctx.hub.emit(j.studioId, { type: 'job', job: this.view(j), ...extra });
    if (j.state === 'done' || j.state === 'failed') void this.resultToChat(j, extra).catch(() => undefined);
  }

  /**
   * Results arrive in the chat (owner, 2026-11-11): a job started while a Claude chat was open (by Claude through the
   * panel, or by the person on a page) tells that chat's owner's apps it finished; their Mac runs Claude on it.
   */
  private async resultToChat(j: JobViewRow, extra: Record<string, unknown>) {
    const chatId = typeof j.request?.chatId === 'string' ? j.request.chatId : undefined;
    if (!chatId || !j.userId) return;
    const fromExtra = Array.isArray(extra.takes) ? (extra.takes as { id?: unknown }[]).map(x => x.id).filter((x): x is string => typeof x === 'string') : [];
    const takeIds = fromExtra.length ? fromExtra : ((j.stats as { photo?: { takeIds?: string[] } } | null)?.photo?.takeIds ?? []);
    const kind = isPhoto(j) ? 'photo' : typeof j.request?.tool === 'string' ? j.request.tool : 'video';
    await resultsOf(this.ctx).reportFor(j.id, { chatId, userId: j.userId, studioId: j.studioId }, {
      kind, status: j.state === 'done' ? 'done' : 'failed', title: j.title, takeIds,
      ...(j.state === 'failed' ? { error: j.error ?? 'It didn’t finish' } : {}), ...(j.modelId ? { modelId: j.modelId } : {}) });
  }

  /**
   * The Queue. Member privacy (auth/access.ts): a member gets their own jobs; an owner their own (`scope` "mine", the
   * default) or everyone's ("all"). Without a viewer (internal callers): the whole studio.
   */
  async list(studioId: string, viewer?: Pick<AuthUser, 'role'> & { id?: string } | null, scope: Scope = 'mine') {
    // view() never shows outputs or the run state in stats: they stay in the database.
    const mine = viewer?.id ? mineWhere({ id: viewer.id, studioId, role: viewer.role }, jobs.userId, scope) : undefined;
    const rows = await this.ctx.db.select(jobViewCols).from(jobs)
      .where(and(eq(jobs.studioId, studioId), eq(jobs.kind, 'render'), isNull(jobs.hiddenAt), ...(mine ? [mine] : []))).orderBy(desc(jobs.createdAt));
    return rows.map(r => this.view(r, viewer));
  }
  /** One job of the caller's studio, as GET /v1/jobs/:id shows it (the owner also gets `failure`). */
  async viewOne(user: AuthUser, id: string) {
    const [r] = await this.ctx.db.select(jobViewCols).from(jobs).where(and(eq(jobs.id, id), eq(jobs.studioId, user.studioId), eq(jobs.kind, 'render')));
    if (!r || r.hiddenAt || !canSeeRow(user, r.userId)) throw notFound('Job');
    return this.view(r, user);
  }
  async get(id: string) { return (await this.ctx.db.select().from(jobs).where(eq(jobs.id, id)))[0] ?? null; }

  // ------------------------------------------------------------------ create
  /** `opts.swapChoice`: a swap engine the caller (the Suite, Recreate) already chose and checked; undefined = choose here. */
  async create(user: AuthUser, body: unknown, opts: { swapChoice?: Choice | null } = {}) {
    const parsed = JobRequestSchema.safeParse(body);
    if (!parsed.success) throw badRequest(`Invalid job: ${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message}`);
    const draft = draftOf(body); // AI suite (workstream 1): the composer's draft, for "Reuse settings"
    const { engineModel: requested, ...data } = parsed.data as typeof parsed.data & { engineModel?: unknown };
    if (requested !== undefined && (typeof requested !== 'string' || requested.length > 40)) throw badRequest('engineModel: a model id');
    // WS13: the swap engine (`engineModel`, owner only; else the studio's Swap default for the hosted swap).
    const r = { ...data, engine: parsed.data.engine ?? this.ctx.config.videoEngineDefault };
    await applySwapEngine(modelChoice(this.ctx), user, r as Record<string, any>, requested as string | undefined, opts.swapChoice);
    const [archived] = await this.ctx.db.select({ at: models.archivedAt }).from(models).where(and(eq(models.id, r.modelId), eq(models.studioId, user.studioId)));
    if (archived?.at) throw new ApiError(409, 'model_archived', 'This model is archived · restore her in Settings → Archived models');
    if (archived && !(await canSeeModel(this.ctx, user, r.modelId))) throw notFound('Model'); // member privacy: before anything else
    r.takes = Math.min(P.TAKES_MAX, Math.max(1, r.takes));
    const replicate = r.engine === 'replicate';
    if (!replicate && this.ctx.gpu.mode === 'off') throw gpuOffError(); // plans/gpu-off.md: before any hold
    if (replicate) {
      if (!this.ctx.replicate.configured) throw new ApiError(400, 'engine_unavailable', "Draft, Standard and HD aren't available right now · try Edit");
      if (r.lipSync) throw badRequest('Lip sync is only on Edit');
      const gjEngine = !!swapEngineById(String((r as Record<string, unknown>).swapEngine ?? ''))?.genjutsu;
      if (r.background === 'photo' && !gjEngine) throw badRequest('A new background photo is only on Edit or Genjutsu for now');
      if (!(await this.ctx.replicateVideo.toolsReady())) throw new ApiError(400, 'engine_unavailable', "Draft, Standard and HD aren't available right now · try Edit");
      r.use = 'full';
      r.quality = r.quality ?? this.ctx.config.VIDEO_QUALITY_DEFAULT;
      const swapEngine = (r as Record<string, any>).swapEngine as string | undefined;
      if (swapEngine) {
        const q = await modelChoice(this.ctx).swapQuote(user.studioId, swapEngine, r.quality, null);
        (r as P.RenderReq).pricePerSec = q.perSec;
        if (q.rr.resolutionLabel) (r as P.RenderReq).resolutionLabel = q.rr.resolutionLabel; // Genjutsu: 480p / 720p / 1080p
      } else (r as P.RenderReq).pricePerSec = this.qualityPrice(r.quality);
    } else delete r.quality;
    const [clip] = r.clipId ? await this.ctx.db.select().from(clips).where(and(eq(clips.id, r.clipId), eq(clips.studioId, user.studioId))) : [];
    if (clip && !canSeeRow(user, clip.createdBy)) throw notFound('Clip'); // member privacy: someone else's clip doesn't exist
    // Clip checks are advice only (owner decision): a clip that fails them can still be rendered; the apps show a
    // disclaimer. Over 15 s, only the first 15 s are used (the engines' limit).
    if (r.background === 'describe' && !r.direction?.trim()) throw badRequest('Background “Describe it”: describe the new place in the direction');
    if (r.background === 'photo' && replicate && !(r.backgroundImage?.asset || r.backgroundImage?.url)) throw badRequest('Background “New photo”: add the background picture');
    if (r.engine === 'h3' && (r.steps < P.STEPS_MIN || r.steps > P.STEPS_MAX)) throw badRequest('Steps must be 4–30');
    if (replicate && !clip?.storageKey) throw badRequest('Upload the clip file first');
    if (!replicate && this.ctx.gpu.mode !== 'simulated' && !clip?.storageKey) throw badRequest('Upload the clip file first');
    // Over 30 s (imports go up to 60 min, for edits): never sent to a swap engine; the person trims or picks the part.
    const long = suiteSourceTooLong(clip?.durationSec, 'Swap');
    if (long) throw long;
    if (r.clipSeconds == null && clip) r.clipSeconds = clip.durationSec;
    const [m] = await this.ctx.db.select().from(models).where(and(eq(models.id, r.modelId), eq(models.studioId, user.studioId)));
    if (!m || !(await canSeeModel(this.ctx, user, m.id))) throw notFound('Model'); // member privacy: a model not handed to them
    if (m.archivedAt) throw new ApiError(409, 'model_archived', 'This model is archived · restore her in Settings → Archived models');
    const [o] = r.outfitId ? await this.ctx.db.select().from(outfits).where(and(eq(outfits.id, r.outfitId), eq(outfits.studioId, user.studioId))) : [];
    if (o && !(await canSeeModel(this.ctx, user, o.modelId))) throw notFound('Outfit');
    const cost = P.totalCost(r);
    const [l] = await this.ctx.db.select().from(loras).where(eq(loras.modelId, m.id));
    const lora = l && l.version > 0 && l.use ? loraToken(m.name, l.version) : null;
    const seed = r.seed ?? 1000 + Math.floor(Math.random() * 99000);
    if (!replicate && this.ctx.gpu.mode !== 'simulated') this.requireCapabilities(r.engine === 'viggle' ? 'viggle' : 'h3', r.lipSync);
    // GPU: references in the order the H3 setup was tested with (≤ 6): face front, face profile, then the outfit set's
    // front, ¾ and back if it has them, otherwise the body slots. Replicate: the five locked shots, then the outfit (≤ 9).
    // <Image n> in the prompt follows this order.
    const { references } = await this.swapReferences(user, r, replicate, { m, o }); // images/sent.ts: the choice, else MUSE's pick
    // Genjutsu takes up to 8 images (face front and profile first, then the outfit set): the rest are left out.
    const gj = swapEngineById(String((r as Record<string, unknown>).swapEngine ?? ''))?.genjutsu;
    if (gj && references.length > gj.maxImages) references.splice(gj.maxImages);
    // Genjutsu with a new background photo: the photo goes last (within its 8) and the direction points to it.
    let direction = r.direction;
    if (gj && r.background === 'photo' && r.backgroundImage) {
      references.splice(gj.maxImages - 1, references.length, { label: 'background', image: r.backgroundImage });
      direction = [direction?.trim(), `Use the place and background from <Image ${references.length}>.`].filter(Boolean).join(' ');
    }
    if (!replicate && r.background === 'photo' && r.backgroundImage && (r.backgroundImage.asset || r.backgroundImage.url))
      references.splice(5, references.length, { label: 'background', image: r.backgroundImage });
    const texts = await this.ctx.prompts.texts(user.studioId);
    // Lip-sync fix: speaking decides the prompt's mouth wording and whether the model hears the clip's audio.
    const sp = await resolveSpeaking(this.ctx, clip, r.speaking);
    (r as Record<string, unknown>).speaking = sp.speaking;
    (r as Record<string, unknown>).speakingSource = sp.source;
    const prompt = replicate ? replicateSwap({ speaking: sp.speaking,
      identity: { name: m.name, look: m.look || `${m.age}-year-old woman`, neverAdd: m.neverAdd },
      outfit: o ? { name: o.name, description: o.description, source: o.mode === 'describe' && !o.angles.some(Boolean) ? 'described' : 'reference-set' } : null,
      referenceLabels: references.map(x => x.label), direction, newBackground: r.background === 'describe' || (!!gj && r.background === 'photo'),
    }, texts).text : videoSwap({ speaking: sp.speaking,
      identity: { name: m.name, look: m.look || `${m.age}-year-old woman`, referenceCount: Math.max(1, references.length), neverAdd: m.neverAdd, lora },
      referenceLabels: references.length ? references.map(x => x.label) : undefined,
      outfit: { name: o?.name ?? 'outfit' }, keepAudio: r.keepAudio, keepBackground: r.background === 'keep', describeBackground: r.background === 'describe',
      backgroundMotion: MOTION_WORDS[r.backgroundMotion], steps: r.steps, seed, direction: r.direction,
    }, texts).text;
    const { queue, draft: _draft, ...request } = r as typeof r & { draft?: unknown }; // the draft is stored on its own (jobs.draft)
    const p0 = P.progressAt(request, 0);
    const row: typeof jobs.$inferInsert = {
      id: uid('j'), studioId: user.studioId, userId: user.id, kind: 'render', title: r.title ?? 'Untitled', modelId: m.id, modelName: m.name,
      outfitId: r.outfitId ?? '', request: { ...request, ...(queue ? { queue } : {}), ...(lora ? { lora } : {}), references }, state: 'queued', ...p0, phase: 'Queued',
      totalSeconds: P.totalSeconds(request), cost, refunded: 0, prompt, seed, thumb: o?.angles?.[0] ?? m.slots[0]?.image ?? null, createdAt: Date.now(),
      ...(draft ? { draft } : {}),
    };
    if (queue) {
      const [ins] = await this.ctx.db.insert(jobs).values(linkChat(user, row)).returning();
      this.emitJob(ins!);
      return this.view(ins!);
    }
    return this.view(await this.startNew(user, row));
  }

  /**
   * The images a character swap sends: MUSE's pick (replicateReferencesFor / referencesFor), or the request's choice
   * (images/sent.ts) within the engine's limit (hosted 9; GPU 6, 5 with a new background photo). Labels feed "<Image n>".
   */
  async swapReferences(user: AuthUser, r: Record<string, any>, replicate: boolean, mo?: { m: typeof models.$inferSelect; o?: typeof outfits.$inferSelect }) {
    let m = mo?.m, o = mo?.o;
    if (!m) {
      [m] = await this.ctx.db.select().from(models).where(and(eq(models.id, String(r.modelId)), eq(models.studioId, user.studioId)));
      if (!m || !(await canSeeModel(this.ctx, user, m.id))) throw notFound('Model');
      [o] = r.outfitId ? await this.ctx.db.select().from(outfits).where(and(eq(outfits.id, String(r.outfitId)), eq(outfits.studioId, user.studioId))) : [];
      if (o && !(await canSeeModel(this.ctx, user, o.modelId))) throw notFound('Outfit');
    }
    const auto = replicate ? replicateReferencesFor(m, o) : referencesFor(m, o);
    const max = replicate ? 9 : r.background === 'photo' && r.backgroundImage ? 5 : 6;
    const view = applySent(auto.map(x => planRefSent({ ...x, role: 'character' })), await sentImagesOf(this.ctx).forRequest(user, r), max, { min: 1 });
    const references = view.changed ? view.images.map(x => { const p = sentPlanRef(x, auto); return { label: p.label, image: p.image }; }) : auto;
    return { references, view };
  }

  /** $ per output second for a Replicate quality (config). */
  qualityPrice(q: string) {
    const c = this.ctx.config;
    return q === 'draft' ? c.REPLICATE_PRICE_DRAFT : q === 'hd' ? c.REPLICATE_PRICE_HD : c.REPLICATE_PRICE_STANDARD;
  }
  private holdNote(row: { kind?: string; request?: Record<string, any> }) {
    if (row.kind === 'render' && row.request && isSuite(row as any)) return `Video · ${row.request.engineLabel} · ${row.request.seconds} s${(row.request.takes ?? 1) > 1 ? ` · ${row.request.takes} takes` : ''} · hold`;
    return row.kind === 'render' && row.request && isRep(row as any) ? `${P.videoNote(row.request, [P.hostedSeconds(row.request)])}${(row.request.takes ?? 1) > 1 ? ` · ${row.request.takes} takes` : ''} · hold` : undefined;
  }

  /** Holds the price, then puts the job in the GPU queue. Nothing is written if the hold is refused. */
  private async startNew(user: AuthUser, row: typeof jobs.$inferInsert) {
    // Per-vendor money: the hold comes from the member's credit on the vendor this job runs on (money/vendors.ts).
    const hold = await this.ctx.money.hold(whoOf(user), row.id!, row.cost!, { perJob: row.kind === 'render', note: this.holdNote(row), vendor: await jobVendor(this.ctx, row) });
    try {
      const [ins] = await this.ctx.db.insert(jobs).values({ ...linkChat(user, row), ...this.pendingFields(hold) }).returning();
      this.emitJob(ins!);
      this.kick();
      return ins!;
    } catch (e) {
      await this.ctx.money.release(user.studioId, user.id, row.id!, hold, 'could not queue');
      throw e;
    }
  }
  private pendingFields(hold: number) {
    const now = Date.now();
    return { state: 'running' as const, gpuState: 'pending' as const, holdTokens: hold, queuedAt: now, startedAt: now, phase: WAITING_PHASE };
  }

  /** Starts a job that is already in the database (queued → running, or a LoRA training row). */
  async startExisting(user: AuthUser, j: JobRow) {
    const hold = await this.ctx.money.hold(whoOf(user), j.id, j.cost, { perJob: j.kind === 'render', note: this.holdNote(j), vendor: await jobVendor(this.ctx, j) });
    const [u] = await this.ctx.db.update(jobs).set(this.pendingFields(hold)).where(eq(jobs.id, j.id)).returning();
    this.emitJob(u!);
    this.kick();
    return u!;
  }

  /** Internal jobs (LoRA training): held from the user's wallet, never shown in GET /v1/jobs. */
  async createInternal(user: AuthUser, row: Omit<typeof jobs.$inferInsert, 'id' | 'studioId' | 'userId' | 'state' | 'createdAt'>) {
    return this.startNew(user, { ...row, id: uid('jl'), studioId: user.studioId, userId: user.id, state: 'queued', createdAt: Date.now() });
  }

  async runQueue(user: AuthUser) {
    const queued = await this.ctx.db.select().from(jobs)
      .where(and(eq(jobs.studioId, user.studioId), eq(jobs.state, 'queued'), eq(jobs.kind, 'render'), isNull(jobs.hiddenAt))).orderBy(jobs.createdAt);
    const started: JobRow[] = [];
    let firstError: unknown = null;
    for (const j of queued) {
      try { started.push(await this.startExisting(user, j)); } catch (e) { firstError = e; break; } // the rest stay queued
    }
    if (queued.length && !started.length && firstError) throw firstError;
    return started.map(j => this.view(j));
  }

  async remove(user: AuthUser, id: string) {
    const j = await this.get(id);
    if (!j || j.studioId !== user.studioId || j.hiddenAt || !canSeeRow(user, j.userId)) throw notFound('Job');
    ownerOrCreator(user, j.userId, 'job');
    await this.ctx.db.update(jobs).set({ hiddenAt: Date.now() }).where(eq(jobs.id, id));
    if (j.state === 'running') await this.cancel(j, 'Removed');
    return j.userId;
  }

  /**
   * "Clear all failed" on the Queue: hides every failed job at once (the owner's: the whole studio's; a member's: their
   * own). Like Dismiss, it is stored on the job (hiddenAt), so it holds after a restart or a deploy. Returns the ids.
   * `only`: just these jobs (still only failed ones the person may clear), e.g. the list on Claude's Approve card.
   */
  async clearFailed(user: AuthUser, only?: string[]) {
    if (only && !only.length) return [];
    const conds = [eq(jobs.studioId, user.studioId), eq(jobs.kind, 'render'), eq(jobs.state, 'failed'), isNull(jobs.hiddenAt)];
    if (only) conds.push(inArray(jobs.id, only));
    if (user.role !== 'owner') conds.push(eq(jobs.userId, user.id));
    const rows = await this.ctx.db.update(jobs).set({ hiddenAt: Date.now() }).where(and(...conds)).returning({ id: jobs.id });
    return rows.map(r => r.id);
  }

  /** Stops a running job and returns its hold. */
  async cancel(j: JobRow, why: string) {
    const [u] = await this.ctx.db.update(jobs).set({ state: 'failed', gpuState: 'cancelled', error: why, refunded: j.cost, finishedAt: Date.now(), phase: why })
      .where(and(eq(jobs.id, j.id), eq(jobs.state, 'running'))).returning();
    if (!u) return;
    if (isRep(j)) this.ctx.replicateVideo.cancel(j.id); else if (isSuite(j)) this.ctx.suite.runner.cancel(j.id); else if (!isPhoto(j)) await this.ctx.gpu.cancel(j.id);
    if (u.userId) await this.ctx.money.release(u.studioId, u.userId, u.id, u.holdTokens, why);
    this.queueInfo.delete(j.id); this.lineInfo.delete(j.id);
  }

  /** Capabilities of the pod image (runpod mode), everything (simulated) or nothing (the GPU is off: plans/gpu-off.md). */
  capabilities(): string[] {
    if (this.ctx.gpu.mode === 'off') return [];
    if (this.ctx.gpu.mode === 'simulated') return ['h3', 'viggle', 'latentsync', 'lora-train', 'upscale'];
    return this.ctx.config.RUNPOD_WORKER_CAPABILITIES.split(',').map(x => x.trim()).filter(Boolean);
  }
  /** What the apps can offer right now. Replace-audio isn't wired on the GPU yet (keepAudio:false gives a silent take). */
  features() {
    const caps = this.capabilities();
    const replicate = this.ctx.replicate.configured;
    // Render (Draft / Standard / HD) and the add-ons (Edit, Fast · beta, Upscale): plans/api.md "App clean-up" §2.
    const options = P.QUALITY_IDS.map(q => ({ id: q, label: P.QUALITY_INFO[q].label, detail: P.QUALITY_INFO[q].detail, engine: 'replicate', quality: q,
      resolution: P.QUALITY_INFO[q].resolution, pricePerSec: this.qualityPrice(q), available: replicate }));
    const addons = [
      { id: 'edit', label: P.EDIT.label, detail: P.EDIT.detail, available: caps.includes('h3'), sends: { engine: 'h3', use: 'full', steps: P.STEPS_DEFAULT } },
      { id: 'fast', label: P.FAST.label, detail: P.FAST.detail, available: caps.includes('viggle'), sends: { engine: 'viggle', use: 'full' } },
      // Upscale: offered per size once it is priced (UPSCALE_PRICES, measured) and the pods can run it. `price` = $/output second.
      ...(() => {
        const prices = P.upscalePrices(this.ctx.config.UPSCALE_PRICES), can = caps.includes('upscale');
        const sizes = P.UPSCALE_SIZES.map(z => ({ ...z, available: can && !!prices[z.id], price: can ? prices[z.id]?.usdPerSec ?? null : null }));
        const on = sizes.some(z => z.available);
        return [{ id: 'upscale', label: P.UPSCALE.label, detail: P.UPSCALE.detail, available: on, ...(on ? {} : { comingSoon: true }), sizes }];
      })(),
    ];
    const video = { defaultEngine: this.ctx.config.videoEngineDefault === 'viggle' ? 'h3' : this.ctx.config.videoEngineDefault, defaultQuality: this.ctx.config.VIDEO_QUALITY_DEFAULT,
      minSeconds: P.REPLICATE_MIN_SEC, maxSeconds: P.REPLICATE_MAX_SEC, options, addons };
    return { standard: caps.includes('h3'), fastBeta: caps.includes('viggle'), lipSync: caps.includes('latentsync'), loraTraining: caps.includes('lora-train'),
      replaceAudio: false, outputSize: { width: 768, height: 1344 }, maxClipSec: P.MAX_CLIP_SEC, replicate, video };
  }
  /** Refuse before any GPU starts when the pod image can't run this. */
  requireCapabilities(kind: 'h3' | 'viggle' | 'lora-train', lipSync = false) {
    if (this.ctx.gpu.mode === 'off') throw gpuOffError();
    const caps = this.capabilities();
    if (kind === 'viggle' && !caps.includes('viggle')) throw new ApiError(400, 'engine_unavailable', "Fast · beta isn't available yet · use Draft, Standard or HD");
    if (kind === 'lora-train' && !caps.includes('lora-train')) throw new ApiError(400, 'engine_unavailable', "LoRA training isn't available yet");
    if (kind === 'h3' && !caps.includes('h3')) throw new ApiError(400, 'engine_unavailable', "Edit isn't available right now");
    if (lipSync && !caps.includes('latentsync')) throw new ApiError(400, 'engine_unavailable', "Lip sync isn't available yet · turn it off to render");
  }

  // ------------------------------------------------------------------ GPU side
  private async waitingJobs(studioId?: string): Promise<WaitingJob[]> {
    const conds = [eq(jobs.state, 'running'), eq(jobs.gpuState, 'pending')];
    if (studioId) conds.push(eq(jobs.studioId, studioId));
    return (await this.ctx.db.select(waitingCols).from(jobs).where(and(...conds))).sort(fifo);
  }

  /** The next job for a pod: its assigned user's oldest waiting job that its GPU can run (FIFO per user). */
  /**
   * `caps`: what the worker advertised. A job needs its kind ("h3", "viggle", "lora-train") and, for lip sync, "latentsync".
   * `anyUser`: a manual dev worker (static WORKER_TOKEN) may take anyone's job.
   */
  async claimFor(pod: { id: string; assignedUserId: string | null; gpuType: string }, caps?: string[], anyUser = false): Promise<JobRow | null> {
    if (!pod.assignedUserId && !anyUser) return null;
    const can = (j: WaitingJob) => !caps || (caps.includes(this.workerKind(j)) && (!j.request.lipSync || caps.includes('latentsync')));
    const mine = (await this.waitingJobs()).filter(j => !isHosted(j) && (anyUser || j.userId === pod.assignedUserId) && !j.blocked
      && (anyUser || gpuCanRun(this.ctx.config, pod.gpuType, this.workerKind(j))) && can(j));
    for (const j of mine) {
      const c = await this.claim(j.id, pod.id);
      if (c) return c;
    }
    return null;
  }
  async claim(jobId: string, podId: string) {
    const now = Date.now();
    const [u] = await this.ctx.db.update(jobs).set({ gpuState: 'claimed', podId, claimedAt: now, lastProgressAt: now })
      .where(and(eq(jobs.id, jobId), eq(jobs.gpuState, 'pending'), eq(jobs.state, 'running'), isNull(jobs.blocked))).returning();
    if (!u) return null;
    this.queueInfo.delete(u.id);
    this.lineInfo.delete(u.id);
    const p = isSuite(u) ? { progress: 0, phase: 'Starting' } : u.kind === 'render' ? P.progressAt(u.request, 0) : { phase: 'Getting ready' };
    const [v] = await this.ctx.db.update(jobs).set({ ...p, blocked: null }).where(eq(jobs.id, u.id)).returning();
    this.emitJob(v!);
    if (v!.kind === 'lora-train') await this.ctx.lora.onProgress(v!, 0);
    return v!;
  }
  workerKind(j: Pick<JobRow, 'kind' | 'request'>): 'h3' | 'viggle' | 'lora-train' | 'upscale' { return j.kind === 'lora-train' ? 'lora-train' : j.request.engine === 'viggle' ? 'viggle' : j.request.engine === 'upscale' ? 'upscale' : 'h3'; }

  /** Progress for a claimed job. Returns false if the job is no longer running (deleted or failed): the GPU should stop. */
  async progress(jobId: string, fields: { progress: number; take?: number; step?: number; totalSteps?: number; phase?: string; secondsLeft?: number }) {
    // Only what the job event shows comes back (not outputs or the run state in stats): this runs on every progress report.
    const [u] = await this.ctx.db.update(jobs).set({ ...fields, lastProgressAt: Date.now() })
      .where(and(eq(jobs.id, jobId), eq(jobs.state, 'running'), eq(jobs.gpuState, 'claimed'))).returning(jobViewCols);
    if (!u) return false;
    if (u.kind === 'lora-train') await this.ctx.lora.onProgress(u, fields.progress);
    else this.emitJob(u);
    return true;
  }

  /** Finished: create takes, settle the hold to the actual cost. */
  async complete(jobId: string, o: { outputs?: Record<string, unknown>[]; gpuSeconds?: number; costPerHr?: number; simulated?: boolean; stats?: Record<string, unknown> | null;
    /** Hosted engines: the exact cost (Replicate: price × billed seconds) and the ledger line. */
    actualCostUsd?: number; settleNote?: string;
    /** Whether actualCostUsd is MUSE's estimate rather than the vendor's own number (default: worked out below). */ estimated?: boolean }) {
    const now = Date.now();
    const j = await this.get(jobId);
    if (!j || j.state !== 'running') return null;
    const full = o.actualCostUsd != null ? o.actualCostUsd : o.simulated || o.gpuSeconds == null ? j.cost : o.gpuSeconds / 3600 * (o.costPerHr ?? this.ctx.config.GPU_HOURLY_USD);
    // On a warm GPU the "Warm GPU" line already pays the pod's time: only the part after the session ended is charged.
    const actual = await this.ctx.warm.uncoveredCost(j, full, now);
    const outputs = mergeOutputs(j.outputs ?? [], o.outputs ?? []);
    const [u] = await this.ctx.db.update(jobs).set({
      state: 'done', gpuState: 'done', progress: 100, step: j.totalSteps, take: j.kind === 'render' ? (j.request.takes ?? 1) : 1, phase: 'Done', secondsLeft: 0,
      finishedAt: now, gpuSeconds: o.gpuSeconds ?? null, actualCost: actual, outputs, stats: o.stats ?? null,
    }).where(and(eq(jobs.id, jobId), eq(jobs.state, 'running'))).returning();
    if (!u) return null;
    // Metered (the vendor's billed seconds × its price, or our pod's GPU time) unless it fell back to the quote.
    if (u.userId) await this.ctx.money.settle(u.studioId, u.userId, u.id, u.holdTokens, actual, o.settleNote,
      { vendor: await jobVendor(this.ctx, u), estimated: o.estimated ?? (o.actualCostUsd == null && (!!o.simulated || o.gpuSeconds == null)) });
    if (u.kind === 'lora-train') { await this.ctx.lora.onDone(u); this.kick(); return u; }
    const n = u.request.takes ?? 1;
    const [o2] = u.outfitId ? await this.ctx.db.select().from(outfits).where(eq(outfits.id, u.outfitId)) : [];
    const angles = (o2?.angles ?? []).filter(Boolean) as ImageRef[];
    const rows = Array.from({ length: n }, (_, i) => ({
      id: `t_${u.id}_${i + 1}`, studioId: u.studioId, userId: u.userId, kind: 'take' as const, jobId: u.id, modelId: u.modelId, index: i + 1, of: n, title: u.title,
      label: isSuite(u) ? u.request.takeLabel ?? u.request.engineLabel : P.takeLabel(u.request), engineLabel: isSuite(u) ? u.request.engineLabel : P.engineLabel(u.request), cost: (o.actualCostUsd ?? u.cost) / n, seed: u.seed + i, status: 'test' as const,
      thumb: (outputs.find(x => x.name === `take_${i + 1}.mp4`)?.thumb as ImageRef | undefined) ?? (angles.length ? angles[i % angles.length]! : u.thumb), prompt: u.prompt,
      mediaKey: (outputs.find(x => x.name === `take_${i + 1}.mp4`)?.key as string | undefined) ?? null,
      // AI suite (workstream 1): a suite take keeps the Look it is graded with (the Edit suite opens with it applied).
      media: withLook(mediaOf(outputs.find(x => x.name === `take_${i + 1}.mp4`)), isSuite(u) ? (u.request as { look?: unknown }).look : null), createdAt: now,
      draft: u.draft ?? null, // AI suite (workstream 1): "Reuse settings" from the take
    }));
    const inserted = await this.ctx.db.insert(takes).values(rows).returning();
    this.emitJob(u, { takes: inserted.map(t => takeView(t, this.ctx.config.PUBLIC_URL)) });
    if (u.kind === 'render' && !u.hiddenAt) for (const t of inserted) void this.ctx.hub.emit(t.studioId, v => ({ type: 'take', take: takeView(t, this.ctx.config.PUBLIC_URL, v.userId) }));
    this.kick();
    return u;
  }

  /** Failed: the hold goes back in full; the apps get a failed job event and then a balance event. */
  async fail(jobId: string, error: string, retryable = false, errorCode?: string, failure?: ProviderFailure) {
    const j = await this.get(jobId);
    if (!j || j.state !== 'running') return null;
    if (failure) this.ctx.log.warn({ job: jobId, failure }, 'job failed at the provider');
    const [u] = await this.ctx.db.update(jobs).set({
      state: 'failed', gpuState: 'failed', error, retryable, refunded: j.cost, finishedAt: Date.now(), phase: 'Failed',
      ...(errorCode || failure ? { stats: { ...((j.stats as object | null) ?? {}), ...(errorCode ? { errorCode } : {}), ...(failure ? { failure } : {}) } } : {}),
    }).where(and(eq(jobs.id, jobId), eq(jobs.state, 'running'))).returning();
    if (!u) return null;
    this.queueInfo.delete(u.id); this.lineInfo.delete(u.id);
    if (u.kind === 'lora-train') await this.ctx.lora.onFailed(u);
    else this.emitJob(u);
    if (u.userId) await this.ctx.money.release(u.studioId, u.userId, u.id, u.holdTokens, `failed: ${error}`);
    this.kick();
    return u;
  }

  // ------------------------------------------------------------------ dispatcher
  start() {
    if (this.loop) return;
    this.loop = setInterval(() => { if (!this.current && this.due()) void this.tick(); }, this.ctx.config.DISPATCH_MS);
    this.loop.unref?.();
  }
  stop() { if (this.loop) clearInterval(this.loop); this.loop = null; }
  /** Run a tick soon (after a job is queued or a GPU frees up). */
  kick() { this.mode = 'busy'; setImmediate(() => { if (!this.current) void this.tick(); }); }
  /** Whether the timer should run a pass now. Every code path that creates GPU work calls kick(), so when quiet the
   * slow poll is only a safety net. */
  private due() {
    if (this.mode === 'busy') return true;
    const waitMs = this.mode === 'hosted' ? this.ctx.config.HOSTED_POLL_MS : this.ctx.config.IDLE_POLL_SECONDS * 1000;
    return !waitMs || Date.now() - this.lastPassAt >= waitMs;
  }
  /** The dispatcher's polling mode after the last pass (tests, status). */
  pollMode() { return this.mode; }

  /** One dispatcher pass. If a pass is running, waits for it and runs another (so callers see a fresh pass). */
  async tick(now?: number): Promise<void> {
    while (this.current) await this.current.catch(() => {});
    this.current = this.pass(now ?? Date.now());
    try { await this.current; } finally { this.current = null; }
  }

  private async pass(now: number) {
    this.ticking = true;
    try {
      const all = await this.waitingJobs();
      // Replicate jobs have their own line (services/replicateVideo.ts), never on a pod.
      const waiting = all.filter(j => !isHosted(j));
      await this.ctx.replicateVideo.dispatch(all.filter(isRep));
      await this.ctx.suite.runner.dispatch(all.filter(isSuite));
      // Nothing pauses on a provider balance any more (2026-11-04): clear any job an older build paused.
      for (const j of waiting) {
        if (j.blocked) {
          const [u] = await this.ctx.db.update(jobs).set({ blocked: null, phase: WAITING_PHASE }).where(eq(jobs.id, j.id)).returning();
          if (u) { Object.assign(j, u); this.emitJob(u); }
        }
      }
      // The active pods are read once per pass and handed down; whoever may have changed them says so (null: re-read).
      const gpu = this.ctx.gpu;
      let active: PodRow[] | null = gpu.activePods ? await gpu.activePods() : null;
      await this.updateQueueInfo(waiting, active ?? undefined);
      active = (await gpu.dispatch(waiting.filter(j => !j.blocked), now, active ?? undefined)) ?? null;
      active = (await gpu.tick(now, active)) ?? null;
      // A warm GPU session that ends stops its pod.
      if (await this.ctx.warm.tick(now)) active = null;
      const podsUp = gpu.activePods ? (active ?? await gpu.activePods()).length : null;
      const prev = this.mode;
      const hosted = all.length > waiting.length || this.ctx.replicateVideo.busy() || this.ctx.suite.runner.busy();
      this.mode = waiting.length || podsUp !== 0 ? 'busy' : hosted ? 'hosted' : 'quiet';
      if (this.mode !== prev) this.ctx.log.debug({ mode: this.mode }, this.mode === 'quiet' ? 'dispatcher idle: slow polling' : `dispatcher ${this.mode}`);
    } catch (e) {
      this.mode = 'busy';
      this.ctx.log.error({ err: (e as Error).message }, 'dispatcher tick failed');
    } finally {
      this.lastPassAt = Date.now();
      this.ticking = false;
    }
  }

  /** An add-on engine (RunPod) refused to start a pod for lack of credit: fail that user's waiting add-on jobs (refunded). */
  async failForCredit(studioId: string, userId: string | null, kind: string) {
    const waiting = (await this.waitingJobs(studioId)).filter(j => !isHosted(j) && j.userId === userId && this.workerKind(j) === kind);
    for (const j of waiting) await this.fail(j.id, OUT_OF_CREDIT_MESSAGE, true, 'provider_out_of_credit');
    return waiting.length;
  }

  /** The Replicate line's position for a waiting job (services/replicateVideo.ts); a job event goes out when it moves. */
  async setLinePosition(j: WaitingJob, position: number, startsIn: number) {
    const info = { queuePosition: position, startsInSeconds: startsIn, etaSeconds: startsIn + (j.totalSeconds || 0) };
    const prev = this.lineInfo.get(j.id);
    this.lineInfo.set(j.id, info);
    if (prev && prev.queuePosition === position) return;
    const phase = linePhase(position, startsIn);
    const [u] = await this.ctx.db.update(jobs).set({ phase, blocked: null }).where(and(eq(jobs.id, j.id), eq(jobs.gpuState, 'pending'))).returning(jobViewCols);
    if (u) this.emitJob(u);
  }

  /**
   * Queue position and ETA for each waiting job. A user with a pod waits only for their own earlier jobs; a user without
   * one (over MAX_GPUS) waits for the next pod to free up. A job event goes out when a job's position changes.
   */
  private async updateQueueInfo(waiting: WaitingJob[], snapshot?: PodRow[]) {
    if (!waiting.length) { this.queueInfo.clear(); return; } // nothing to place in line (same result as the full pass)
    const active = snapshot ?? await this.ctx.db.select().from(pods).where(inArray(pods.state, ['starting', 'running']));
    const running = await this.ctx.db.select({ id: jobs.id, secondsLeft: jobs.secondsLeft }).from(jobs).where(and(eq(jobs.state, 'running'), eq(jobs.gpuState, 'claimed')));
    const left = new Map(running.map(r => [r.id, r.secondsLeft]));
    const podLeft = (p: typeof active[number]) => (p.currentJobId ? left.get(p.currentJobId) ?? 0 : 0);
    const soonestFree = active.length ? Math.min(...active.map(podLeft)) : 0;
    const perUser = new Map<string, number>(); // seconds of the user's own work ahead
    const podless: string[] = [];              // users waiting for a pod, in order of their oldest job
    const seen = new Set<string>();
    for (const j of waiting) {
      seen.add(j.id);
      const u = j.userId ?? '';
      const pod = active.find(p => p.assignedUserId === u && gpuCanRun(this.ctx.config, p.gpuType, this.workerKind(j)));
      if (!pod && !podless.includes(u)) podless.push(u);
      const base = pod ? podLeft(pod) + (pod.state === 'starting' ? 60 : 0) : soonestFree;
      const ownAhead = perUser.get(u) ?? 0;
      const ownIndex = waiting.filter(w => w.userId === j.userId && fifo(w, j) < 0).length;
      const position = pod ? ownIndex + 1 : podless.indexOf(u) + 1 + ownIndex;
      const startsIn = base + ownAhead;
      perUser.set(u, ownAhead + j.totalSeconds);
      const info = { queuePosition: position, startsInSeconds: startsIn, etaSeconds: startsIn + j.totalSeconds };
      const prev = this.queueInfo.get(j.id);
      this.queueInfo.set(j.id, info);
      if (!prev || prev.queuePosition !== position) {
        if (!j.blocked) {
          const phase = linePhase(position, startsIn);
          const [u2] = await this.ctx.db.update(jobs).set({ phase }).where(and(eq(jobs.id, j.id), eq(jobs.gpuState, 'pending'))).returning(jobViewCols);
          if (u2) this.emitJob(u2);
        } else {
          // Still paused (the clearing update above missed it): the event needs the full row, which the pass doesn't read.
          const full = await this.get(j.id);
          if (full) this.emitJob(full);
        }
      }
    }
    for (const id of this.queueInfo.keys()) if (!seen.has(id)) this.queueInfo.delete(id);
  }
}

const fifo = (a: Pick<JobRow, 'queuedAt' | 'createdAt' | 'id'>, b: Pick<JobRow, 'queuedAt' | 'createdAt' | 'id'>) => (a.queuedAt ?? a.createdAt) - (b.queuedAt ?? b.createdAt) || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** A render reference: its sheet label ("face, front", "outfit, ¾" …), the image and, for an outfit's images, why. */
export type RenderRef = { label: string; image: ImageRef; why?: string };
const SHEET_LABEL: Record<string, string> = { face: 'face, front', 'face ¾': 'face, ¾', 'face profile': 'face, profile' };
/**
 * With an outfit (owner 2026-11-11): ONLY the outfit's images, i.e. its face close-ups and its body angles (an older
 * outfit without face close-ups: her base face front only, plus the angles); never her base face or body. Most important
 * first, cut to `max`.
 */
function outfitRenderRefs(m: typeof models.$inferSelect, o: typeof outfits.$inferSelect, max: number): RenderRef[] {
  const face = m.slots.find(s => s.key === 'face' && s.image && !s.busy)?.image ?? null;
  return outfitRefs(o, face).slice(0, max).map(r => ({ label: SHEET_LABEL[r.label] ?? r.label, image: r.image, ...(r.why ? { why: r.why } : {}) }));
}
const wornOutfit = (o?: typeof outfits.$inferSelect): o is typeof outfits.$inferSelect => !!o?.angles?.some(Boolean);

/** References for a render (≤ 6, in the tested order). */
export function referencesFor(m: typeof models.$inferSelect, o?: typeof outfits.$inferSelect): RenderRef[] {
  if (wornOutfit(o)) return outfitRenderRefs(m, o, 6);
  const slot = (k: string) => m.slots.find(s => s.key === k && s.image && !s.busy)?.image ?? null;
  const out: RenderRef[] = [];
  const push = (label: string, image: ImageRef | null | undefined) => { if (image && out.length < 6) out.push({ label, image }); };
  push('face, front', slot('face'));
  push('face, profile', slot('profile'));
  push('body, front', slot('front')); push('body, ¾', slot('tq')); push('body, back', slot('back'));
  return out;
}

/** References for a Replicate render (≤ 9, fixed order): her locked shots, or with an outfit only the outfit's images. */
export function replicateReferencesFor(m: typeof models.$inferSelect, o?: typeof outfits.$inferSelect): RenderRef[] {
  if (wornOutfit(o)) return outfitRenderRefs(m, o, 9);
  const slot = (k: string) => m.slots.find(s => s.key === k && s.image && !s.busy)?.image ?? null;
  const out: RenderRef[] = [];
  const push = (label: string, image: ImageRef | null | undefined) => { if (image && out.length < 9) out.push({ label, image }); };
  push('face, front', slot('face'));
  push('face, profile', slot('profile'));
  push('body, front', slot('front')); push('body, ¾', slot('tq')); push('body, back', slot('back'));
  return out;
}

/** AI suite (workstream 1): `media.look` = the suite take's Look {id, kind, label, lut} (absent when grading was off). */
function withLook(m: Record<string, unknown> | null, look: unknown) {
  return look && typeof look === 'object' ? { ...(m ?? {}), look } : m;
}

function mediaOf(o?: Record<string, unknown>) {
  if (!o) return null;
  const m: Record<string, unknown> = {};
  for (const k of ['width', 'height', 'fps', 'durationSec', 'bytes', 'sha256', 'contentType']) if (o[k] != null) m[k] = o[k];
  return Object.keys(m).length ? m : null;
}

function mergeOutputs(planned: Record<string, unknown>[], reported: Record<string, unknown>[]) {
  const out = planned.map(p => ({ ...p }));
  for (const r of reported) {
    const i = out.findIndex(p => p.name === r.name);
    if (i >= 0) out[i] = { ...out[i], ...r, key: out[i]!.key }; else out.push({ ...r });
  }
  return out;
}

/** A take as one viewer may see it. Template shots show their full prompt and draws only to the template's owner. */
/** What takeView() reads: every column but the photoshoot layers (never sent to apps). */
export const { layers: _takeLayers, ...takeViewCols } = getTableColumns(takes);
export function takeView(t: Omit<typeof takes.$inferSelect, 'layers'>, publicUrl?: string, viewerId?: string) {
  const shown = shotPromptFor(t, viewerId ?? '');
  return compact({
    id: t.id, kind: t.kind, jobId: t.jobId, index: t.index, of: t.of, title: t.title, label: t.label, engineLabel: t.engineLabel, cost: t.cost,
    seed: t.seed, status: t.status, thumb: t.thumb ?? undefined, prompt: shown.prompt, createdAt: t.createdAt,
    templateId: t.templateId, templateName: t.templateName, shuffleSeed: t.shuffleSeed, variation: shown.variation, refs: t.refs?.length ? t.refs : undefined,
    videoUrl: (t.kind === 'take' || (t.kind as string) === 'edit') && t.mediaKey ? `${publicUrl ?? ''}/uploads/${t.mediaKey}` : undefined,
    durationSec: t.media?.durationSec, width: t.media?.width, height: t.media?.height,
    look: t.kind === 'take' ? t.media?.look : undefined, // AI suite (workstream 1): a suite take's Look
    draft: t.draft ?? undefined, // AI suite (workstream 1): the composer draft it was made with ("Reuse settings")
    // Edited versions (plans/api.md "Video editor"): the source take and the edit list live in `media`.
    ...((t.kind as string) === 'edit' ? { parentTakeId: t.media?.parentTakeId, edits: t.media?.edits, fps: t.media?.fps, ...(t.media?.name ? { name: t.media.name } : {}), ...(t.media?.aiLabel ? { aiLabel: true } : {}) /* Edit suite (workstream 3) */ } : {}),
  }) as Record<string, unknown> & { jobId?: string | null };
}

/** The open chat (x-muse-chat) rides on the job's request, so its result can go back to that chat. */
export function linkChat<R extends { request?: Record<string, any> }>(user: AuthUser, row: R): R {
  return user.chatId && row.request ? { ...row, request: { ...row.request, chatId: user.chatId } } : row;
}
const withoutChat = (r: Record<string, any>) => { if (!r || !('chatId' in r)) return r; const { chatId: _c, ...rest } = r; return rest; };
