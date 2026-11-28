// AI suite routes (workstream 1, plans/api.md "AI suite"). Members never see providers or models; owners do.
import { scopeOf } from '../auth/access.js';
import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../ctx.js';
import { ApiError } from '../errors.js';
import { cameraCatalog } from '../suite/camera.js';
import { feed } from '../suite/feed.js';
import { registerRecreateRoutes } from './recreate.js';
import { addLocationImage, copyLocation, createLocation, deleteLocation, estimateLocationImage, generateLocationImage, getLocation, listLocations, locationView, removeLocationImage, updateLocation } from '../suite/locations.js';
import { createRig, deleteRig, listRigs, patchRig } from '../suite/rigs.js';
import { addToCollection, collectionsOf, createCollection, deleteCollection, getCollection, listCollections, removeFromCollection, renameCollection } from '../suite/collections.js';
import { discardQueued, listQueue, queueEstimate, queueShot, runQueued } from '../suite/queue.js';
import { assistOf } from '../suite/assist.js';
import { SUITE_TOOLS } from '../suite/mcpTools.js';
import * as mcpTools from '../mcp/tools.js';

export async function registerSuiteRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get('/v1/suite/catalog', async req => ctx.suite.catalog(req.user));
  app.get('/v1/suite/camera', async () => cameraCatalog());
  app.get('/v1/suite/targets', async req => ctx.suite.targets(req.user));
  app.post('/v1/suite/camera/compile', async req => ctx.suite.compile(req.user, req.body));
  app.post('/v1/suite/rig-check', async req => ctx.suite.rigCheck(req.user, req.body)); // workstream 3
  app.post('/v1/suite/shots/estimate', async (req, reply) => {
    try { return await ctx.suite.estimate(req.user, req.body); }
    catch (e) { return nothingFits(e, req.user.role === 'owner', reply); }
  });
  app.post('/v1/suite/shots', async (req, reply) => {
    try { return await ctx.suite.create(req.user, req.body); }
    catch (e) { return nothingFits(e, req.user.role === 'owner', reply); }
  });
  // New Swap (beta): the models that edit a video, with support for these toggles, limits and the price for this clip.
  app.post('/v1/suite/remix/models', async req => ctx.suite.remixModels(req.user, req.body));
  app.get('/v1/suite/shots/:id', async req => ctx.suite.shot(req.user, (req.params as { id: string }).id));
  // The studio's locations (composer @location).
  // Places (plans/model-world.md §1): hers (`modelId`) or the studio's. `?modelId=` lists hers first, then the studio's.
  app.get('/v1/suite/locations', async req => listLocations(ctx, req.user, { modelId: typeof (req.query as { modelId?: unknown })?.modelId === 'string' ? (req.query as { modelId: string }).modelId : undefined }));
  app.post('/v1/suite/locations', async req => createLocation(ctx, req.user, req.body));
  app.get('/v1/suite/locations/:id', async req => locationView(await getLocation(ctx, req.user, (req.params as { id: string }).id)));
  app.patch('/v1/suite/locations/:id', async req => updateLocation(ctx, req.user, (req.params as { id: string }).id, req.body));
  app.delete('/v1/suite/locations/:id', async req => deleteLocation(ctx, req.user, (req.params as { id: string }).id));
  app.post('/v1/suite/locations/:id/images', async req => addLocationImage(ctx, req.user, (req.params as { id: string }).id, req.body));
  app.delete('/v1/suite/locations/:id/images/:index', async req => { const p = req.params as { id: string; index: string }; return removeLocationImage(ctx, req.user, p.id, Number(p.index)); });
  app.post('/v1/suite/locations/:id/generate/estimate', async req => estimateLocationImage(ctx, req.user, (req.params as { id: string }).id, req.body));
  app.post('/v1/suite/locations/:id/generate', async req => generateLocationImage(ctx, req.user, (req.params as { id: string }).id, req.body));
  app.post('/v1/suite/locations/:id/copy', async req => copyLocation(ctx, req.user, (req.params as { id: string }).id, req.body));
  // The new Suite (plans/ai-suite-design.md build step 2): saved rigs (each member's own; the owner sees all) and the takes feed.
  app.get('/v1/suite/rigs', async req => listRigs(ctx, req.user));
  app.post('/v1/suite/rigs', async req => createRig(ctx, req.user, req.body));
  app.patch('/v1/suite/rigs/:id', async req => patchRig(ctx, req.user, (req.params as { id: string }).id, req.body));
  app.delete('/v1/suite/rigs/:id', async (req, reply) => { await deleteRig(ctx, req.user, (req.params as { id: string }).id); return reply.status(204).send(); });
  app.get('/v1/suite/feed', async req => feed(ctx, req.user, req.query));
  // The Suite queue (ai-suite-design.md "Refinements" 1): saved shots, run on demand through the normal path.
  const qid = (req: { params: unknown }) => (req.params as { id: string }).id;
  app.get('/v1/suite/queue', async req => listQueue(ctx, req.user, scopeOf(req.user, req.query))); // member privacy: ?scope=mine|all (owner)
  app.post('/v1/suite/queue', async (req, reply) => {
    try { return await queueShot(ctx, req.user, req.body); }
    catch (e) { return nothingFits(e, req.user.role === 'owner', reply); }
  });
  app.post('/v1/suite/queue/:id/estimate', async (req, reply) => {
    try { return await queueEstimate(ctx, req.user, qid(req)); }
    catch (e) { return nothingFits(e, req.user.role === 'owner', reply); }
  });
  app.post('/v1/suite/queue/:id/run', async (req, reply) => {
    try { return await runQueued(ctx, req.user, qid(req), req.body); }
    catch (e) { return nothingFits(e, req.user.role === 'owner', reply); }
  });
  app.delete('/v1/suite/queue/:id', async (req, reply) => { await discardQueued(ctx, req.user, qid(req)); return reply.status(204).send(); });
  // Library collections ("Refinements" 6): the studio's named groups of takes and photos.
  app.get('/v1/library/collections', async req => listCollections(ctx, req.user));
  app.post('/v1/library/collections', async req => createCollection(ctx, req.user, req.body));
  app.get('/v1/library/collections/:id', async req => getCollection(ctx, req.user, qid(req)));
  app.patch('/v1/library/collections/:id', async req => renameCollection(ctx, req.user, qid(req), req.body));
  app.delete('/v1/library/collections/:id', async (req, reply) => { await deleteCollection(ctx, req.user, qid(req)); return reply.status(204).send(); });
  app.post('/v1/library/collections/:id/items', async req => addToCollection(ctx, req.user, qid(req), req.body));
  app.post('/v1/library/collections/:id/items/remove', async req => removeFromCollection(ctx, req.user, qid(req), req.body));
  app.get('/v1/library/takes/:id/collections', async req => collectionsOf(ctx, req.user, qid(req)));
  // Claude in the AI Suite: the shared composer draft, and the owner's yes to Claude's Generate.
  const as = assistOf(ctx);
  app.post('/v1/suite/assist', async req => as.create(req.user, req.body));
  app.get('/v1/suite/assist/:id', async req => as.get(req.user, qid(req)));
  app.patch('/v1/suite/assist/:id', async req => as.patch(req.user, qid(req), req.body));
  app.post('/v1/suite/assist/:id/pending/:pid', async req => as.answer(req.user, qid(req), (req.params as { pid: string }).pid, req.body));
  const register = (mcpTools as { registerMcpTools?: (tools: unknown[]) => void }).registerMcpTools;
  if (register) register(SUITE_TOOLS);
  await registerRecreateRoutes(app, ctx); // Recreate this edit (workstream 1)
  app.get('/v1/suite/settings', { config: { owner: true } }, async req => ctx.suite.settingsView(req.user.studioId));
  app.patch('/v1/suite/settings', { config: { owner: true } }, async req => ctx.suite.updateSettings(req.user, req.body));
}

/** nothing_fits carries per-model reasons and one-click fixes (member-safe), and the ladder steps tried (owner only). */
function nothingFits(e: unknown, owner: boolean, reply: any) {
  if (e instanceof ApiError && e.code === 'nothing_fits') return reply.status(400).send({ error: e.message, code: e.code, ...((e as any).extra ?? {}), ...(owner ? { tried: (e as any).tried } : {}) });
  throw e;
}
