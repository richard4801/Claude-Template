// Live events for GET /v1/events, scoped per studio, per role and per user (plans/api.md "Live events").
// In-memory: one API instance. A second instance would need Postgres LISTEN/NOTIFY behind the same interface.
export type EventType = 'job' | 'take' | 'balance' | 'wallet' | 'model' | 'outfit' | 'lora' | 'post' | 'gpu' | 'tool' | 'template' | 'clip'
  | 'settings' | 'member' | 'invite' | 'studio' | 'account' | 'prompts'
  | 'camera' | 'blender' | 'claude' /* workstream 2: camera sessions, the Blender relay, Claude chat threads (owners only) */
  | 'editor' /* Editor v2 AI jobs (workstream 3) */
  | 'edit' /* Edit sessions shared with Claude (workstream 3) */
  | 'promptScript' // prompt scripts (workstream 4)
  | 'recreate' // Recreate this edit: references and their recipes (workstream 1)
  | 'collection' | 'queue' // Library collections and the Suite queue (workstream 1)
  | 'suiteAssist' // Claude in the AI Suite: the shared composer draft (workstream 1)
  | 'sentImages' // the images a page's generation sends, as Claude set them (images/sent.ts)
  ;
export type ApiEvent = { type: EventType; [k: string]: unknown };
export type Viewer = { userId: string; studioId: string; role: 'owner' | 'member' };
type Payload = ApiEvent | null | undefined;
/** A fixed event (everyone gets the same line), or a view per viewer (null: this viewer gets nothing). */
export type EventSource = Payload | ((v: Viewer) => Payload | Promise<Payload>);
type Client = Viewer & { send: (line: string) => void; tail: Promise<void>; pending: number };

const line = (ev: ApiEvent) => `data: ${JSON.stringify(ev)}\n\n`;

export class EventHub {
  private clients = new Set<Client>();
  /** Where a failing per-viewer view is reported (set by the app). */
  onError: (e: unknown) => void = () => {};
  /**
   * Member privacy (auth/access.ts eventGate, set by the app): whether a viewer gets an event at all. Runs on every event
   * a member would get, after its view is made; owners always pass.
   */
  gate: ((v: Viewer, ev: ApiEvent) => boolean | Promise<boolean>) | null = null;

  subscribe(studioId: string, userId: string, send: (line: string) => void, role: 'owner' | 'member' = 'member') {
    const c: Client = { studioId, userId, role, send, tail: Promise.resolve(), pending: 0 };
    this.clients.add(c);
    return () => { this.clients.delete(c); };
  }

  /** Everyone in the studio; a function is called once per user (owners and members can get different views). */
  emit(studioId: string, ev: EventSource) { return this.deliver([...this.clients].filter(c => c.studioId === studioId), ev); }
  /** One user (all their devices). */
  emitTo(userId: string, ev: EventSource) { return this.deliver([...this.clients].filter(c => c.userId === userId), ev); }
  /** The studio's owners only (studio balance, top-ups, members, invites, engines). */
  emitOwners(studioId: string, ev: EventSource) {
    return this.deliver([...this.clients].filter(c => c.studioId === studioId && c.role === 'owner'), ev);
  }

  connectedUsers(studioId: string) { return new Set([...this.clients].filter(c => c.studioId === studioId).map(c => c.userId)); }
  get size() { return this.clients.size; }

  /** Keeps each client's events in the order they were emitted, even when a view has to read the database. */
  private deliver(targets: Client[], ev: EventSource): Promise<void> {
    if (!targets.length || ev == null) return Promise.resolve();
    if (typeof ev !== 'function' && this.gate) {
      const fixed = ev;
      return this.deliver(targets, () => fixed);
    }
    if (typeof ev !== 'function') {
      const l = line(ev);
      for (const c of targets) {
        if (!c.pending) { this.safeSend(c, l); continue; }
        c.pending++;
        c.tail = c.tail.then(() => this.safeSend(c, l)).finally(() => { c.pending--; });
      }
      return Promise.all(targets.map(c => c.tail)).then(() => {});
    }
    const perUser = new Map<string, Promise<Payload>>();
    for (const c of targets) {
      let p = perUser.get(c.userId);
      if (!p) {
        const viewer: Viewer = { userId: c.userId, studioId: c.studioId, role: c.role };
        p = Promise.resolve().then(() => ev(viewer))
          .then(async v => (v && this.gate && viewer.role !== 'owner' && !(await this.gate(viewer, v)) ? null : v))
          .catch(e => { this.onError(e); return null; });
        perUser.set(c.userId, p);
      }
      const view = p;
      c.pending++;
      c.tail = c.tail.then(async () => { const v = await view; if (v) this.safeSend(c, line(v)); }).finally(() => { c.pending--; });
    }
    return Promise.all(targets.map(c => c.tail)).then(() => {});
  }
  private safeSend(c: Client, l: string) { try { c.send(l); } catch (e) { this.onError(e); } }
}
