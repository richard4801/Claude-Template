// Member privacy (owner 2026-11-28). Who may see and use what inside one studio:
//  - an owner sees everything; lists that hold people's own work (Library, Queue, takes, jobs) take `scope=mine|all`
//    and default to "mine" (the owner's own rows plus legacy rows that never recorded a maker);
//  - a member sees only their own work (rows whose userId/createdBy is them), plus the models the owner hands them
//    (model_members) and the models they made themselves, with those models' outfits;
//  - anything a member may not see answers 404, never 403, so an id can't be probed.
// Every read path asks here; the realtime hub runs `eventGate` on every event a member would get.
import { and, eq, inArray, isNull, or, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { AuthUser, Ctx } from '../ctx.js';
import { clips, jobs, modelMembers, models, outfits, posts, takes, users } from '../db/schema.js';
import { ApiError, badRequest, notFound } from '../errors.js';
import type { ApiEvent, Viewer } from '../events.js';

type Who = Pick<AuthUser, 'id' | 'studioId' | 'role'>;
type Db = Pick<Ctx, 'db'>;
export type Scope = 'mine' | 'all';

export const isOwner = (u: Pick<AuthUser, 'role'>) => u.role === 'owner';

/** `?scope=mine|all`: only an owner can ask for everyone's; a member always gets their own. Default "mine". */
export function scopeOf(u: Pick<AuthUser, 'role'>, query: unknown): Scope {
  const s = (query as { scope?: unknown } | null | undefined)?.scope;
  if (s !== undefined && s !== 'mine' && s !== 'all') throw badRequest('scope: mine or all');
  return isOwner(u) && s === 'all' ? 'all' : 'mine';
}

/**
 * The rows of a list a person sees, by the column that records who made them. Owner + all: every row; owner + mine: their
 * own and rows with no maker on record (older rows); member: their own only.
 */
export function mineWhere(u: Who, col: PgColumn, scope: Scope = 'mine'): SQL | undefined {
  if (isOwner(u)) return scope === 'all' ? undefined : or(eq(col, u.id), isNull(col));
  return eq(col, u.id);
}
/** One row by its maker: an owner may see any; a member only their own. */
export const canSeeRow = (u: Pick<AuthUser, 'id' | 'role'>, maker: string | null | undefined) => isOwner(u) || (!!maker && maker === u.id);
/** The same for a list in memory. */
export const mineFilter = (u: Pick<AuthUser, 'id' | 'role'>, scope: Scope = 'mine') => (maker: string | null | undefined) =>
  isOwner(u) ? scope === 'all' || !maker || maker === u.id : !!maker && maker === u.id;

/** A member's models: the ones handed to them and the ones they made. Null for an owner (every model). */
export async function memberModelIds(ctx: Db, u: Who): Promise<Set<string> | null> {
  if (isOwner(u)) return null;
  const assigned = ctx.db.select({ id: modelMembers.modelId }).from(modelMembers).where(and(eq(modelMembers.userId, u.id), eq(modelMembers.studioId, u.studioId)));
  const rows = await ctx.db.select({ id: models.id }).from(models)
    .where(and(eq(models.studioId, u.studioId), or(eq(models.createdBy, u.id), inArray(models.id, assigned))));
  return new Set(rows.map(r => r.id));
}
/** The models a person sees, as a where-clause on `models` (undefined: every model of the studio). */
export function modelsWhere(ctx: Db, u: Who): SQL | undefined {
  if (isOwner(u)) return undefined;
  const assigned = ctx.db.select({ id: modelMembers.modelId }).from(modelMembers).where(and(eq(modelMembers.userId, u.id), eq(modelMembers.studioId, u.studioId)));
  return or(eq(models.createdBy, u.id), inArray(models.id, assigned));
}
/** Whether this person sees (and may work with) the model. */
export async function canSeeModel(ctx: Db, u: Who, modelId: string | null | undefined): Promise<boolean> {
  if (!modelId) return false;
  const [m] = await ctx.db.select({ id: models.id, createdBy: models.createdBy }).from(models).where(and(eq(models.id, modelId), eq(models.studioId, u.studioId)));
  if (!m) return false;
  if (isOwner(u) || m.createdBy === u.id) return true;
  const [a] = await ctx.db.select({ m: modelMembers.modelId }).from(modelMembers).where(and(eq(modelMembers.modelId, modelId), eq(modelMembers.userId, u.id)));
  return !!a;
}
/** A model the person may see, or 404 ("Model not found"). */
export async function requireModel(ctx: Db, u: Who, modelId: string | null | undefined) {
  if (!(await canSeeModel(ctx, u, modelId))) throw notFound('Model');
}
/** An outfit the person sees (it follows its model), or 404. */
export async function visibleOutfit(ctx: Db, u: Who, id: string) {
  const [o] = await ctx.db.select().from(outfits).where(and(eq(outfits.id, id), eq(outfits.studioId, u.studioId)));
  if (!o || !(await canSeeModel(ctx, u, o.modelId))) throw notFound('Outfit');
  return o;
}
/** A take or photo the person sees, or 404. */
export async function visibleTake(ctx: Db, u: Who, id: string) {
  const [t] = await ctx.db.select().from(takes).where(and(eq(takes.id, id), eq(takes.studioId, u.studioId)));
  if (!t || !canSeeRow(u, t.userId)) throw notFound('Take');
  return t;
}
/** Of `ids`, the takes this person sees (the rest are as if they didn't exist). */
export async function visibleTakeIds(ctx: Db, u: Who, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await ctx.db.select({ id: takes.id, userId: takes.userId }).from(takes).where(and(eq(takes.studioId, u.studioId), inArray(takes.id, [...new Set(ids)])));
  return new Set(rows.filter(r => canSeeRow(u, r.userId)).map(r => r.id));
}

// ------------------------------------------------------------------ model assignment (owner)
/** The members a model is handed to. */
export async function modelMemberIds(ctx: Db, studioId: string, modelId: string) {
  return (await ctx.db.select({ userId: modelMembers.userId }).from(modelMembers).where(and(eq(modelMembers.studioId, studioId), eq(modelMembers.modelId, modelId)))).map(r => r.userId);
}
/** Each member's assigned models, by user id. */
export async function assignmentsByUser(ctx: Db, studioId: string) {
  const rows = await ctx.db.select({ userId: modelMembers.userId, modelId: modelMembers.modelId, name: models.name }).from(modelMembers)
    .innerJoin(models, eq(models.id, modelMembers.modelId)).where(eq(modelMembers.studioId, studioId)).orderBy(models.createdAt);
  const out = new Map<string, { id: string; name: string }[]>();
  for (const r of rows) out.set(r.userId, [...(out.get(r.userId) ?? []), { id: r.modelId, name: r.name }]);
  return out;
}
/** Replaces who a model is handed to. Only members of the studio can be listed. Returns who gained and lost it. */
export async function setModelMembers(ctx: Db, owner: Who, modelId: string, userIds: string[]) {
  const want = [...new Set(userIds)];
  if (want.length) {
    const found = await ctx.db.select({ id: users.id, role: users.role }).from(users).where(and(eq(users.studioId, owner.studioId), inArray(users.id, want)));
    const bad = want.filter(id => !found.some(f => f.id === id && f.role === 'member'));
    if (bad.length) throw badRequest(`userIds: not a member of this studio: ${bad.slice(0, 3).join(', ')}`);
  }
  const before = await modelMemberIds(ctx, owner.studioId, modelId);
  const removed = before.filter(id => !want.includes(id)), added = want.filter(id => !before.includes(id));
  if (removed.length) await ctx.db.delete(modelMembers).where(and(eq(modelMembers.modelId, modelId), inArray(modelMembers.userId, removed)));
  if (added.length) await ctx.db.insert(modelMembers).values(added.map(userId => ({ modelId, userId, studioId: owner.studioId, assignedBy: owner.id, assignedAt: Date.now() }))).onConflictDoNothing();
  return { userIds: want, added, removed };
}

// ------------------------------------------------------------------ live events
/** An event whose emitter already chose its audience: the gate lets it through as is. */
const SCOPED = Symbol('scoped');
export function scoped(ev: ApiEvent): ApiEvent { Object.defineProperty(ev, SCOPED, { value: true, enumerable: false }); return ev; }

/**
 * Whether a member receives a studio-wide event. Owners get everything. Events about a model (and its outfits, LoRA,
 * linked accounts, sheet tools) go to members who see the model; events about a job, take, post or clip go to its maker.
 * An id that no longer exists (a delete) is not sent: emitters that delete pick the audience themselves (`scoped`).
 */
export function eventGate(ctx: Db) {
  return async (v: Viewer, ev: ApiEvent): Promise<boolean> => {
    if (v.role === 'owner' || (ev as { [SCOPED]?: boolean })[SCOPED]) return true;
    const u: Who = { id: v.userId, studioId: v.studioId, role: v.role };
    const e = ev as Record<string, any>;
    const byId = async (table: typeof jobs | typeof takes | typeof posts, id: unknown) => {
      if (typeof id !== 'string') return false;
      const [r] = await ctx.db.select({ userId: table.userId }).from(table).where(and(eq(table.id, id), eq(table.studioId, v.studioId)));
      return !!r && r.userId === v.userId;
    };
    switch (ev.type) {
      case 'model': return canSeeModel(ctx, u, e.model?.id ?? e.id);
      case 'outfit': {
        if (e.outfit?.modelId) return canSeeModel(ctx, u, e.outfit.modelId);
        if (typeof e.id !== 'string') return false;
        const [o] = await ctx.db.select({ modelId: outfits.modelId }).from(outfits).where(eq(outfits.id, e.id));
        return !!o && canSeeModel(ctx, u, o.modelId);
      }
      case 'lora': return canSeeModel(ctx, u, e.lora?.modelId ?? e.modelId);
      case 'account': return canSeeModel(ctx, u, e.modelId);
      case 'tool': return canSeeModel(ctx, u, e.tool?.modelId);
      case 'job': return e.job ? e.job.userId === v.userId : byId(jobs, e.id);
      case 'take': return e.take ? (e.take.userId !== undefined ? e.take.userId === v.userId : byId(takes, e.take.id)) : byId(takes, e.id);
      case 'post': return e.post ? e.post.userId === v.userId : byId(posts, e.id);
      case 'clip': {
        const id = e.clip?.id ?? e.id;
        if (typeof id !== 'string') return false;
        const [c] = await ctx.db.select({ by: clips.createdBy }).from(clips).where(eq(clips.id, id));
        return !!c && c.by === v.userId;
      }
      case 'collection': return e.collection ? e.collection.userId === v.userId : false;
      default: return true;
    }
  };
}
