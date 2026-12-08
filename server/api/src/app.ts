// Builds the Fastify app and every service. `buildApp` is used by index.ts (production), the test server and vitest.
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { describeConfig, type Config } from './config.js';
import type { AuthUser, Ctx } from './ctx.js';
import { eventGate } from './auth/access.js';
import { VendorBalances } from './money/balances.js';
import { openDb, type DbHandle } from './db/client.js';
import { sameDatabase } from './db/copy.js';
import { ApiError } from './errors.js';
import { EventHub } from './events.js';
import { RunpodApi } from './gpu/runpodApi.js';
import { OffGpu, RunpodGpu, SimulatedGpu } from './gpu/pool.js';
import { ImageService } from './images/service.js';
import { Money } from './money/money.js';
import { bindAppCaller, grantUser } from './claude/appCall.js';
import { permissionsOf } from './claude/permissions.js';
import { uiOf } from './claude/uiControl.js';
import { authenticate, bootstrapOwnerInvite } from './auth/auth.js';
import { JobService } from './services/jobs.js';
import { LoraService } from './services/lora.js';
import { PostScheduler } from './services/posts.js';
import { createStorage } from './storage/index.js';
import { registerRoutes } from './routes/index.js';
import { registerPromptScriptRoutes } from './prompt/scripts/service.js'; // prompt scripts (workstream 4)
import { registerWorkerRoutes } from './routes/worker.js';
import { registerVersionRoutes } from './routes/versions.js';
import { registerCameraRoutes } from './routes/camera.js'; // workstream 2
import { registerEditorAiRoutes } from './routes/editorAi.js'; // Editor v2 (workstream 3)
import { seedDev } from './seed.js';
import { TemplateService } from './templates/service.js';
import { WarmService } from './services/warm.js';
import { schemaState } from './db/client.js';
import { ReplicateClient } from './replicate/client.js';
import { ReplicateVideo } from './services/replicateVideo.js';
import { ImageModels } from './images/steps.js';
import { PromptLibrary } from './prompt/service.js';
import { ToolService } from './services/tools.js';
import { EngineHealth } from './services/engines.js';
import { SuiteService } from './suite/service.js';
import { registerSuiteRoutes } from './routes/suite.js';
import { registerEngineRoutes } from './routes/engines.js'; // WS13: model choice everywhere
import { registerProviderRoutes } from './routes/providers.js'; // WS5: bring your own provider
import { registerImportRoutes } from './routes/imports.js'; // WS12: import a video from a link
import { registerKitRoutes } from './editor/kits.js'; // WS8: edit style kits
import { registerContentRoutes } from './editor/content.js'; // WS8: stickers, SFX, fonts, in-house packs
import { recreateOf } from './recreate/references.js';

declare module 'fastify' {
  interface FastifyRequest { user: AuthUser }
  interface FastifyContextConfig { public?: boolean; owner?: boolean }
}

export type BuildOptions = { db?: DbHandle; fetchFn?: typeof fetch; runpod?: RunpodApi; logger?: boolean; startLoops?: boolean;
  /** Tests: Replicate's backoff without real waiting. */
  replicateTime?: { sleep: (ms: number) => Promise<void>; now: () => number } };
export type App = { app: FastifyInstance; ctx: Ctx; close: () => Promise<void> };

