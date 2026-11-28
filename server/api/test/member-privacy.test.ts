// Member privacy (owner 2026-11-28): two people in one studio, owner A and member B. B sees only their own work plus the
// models A hands them (with those models' outfits); every other id is a 404 (never 403). A sees everything, with a
// "Mine / Everyone" filter (?scope=mine|all, default mine) on the takes, jobs, Suite feed, queue and posts lists.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clips, jobs, outfits, posts, takes, uploads } from '../src/db/schema.js';
import { suiteLocations } from '../src/suite/schema.js';
import { canSeeModel, eventGate } from '../src/auth/access.js';
import { castOf, lookOf } from '../src/suite/vision.js';
import { characterList } from '../src/mcp/tools.js';
import { seePhotos } from '../src/claude/watch.js';
import type { AuthUser } from '../src/ctx.js';
import { ensureStudio } from '../src/auth/auth.js';
import { demoModel, makeApp, people, sse, until, type Client } from './helpers.js';

describe('member privacy: owner A and member B in one studio', () => {
  let a: Awaited<ReturnType<typeof makeApp>>, base: string, A: Client, B: Client, studioId: string;
  let mA: string, mB: string, oA: string, oB: string;
  let es: Awaited<ReturnType<typeof sse>>;
  const now = Date.now();
  const asUser = (c: Client): AuthUser => ({ id: c.id, studioId, role: c.role as 'owner' | 'member', email: '', studioName: '', sessionId: null });
  const take = (id: string, userId: string | null, modelId: string, extra: Partial<typeof takes.$inferInsert> = {}) => a.ctx.db.insert(takes).values({
    id, studioId, userId, kind: 'take', jobId: null, modelId, index: 1, of: 1, title: `Take ${id}`, label: 'Draft', engineLabel: '', cost: 0.1, seed: 1,
    status: 'test', thumb: { asset: 'face' }, prompt: 'p', mediaKey: `t/${id}.mp4`, media: { durationSec: 4, width: 720, height: 1280 }, createdAt: now - 1000, ...extra });
  const job = (id: string, userId: string, modelId: string) => a.ctx.db.insert(jobs).values({
    id, studioId, userId, kind: 'render', title: `Job ${id}`, modelId, modelName: 'x', request: { engine: 'replicate' }, state: 'failed', cost: 0.2, seed: 1,
    error: 'nope', createdAt: now - 500, finishedAt: now - 400 });
  const outfit = (id: string, modelId: string, by: string) => a.ctx.db.insert(outfits).values({
    id, studioId, modelId, name: `Outfit ${id}`, mode: 'own', angles: [{ asset: 'g_front' }, null, null, null], state: 'ready', createdBy: by, createdAt: now });

  beforeAll(async () => {
    a = await makeApp({ DEV_MODE: 'true', BALANCE_MODE: 'simulated', SUITE_MODE: 'mock' });
    await a.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(a.app.server.address() as any).port}`;
    const p = await people(a, 1); A = p.owner; B = p.members[0]!;
    studioId = (await ensureStudio(a.ctx)).id;
    mA = (await demoModel(A, { share: false })).id; // the owner's model, not handed to anyone
    mB = (await demoModel(B)).id; // the member's own model
    oA = 'o_ownerset'; oB = 'o_memberset';
    await outfit(oA, mA, A.id); await outfit(oB, mB, B.id);
    await take('t_owner', A.id, mA); await take('t_member', B.id, mB); await take('t_legacy', null, mA);
    await job('j_owner', A.id, mA); await job('j_member', B.id, mB);
    es = await sse(base, B.token);
  });
  afterAll(async () => { await es.stop(); await a.close(); });

  it('models: B lists only their own; the owner lists every model with who it is handed to', async () => {
    expect(studioId).toMatch(/^st_/);
    const bm = (await B.req('GET', '/v1/models')).body as { id: string }[];
    expect(bm.map(m => m.id)).toEqual([mB]);
    const am = (await A.req('GET', '/v1/models')).body as { id: string; memberIds: string[]; createdBy: string }[];
    expect(am.map(m => m.id).sort()).toEqual([mA, mB].sort());
    expect(am.find(m => m.id === mA)).toMatchObject({ memberIds: [], createdBy: A.id });
  });

  it('models: B cannot read, change, delete or use the owner\'s model by id (404, not 403)', async () => {
    for (const [m, u, body] of [
      ['PATCH', `/v1/models/${mA}`, { name: 'Mine now' }], ['DELETE', `/v1/models/${mA}`, undefined],
      ['PUT', `/v1/models/${mA}/slots/face`, { image: { asset: 'face' } }], ['POST', `/v1/models/${mA}/fill-angles`, { dryRun: true }],
      ['POST', `/v1/models/${mA}/slots/face/retake`, { dryRun: true }], ['GET', `/v1/models/${mA}/lora`, undefined],
      ['GET', `/v1/models/${mA}/accounts`, undefined], ['GET', `/v1/models/${mA}/sheet-versions`, undefined],
      ['POST', `/v1/models/${mA}/enhance/estimate`, {}], ['POST', '/v1/shoots/preview', { modelId: mA, scene: 'beach' }],
      ['POST', '/v1/outfits', { modelId: mA, name: 'Sneaky', mode: 'describe', description: 'red dress', dryRun: true }],
      ['POST', '/v1/suite/shots/estimate', { modelId: mA, prompt: 'She waves.', duration: 6, quality: 'draft' }],
      ['POST', '/v1/jobs', { modelId: mA, clipId: 'c_none', engine: 'replicate' }],
    ] as const) {
      const r = await B.req(m, u, body);
      expect([r.status, u]).toEqual([404, u]);
    }
    // The owner's own Members endpoints are owner-only.
    expect((await B.req('GET', `/v1/models/${mA}/members`)).status).toBe(403);
    expect((await B.req('PUT', `/v1/models/${mA}/members`, { userIds: [B.id] })).status).toBe(403);
    expect(await canSeeModel(a.ctx, asUser(B), mA)).toBe(false);
  });

  it('outfits follow their model: B sees only their model\'s, and A\'s outfit is a 404', async () => {
    const bo = (await B.req('GET', '/v1/outfits')).body as { id: string }[];
    expect(bo.map(o => o.id)).toEqual([oB]);
    for (const [m, u, body] of [['PATCH', `/v1/outfits/${oA}`, { name: 'x' }], ['DELETE', `/v1/outfits/${oA}`, undefined], ['POST', `/v1/outfits/${oA}/save`, {}],
      ['POST', `/v1/outfits/${oA}/fill`, { dryRun: true }], ['POST', `/v1/outfits/${oA}/redo`, { angle: 'tq', dryRun: true }]] as const)
      expect([(await B.req(m, u, body)).status, u]).toEqual([404, u]);
    // Her own model with the owner's outfit: still "Outfit not found".
    const r = await B.req('POST', '/v1/shoots/preview', { modelId: mB, outfitId: oA, scene: 'beach' });
    expect(r.status).toBe(404);
    expect(r.body.error).toMatch(/Outfit not found/);
    expect(((await A.req('GET', '/v1/outfits')).body as { id: string }[]).map(o => o.id).sort()).toEqual([oA, oB].sort());
  });

  it('takes: B gets their own; the owner gets "Mine" by default and everyone\'s with scope=all', async () => {
    const ids = async (c: Client, q = '') => ((await c.req('GET', `/v1/takes${q}`)).body as { id: string }[]).map(t => t.id).sort();
    expect(await ids(B)).toEqual(['t_member']);
    expect(await ids(B, '?scope=all')).toEqual(['t_member']); // a member can't widen it
    expect(await ids(A)).toEqual(['t_legacy', 't_owner']);
    expect(await ids(A, '?scope=mine')).toEqual(['t_legacy', 't_owner']);
    expect(await ids(A, '?scope=all')).toEqual(['t_legacy', 't_member', 't_owner']);
    expect((await A.req('GET', '/v1/takes?scope=everyone')).status).toBe(400);
    for (const [m, u, body] of [['PATCH', '/v1/takes/t_owner', { status: 'final' }], ['DELETE', '/v1/takes/t_owner', undefined],
      ['POST', '/v1/takes/t_owner/upscale', { size: '1080p', dryRun: true }], ['POST', '/v1/clips/from-take', { takeId: 't_owner' }],
      ['GET', '/v1/library/takes/t_owner/collections', undefined], ['GET', '/v1/takes/t_owner/versions', undefined]] as const)
      expect([(await B.req(m, u, body)).status, u]).toEqual([404, u]);
    // The owner can still act on a member's take.
    expect((await A.req('PATCH', '/v1/takes/t_member', { status: 'final' })).status).toBe(200);
    expect((await B.req('PATCH', '/v1/takes/t_member', { status: 'test' })).status).toBe(200);
  });

  it('jobs (the Queue): B lists and opens only their own; the owner filters Mine / Everyone', async () => {
    const ids = async (c: Client, q = '') => ((await c.req('GET', `/v1/jobs${q}`)).body as { id: string }[]).map(j => j.id).sort();
    expect(await ids(B)).toEqual(['j_member']);
    expect(await ids(A)).toEqual(['j_owner']);
    expect(await ids(A, '?scope=all')).toEqual(['j_member', 'j_owner']);
    expect((await B.req('GET', '/v1/jobs/j_owner')).status).toBe(404);
    expect((await B.req('DELETE', '/v1/jobs/j_owner')).status).toBe(404);
    expect((await B.req('GET', '/v1/suite/shots/j_owner')).status).toBe(404);
    expect((await B.req('POST', '/v1/jobs/clear-failed', { ids: ['j_owner'] })).body.cleared).toBe(0);
    expect((await A.req('GET', '/v1/jobs/j_member')).status).toBe(200);
  });

  it('the Suite feed: B\'s own items only; the owner Mine by default, Everyone with scope=all', async () => {
    const ids = async (c: Client, q = '') => ((await c.req('GET', `/v1/suite/feed${q}`)).body.items as { id: string }[]).map(i => i.id).sort();
    expect(await ids(B)).toEqual(['j_member', 't_member']);
    expect(await ids(B, '?scope=all')).toEqual(['j_member', 't_member']);
    expect(await ids(A)).toEqual(['j_owner', 't_legacy', 't_owner']);
    expect(await ids(A, '?scope=all')).toEqual(['j_member', 'j_owner', 't_legacy', 't_member', 't_owner']);
  });

  it('Library collections: B sees only their own and cannot add the owner\'s takes', async () => {
    const c = (await A.req('POST', '/v1/library/collections', { name: 'Owner picks', takeIds: ['t_owner', 't_member'] })).body;
    expect(c.count).toBe(2);
    expect((await B.req('GET', '/v1/library/collections')).body).toEqual([]);
    expect((await B.req('GET', `/v1/library/collections/${c.id}`)).status).toBe(404);
    expect((await B.req('PATCH', `/v1/library/collections/${c.id}`, { name: 'x' })).status).toBe(404);
    expect((await B.req('POST', '/v1/library/collections', { name: 'Steal', takeIds: ['t_owner'] })).status).toBe(400);
    const mine = (await B.req('POST', '/v1/library/collections', { name: 'Mine', takeIds: ['t_member'] })).body;
    expect(mine.count).toBe(1);
    expect(((await A.req('GET', '/v1/library/collections')).body as { id: string }[]).map(x => x.id).sort()).toEqual([c.id, mine.id].sort());
    expect((await B.req('GET', `/v1/suite/feed?collection=${c.id}`)).status).toBe(400);
  });

  it('posts, clips, places and uploads: someone else\'s are not there', async () => {
    await a.ctx.db.insert(posts).values([
      { id: 'p_owner', studioId, userId: A.id, modelId: mA, takeId: 't_owner', title: 'o', platforms: ['tiktok'], when: 'now', dueAt: now, state: 'posted', createdAt: now },
      { id: 'p_member', studioId, userId: B.id, modelId: mB, takeId: 't_member', title: 'm', platforms: ['tiktok'], when: 'now', dueAt: now, state: 'posted', createdAt: now }]);
    expect(((await B.req('GET', '/v1/posts')).body as { id: string }[]).map(p => p.id)).toEqual(['p_member']);
    expect(((await A.req('GET', '/v1/posts')).body as { id: string }[]).map(p => p.id)).toEqual(['p_owner']);
    expect(((await A.req('GET', '/v1/posts?scope=all')).body as { id: string }[]).map(p => p.id).sort()).toEqual(['p_member', 'p_owner']);
    expect((await B.req('DELETE', '/v1/posts/p_owner')).status).toBe(404);
    expect((await B.req('POST', '/v1/posts', { modelId: mA, takeId: 't_member', platforms: ['tiktok'] })).status).toBe(404);
    expect((await B.req('POST', '/v1/posts', { modelId: mB, takeId: 't_owner', platforms: ['tiktok'] })).status).toBe(404);

    await a.ctx.db.insert(clips).values({ id: 'clip_owner', studioId, name: 'Dance', durationSec: 5, width: 720, height: 1280, fps: 30, meta: {}, checks: [], storageKey: 'c/x.mp4', createdBy: A.id, createdAt: now });
    expect((await B.req('GET', '/v1/clips/clip_owner')).status).toBe(404);
    expect((await A.req('GET', '/v1/clips/clip_owner')).status).toBe(200);

    await a.ctx.db.insert(suiteLocations).values([
      { id: 'loc_studio', studioId, name: 'Rooftop', image: { asset: 'g_front' }, modelId: null, tag: 'rooftop', description: '', images: [{ image: { asset: 'g_front' } }] as never, cover: 0, createdBy: A.id, createdAt: now, updatedAt: now },
      { id: 'loc_hers', studioId, name: 'Her café', image: {}, modelId: mA, tag: 'cafe', description: '', images: [] as never, cover: 0, createdBy: A.id, createdAt: now, updatedAt: now }]);
    expect((await B.req('GET', '/v1/suite/locations')).body).toEqual([]);
    expect((await B.req('GET', '/v1/suite/locations/loc_studio')).status).toBe(404);
    expect((await B.req('DELETE', '/v1/suite/locations/loc_hers')).status).toBe(404);
    expect(((await A.req('GET', '/v1/suite/locations')).body as unknown[]).length).toBe(2);

    await a.ctx.db.insert(uploads).values({ id: 'up_owner', studioId, kind: 'image', storageKey: 'u/owner.jpg', contentType: 'image/jpeg', state: 'pending', createdBy: A.id, createdAt: now });
    expect((await B.req('POST', '/v1/uploads/up_owner/confirm', {})).status).toBe(404);
    expect((await B.req('GET', '/v1/editor/uploads/up_owner')).status).toBe(404);
  });

  it('Claude\'s tools see only what B may see (cast, look, character list, photos)', async () => {
    const b = asUser(B);
    expect((await castOf(a.ctx, b)).cast.map(c => c.id)).toEqual([mB]);
    expect(JSON.stringify(await castOf(a.ctx, b))).not.toContain(mA);
    expect((await lookOf(a.ctx, b, { modelId: mA, outfitId: oA })).meta).toEqual({ model: { id: mA, missing: true }, outfit: { id: oA, missing: true } });
    expect((await characterList(a.ctx, b)).map(c => c.id)).toEqual([mB]);
    await expect(seePhotos(a.ctx, b, ['t_owner'])).rejects.toThrow(/not found/);
    // The in-app tools call the routes as the person: their lists are B's own.
    const { appCall } = await import('../src/claude/appCall.js');
    expect(((await appCall(a.ctx, b, 'GET', '/v1/takes?scope=all')) as { id: string }[]).map(t => t.id)).toEqual(['t_member']);
    expect(((await appCall(a.ctx, b, 'GET', '/v1/jobs?scope=all')) as { id: string }[]).map(t => t.id)).toEqual(['j_member']);
  });

  it('live events: B gets nothing about the owner\'s model, outfit, take or job', async () => {
    const n = es.events.length;
    expect((await A.req('PATCH', `/v1/models/${mA}`, { name: 'Owner only' })).status).toBe(200);
    expect((await A.req('PATCH', `/v1/outfits/${oA}`, { name: 'Owner set' })).status).toBe(200);
    expect((await A.req('PATCH', '/v1/takes/t_owner', { status: 'final' })).status).toBe(200);
    expect((await A.req('DELETE', '/v1/jobs/j_owner')).status).toBe(204);
    // B's own change does arrive (and after the owner's ones, so those had their chance).
    expect((await B.req('PATCH', '/v1/takes/t_member', { status: 'final' })).status).toBe(200);
    await until(() => es.events.slice(n).some(e => e.type === 'take' && e.take?.id === 't_member'));
    const got = JSON.stringify(es.events.slice(n));
    for (const bad of [mA, oA, 't_owner', 'j_owner', 'Owner only']) expect(got).not.toContain(bad);
    // The gate itself: unknown or deleted ids are not sent to a member; owners get everything.
    const gate = eventGate(a.ctx);
    const v = { userId: B.id, studioId, role: 'member' as const };
    expect(await gate(v, { type: 'take', op: 'delete', id: 't_gone' })).toBe(false);
    expect(await gate(v, { type: 'job', job: { id: 'j_member', userId: B.id } })).toBe(true);
    expect(await gate({ ...v, userId: A.id, role: 'owner' }, { type: 'model', model: { id: mB } })).toBe(true);
  });

  it('handing over a model: B sees and shoots with it (and its outfits); B\'s takes stay theirs; A keeps full access', async () => {
    const n = es.events.length;
    expect((await A.req('PUT', `/v1/models/${mA}/members`, { userIds: [B.id, 'u_nobody'] })).status).toBe(400); // only members
    expect((await A.req('PUT', `/v1/models/${mA}/members`, { userIds: [A.id] })).status).toBe(400); // an owner already sees it
    const r = await A.req('PUT', `/v1/models/${mA}/members`, { userIds: [B.id] });
    expect(r.body).toEqual({ modelId: mA, userIds: [B.id] });
    expect((await A.req('GET', `/v1/models/${mA}/members`)).body).toEqual({ modelId: mA, userIds: [B.id] });
    // Live: B gets her and her outfit.
    await until(() => es.events.slice(n).some(e => e.type === 'model' && e.model?.id === mA));
    await until(() => es.events.slice(n).some(e => e.type === 'outfit' && e.outfit?.id === oA));
    expect(((await B.req('GET', '/v1/models')).body as { id: string }[]).map(m => m.id).sort()).toEqual([mA, mB].sort());
    expect(((await B.req('GET', '/v1/outfits')).body as { id: string }[]).map(o => o.id).sort()).toEqual([oA, oB].sort());
    // Members list: what each member was handed.
    const members = (await A.req('GET', '/v1/members')).body as { id: string; assignedModels?: { id: string; name: string }[] }[];
    expect(members.find(m => m.id === B.id)?.assignedModels).toEqual([{ id: mA, name: 'Owner only' }]);
    expect(members.find(m => m.id === A.id)?.assignedModels).toBeUndefined();
    expect(((await A.req('GET', '/v1/models')).body as { id: string; memberIds: string[] }[]).find(m => m.id === mA)?.memberIds).toEqual([B.id]);
    // Shared use: B shoots with her and works on her as any member could before; deleting, archiving and her body slot
    // stay the owner's (or her maker's).
    expect((await B.req('POST', '/v1/shoots/preview', { modelId: mA, outfitId: oA, scene: 'beach' })).status).toBe(200);
    expect((await B.req('POST', '/v1/suite/shots/estimate', { modelId: mA, prompt: 'She waves.', duration: 6, quality: 'draft' })).status).toBe(200);
    expect((await B.req('GET', `/v1/models/${mA}/lora`)).status).toBe(200);
    expect((await B.req('POST', `/v1/models/${mA}/fill-angles`, { dryRun: true })).status).toBe(200);
    expect((await B.req('DELETE', `/v1/models/${mA}`)).status).toBe(403);
    expect((await B.req('POST', `/v1/models/${mA}/archive`)).status).toBe(403);
    expect((await B.req('PATCH', `/v1/models/${mA}`, { identityBodySlot: 'side' })).status).toBe(403);
    // B makes an outfit on her: it belongs to the model (A and B both see it); B may rename it, A too.
    await outfit('o_byB', mA, B.id);
    expect(((await A.req('GET', '/v1/outfits')).body as { id: string }[]).some(o => o.id === 'o_byB')).toBe(true);
    expect((await B.req('PATCH', '/v1/outfits/o_byB', { name: 'B set' })).status).toBe(200);
    expect((await B.req('PATCH', `/v1/outfits/${oA}`, { name: 'x' })).status).toBe(403); // A's outfit: B uses it, can't change it
    // The owner's takes of her are still the owner's.
    expect(((await B.req('GET', '/v1/takes')).body as { id: string }[]).map(t => t.id)).toEqual(['t_member']);
    // Per-member form: PUT /v1/members/:id/models replaces B's list (her own model mB stays B's regardless).
    const mv = (await A.req('PUT', `/v1/members/${B.id}/models`, { modelIds: [] })).body;
    expect(mv.assignedModels).toEqual([]);
    expect(((await B.req('GET', '/v1/models')).body as { id: string }[]).map(m => m.id)).toEqual([mB]);
    expect((await B.req('POST', '/v1/shoots/preview', { modelId: mA, scene: 'beach' })).status).toBe(404);
    await until(() => es.events.slice(n).some(e => e.type === 'model' && e.op === 'delete' && e.id === mA));
    expect((await A.req('PUT', `/v1/members/${B.id}/models`, { modelIds: [mA] })).body.assignedModels).toEqual([{ id: mA, name: 'Owner only' }]);
    expect((await A.req('PUT', `/v1/members/${A.id}/models`, { modelIds: [mA] })).status).toBe(400);
    expect((await A.req('PUT', `/v1/members/${B.id}/models`, { modelIds: ['m_nope'] })).status).toBe(400);
    expect((await B.req('PUT', `/v1/members/${B.id}/models`, { modelIds: [mA] })).status).toBe(403);
  });

  it('money stays as it was: B\'s wallet works; the ledger is the owner\'s', async () => {
    expect((await B.req('GET', '/v1/wallet')).status).toBe(200);
    expect((await B.req('GET', '/v1/balance')).status).toBe(200);
    expect((await B.req('GET', '/v1/ledger')).status).toBe(403);
    expect((await B.req('GET', '/v1/members')).status).toBe(403);
    expect((await A.req('GET', '/v1/ledger')).status).toBe(200);
  });

  it('the owner deleting a handed-over model tells B (and the assignment goes with her)', async () => {
    const n = es.events.length;
    expect((await A.req('DELETE', `/v1/models/${mA}`)).status).toBe(204);
    await until(() => es.events.slice(n).some(e => e.type === 'model' && e.op === 'delete' && e.id === mA));
    const members = (await A.req('GET', '/v1/members')).body as { id: string; assignedModels?: unknown[] }[];
    expect(members.find(m => m.id === B.id)?.assignedModels).toEqual([]);
  });
});