export async function buildApp(config: Config, opts: BuildOptions = {}): Promise<App> {
  const app = Fastify({
    logger: opts.logger === false ? false : {
      level: config.LOG_LEVEL,
      // No secrets in logs: auth headers are redacted and URLs lose their query string (SSE ?token=, presigned signatures).
      redact: { paths: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.token', '*.inviteCode'], censor: '[redacted]' },
      serializers: {
        req: (r: FastifyRequest) => ({ method: r.method, url: r.url.split('?')[0], ip: r.ip }),
      },
    },
    bodyLimit: 1024 * 1024,
    trustProxy: true,
  });

  // DATABASE_URL_UNPOOLED is only a direct route to the SAME database. Left pointing at the old Neon database after a move
  // (plans/db-move-railway.md), it would migrate the wrong database: then it is ignored.
  const unpooled = config.DATABASE_URL_UNPOOLED;
  const migrationUrl = unpooled && sameDatabase(config.DATABASE_URL, unpooled) ? unpooled : undefined;
  if (unpooled && !migrationUrl) app.log.warn('DATABASE_URL_UNPOOLED points at a different database than DATABASE_URL: ignored (you can delete it)');
  const dbh = opts.db ?? await openDb(config.DATABASE_URL, undefined, {
    poolMax: config.DB_POOL_MAX, idleTimeoutMs: config.DB_IDLE_TIMEOUT_MS, connectTimeoutMs: config.DB_CONNECT_TIMEOUT_MS,
    startupRetryMs: config.DB_STARTUP_RETRY_SECONDS * 1000, migrationUrl, log: app.log,
  });
  const hub = new EventHub();
  hub.onError = e => app.log.warn({ err: (e as Error)?.message }, 'live event failed');
  const timers = new Set<NodeJS.Timeout>();
  let recreateSweep: NodeJS.Timeout | null = null; // Recreate retention (workstream 1)
  let boundPort = config.PORT;
  const publicBase = () => (config.PUBLIC_URL ?? `http://localhost:${boundPort}`).replace(/\/$/, '');
  const ctx = {
    config, db: dbh.db, hub, log: app.log, publicBase, timers,
    storage: createStorage(config, publicBase),
    runpod: opts.runpod ?? new RunpodApi(config.RUNPOD_API_KEY, config.RUNPOD_GRAPHQL_URL, opts.fetchFn),
    later: (fn: () => void | Promise<void>, ms: number) => {
      const t = setTimeout(() => { timers.delete(t); void Promise.resolve().then(fn).catch(e => app.log.error({ err: (e as Error).message }, 'timer failed')); }, ms);
      timers.add(t);
      return t;
    },
  } as Ctx;
  hub.gate = eventGate(ctx); // member privacy: a member gets only events about what they may see (auth/access.ts)
  ctx.replicate = new ReplicateClient({ token: config.REPLICATE_API_TOKEN, base: config.REPLICATE_API_URL, fetchFn: opts.fetchFn, log: app.log,
    ...(opts.replicateTime ?? {}) });
  ctx.replicateVideo = new ReplicateVideo(ctx);
  ctx.engines = new EngineHealth(ctx);
  ctx.money = new Money(ctx);
  ctx.imageModels = new ImageModels(ctx, opts.fetchFn);
  ctx.images = new ImageService(ctx, opts.fetchFn);
  ctx.tools = new ToolService(ctx);
  ctx.prompts = new PromptLibrary(ctx);
  ctx.suite = new SuiteService(ctx, opts.fetchFn); // AI suite (workstream 1)
  ctx.vendorBalances = new VendorBalances(ctx, opts.fetchFn); // per-vendor money: live balances (owner)
  ctx.jobs = new JobService(ctx);
  ctx.lora = new LoraService(ctx);
  ctx.posts = new PostScheduler(ctx);
  ctx.templates = new TemplateService(ctx);
  ctx.warm = new WarmService(ctx);
  ctx.boot = { startedAt: Date.now(), build: (process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.KOYEB_GIT_SHA ?? process.env.GIT_SHA ?? '').slice(0, 12) || null,
    migrations: await schemaState(ctx.db) };
  // GPU_MODE=off, or runpod without a RunPod key: MUSE's own GPU is switched off (plans/gpu-off.md). No RunPod call ever.
  const gpuOff = config.GPU_MODE === 'off' || (config.GPU_MODE === 'runpod' && !ctx.runpod.configured);
  ctx.gpu = gpuOff ? new OffGpu(ctx) : config.GPU_MODE === 'runpod' ? new RunpodGpu(ctx, ctx.runpod) : new SimulatedGpu(ctx);
  if (gpuOff) {
    if (config.GPU_MODE === 'runpod') app.log.warn('GPU_MODE=runpod without RUNPOD_API_KEY: MUSE\'s own GPU is off (hosted models only)');
    // GPU jobs left in the line from before are failed with their hold given back; old pods are marked stopped.
    try { ctx.boot.gpuOff = await (ctx.gpu as OffGpu).retire(); } catch (e) { app.log.error({ err: (e as Error).message }, 'retiring GPU work failed'); }
  }

  app.log.info({ config: describeConfig(config) }, 'MUSE API configuration');
  if (config.NODE_ENV === 'production' && config.storage === 'local' && !config.DEV_MODE) {
    app.log.warn('STORAGE IS LOCAL DISK: uploads and renders are lost on every redeploy. Set the R2_* variables.');
  }
  if (config.DEV_SEED) await seedDev(ctx, { onlyIfEmpty: true });
  await bootstrapOwnerInvite(ctx);
  // Starter templates: give each studio with an owner the starters it has never had (once each; deletes stick, studio_seeds).
  try {
    ctx.boot.starters = await ctx.templates.seedAllStarters();
    app.log.info({ ...ctx.boot.starters, migrations: ctx.boot.migrations }, 'starter templates checked');
  } catch (e) {
    ctx.boot.starters = { error: (e as Error).message.slice(0, 200) };
    app.log.error({ err: (e as Error).message }, 'starter templates failed');
  }

  // Empty JSON bodies are fine ({}); bad JSON is a contract error.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const s = (body as string).trim();
    if (!s) return done(null, {});
    try { done(null, JSON.parse(s)); } catch { done(new ApiError(400, 'bad_json', 'Body is not valid JSON'), undefined); }
  });
  await app.register(multipart, { limits: { fileSize: config.DIRECT_UPLOAD_MAX_MB * 1024 * 1024, files: 2, fields: 10, fieldSize: 64 * 1024 } });
  await app.register(rateLimit, {
    global: false,
    errorResponseBuilder: (_req, c) => ({ statusCode: 429, error: `Too many tries · wait ${Math.ceil(c.ttl / 1000)}s`, code: 'rate_limited' }),
  });

  bindAppCaller(ctx, app); // Claude's tools call the routes in-process as the person
  // Auth for everything under /v1 unless the route is public. Owner-only routes say so in their config.
  app.addHook('preHandler', async req => {
    const cfg = req.routeOptions.config;
    if (!req.url.startsWith('/v1/') || cfg?.public) return;
    req.user = grantUser(req) ?? await authenticate(ctx, req); // grantUser: Claude's in-process call as the person (claude/appCall.ts)
    // Results arrive in the chat (owner, 2026-11-11): the app names the Claude chat that is open; a job started now reports to it.
    const chat = req.headers['x-muse-chat'];
    if (typeof chat === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(chat)) req.user = { ...req.user, chatId: chat };
    // The newer Mac app can show file and upload cards (X-Muse-Caps: files); older ones never get asked.
    const caps = req.headers['x-muse-caps'];
    const capList = typeof caps === 'string' ? caps.split(',').map(c => c.trim()) : [];
    if (capList.includes('files')) permissionsOf(ctx).sawApp(req.user.id, capList.includes('acks'), capList.includes('save')); // save: save_to_mac
    // A Mac (URLSession) without any caps: an app too old for file cards. Only then do the tools say "update MUSE".
    else if (!capList.length && /CFNetwork|Darwin/.test(String(req.headers['user-agent'] ?? ''))) permissionsOf(ctx).sawOldMac(req.user.id);
    // …and the newer still can operate its own window for Claude (X-Muse-Caps: ui; claude/uiControl.ts).
    if (capList.includes('ui')) uiOf(ctx).sawApp(req.user.id);
    if (cfg?.owner && req.user.role !== 'owner') throw new ApiError(403, 'owner_only', 'Only the studio owner can do that');
  });

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof ApiError) return reply.status(err.status).send({ error: err.message, code: err.code, ...((err as ApiError & { extra?: Record<string, unknown> }).extra ?? {}) });
    if (err?.name === 'ZodError') return reply.status(400).send({ error: `Invalid request: ${err.issues?.[0]?.path?.join('.') ?? ''} ${err.issues?.[0]?.message ?? ''}`.trim(), code: 'bad_request' });
    if (err?.statusCode === 429) return reply.status(429).send({ error: err.error ?? 'Too many requests', code: 'rate_limited' });
    if (err?.code === 'FST_REQ_FILE_TOO_LARGE' || err?.statusCode === 413) return reply.status(413).send({ error: 'That file is too large · use the presigned upload', code: 'too_large' });
    if (err?.validation || err?.statusCode === 400) return reply.status(400).send({ error: err.message ?? 'Bad request', code: 'bad_request' });
    req.log.error({ err: { message: err?.message, stack: err?.stack } }, 'unhandled error');
    return reply.status(500).send({ error: 'Something went wrong on the server', code: 'server_error' });
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: 'No such endpoint', code: 'not_found' }));

  await registerRoutes(app, ctx);
  await registerPromptScriptRoutes(app, ctx);
  await registerWorkerRoutes(app, ctx);
  await registerVersionRoutes(app, ctx);
  await registerSuiteRoutes(app, ctx); // AI suite (workstream 1)
  await registerEngineRoutes(app, ctx); // WS13: model choice everywhere
  await registerProviderRoutes(app, ctx); // WS5: bring your own provider
  await registerImportRoutes(app, ctx); // WS12: import a video from a link
  await registerKitRoutes(app, ctx); // WS8: edit style kits
  await registerContentRoutes(app, ctx); // WS8: the edit content library
  await registerCameraRoutes(app, ctx); // workstream 2: camera sessions, Direct with Claude, Blender relay, MCP server
  await registerEditorAiRoutes(app, ctx); // Editor v2 (workstream 3)

  app.addHook('onListen', async () => {
    const a = app.server.address();
    if (a && typeof a === 'object') boundPort = a.port;
  });
  if (opts.startLoops !== false) {
    ctx.jobs.start();
    ctx.posts.start();
    // Recreate (workstream 1): expired references lose their video on a timer, not only when someone lists them.
    const sweep = () => { void recreateOf(ctx).sweep(Date.now(), true).catch(e => ctx.log?.warn({ err: String(e) }, 'recreate sweep')); };
    const first = setTimeout(sweep, 60_000); first.unref?.(); timers.add(first);
    // Recreate (workstream 1): analyses a crash or deploy left "analyzing" resume (lite after a crash) or fail with Retry.
    const resume = setTimeout(() => { void recreateOf(ctx).startup().catch(e => ctx.log?.warn({ err: String(e) }, 'recreate resume')); }, 2_000);
    resume.unref?.(); timers.add(resume);
    recreateSweep = setInterval(sweep, 3_600_000);
    recreateSweep.unref?.();
  }

  const close = async () => {
    ctx.jobs.stop();
    ctx.posts.stop();
    if (recreateSweep) clearInterval(recreateSweep);
    for (const t of timers) clearTimeout(t);
    // Suite runs and Character swaps (Replicate / Higgsfield line) step back (jobs stay running, provider request ids
    // saved) and the next instance resumes them: a deploy must never fail or lose a paid provider job.
    (await import('./editor/service.js')).editorAi(ctx).stop(); // Edit helpers on Higgsfield / fal step back too
    await Promise.all([ctx.replicateVideo.stop(), ctx.suite.runner.stop()]);
    await recreateOf(ctx).idle(); // Recreate this edit (workstream 1)
    await (await import('./editor/renders.js')).rendersOf(ctx).idle(); // edit renders (workstream 1)
    await ctx.gpu.shutdown();
    await app.close();
    if (!opts.db) await dbh.close();
  };
  return { app, ctx, close };
}
