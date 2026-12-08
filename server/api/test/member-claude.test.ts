// Members' Claude in the app on the studio's key (owner 2026-12-08): allowed only while the owner's switch is on AND the
// member has Claude (Anthropic) credit; each turn holds an estimate, then settles to the usage's actual cost (input,
// output, cache reads and writes × the model's list prices). A fake Anthropic client: no API calls, no money.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { ledger, moneyHolds } from '../src/db/schema.js';
import { assistantOf } from '../src/recreate/assistant.js';
import { claudeTurnUsd, MEMBERS_DEFAULT_MODEL } from '../src/claude/models.js';
import { makeApp, people, type Client } from './helpers.js';

describe('members\' Claude on the studio key', () => {
  let a: Awaited<ReturnType<typeof makeApp>>, A: Client, B: Client;
  const calls: any[] = [];
  /** Each step: a reply that uses the cache like a warm conversation (writes on the first step, reads after). */
  let usage = { input_tokens: 1200, output_tokens: 300, cache_creation_input_tokens: 9000, cache_read_input_tokens: 0 };
  let toolSteps = 0;
  beforeAll(async () => {
    a = await makeApp({ ANTHROPIC_API_KEY: 'test-not-a-real-key', BALANCE_MODE: 'simulated' });
    const p = await people(a, 1, { topUp: 100 }); A = p.owner; B = p.members[0]!;
    assistantOf(a.ctx).setClient({ beta: { messages: { stream: (req: any) => {
      calls.push(structuredClone(req));
      const tool = toolSteps > 0;
      if (tool) toolSteps--;
      const content = tool ? [{ type: 'tool_use', id: `tu_${calls.length}`, name: 'where_am_i', input: {} }] : [{ type: 'text', text: 'Done.' }];
      return { on(_e: string, cb: (d: string) => void) { if (!tool) cb('Done.'); return this; },
        finalMessage: async () => ({ content, stop_reason: tool ? 'tool_use' : 'end_turn', usage: { ...usage } }) };
    } } } } as any);
  });
  afterAll(async () => { await a.close(); });

  const turn = (c: Client, chatId: string, text = 'hi') => c.req('POST', `/v1/claude/chats/${chatId}/turn`, { text });

  it('off until the owner allows it; then refused without Claude credit (before Anthropic is called)', async () => {
    const chat = (await B.req('POST', '/v1/claude/chats', {})).body;
    expect((await turn(B, chat.id)).body.code).toBe('members_claude_off');
    expect((await B.req('PATCH', '/v1/claude/settings', { membersEnabled: true })).status).toBe(403);
    const st = (await A.req('PATCH', '/v1/claude/settings', { membersEnabled: true })).body;
    expect(st.membersInApp).toMatchObject({ enabled: true, available: true, model: MEMBERS_DEFAULT_MODEL });
    expect(MEMBERS_DEFAULT_MODEL).toBe('claude-sonnet-5-5');
    // Unassigned credit isn't Claude credit.
    await A.req('POST', '/v1/wallets/transfer', { toUserId: B.id, tokens: 1000 });
    const n = calls.length;
    const r = await turn(B, chat.id);
    expect(r.status).toBe(402);
    expect(r.body).toMatchObject({ code: 'insufficient_vendor_credit', error: 'Not enough Claude (Anthropic) credit · ask the studio owner to add more' });
    expect(calls.length).toBe(n);
    expect((await B.req('GET', '/v1/claude/status')).body.membersInApp).toMatchObject({ enabled: true, creditUsd: 0 });
  });

  it('with credit: runs on the members model with the prompt cached, and settles to the usage\'s actual cost', async () => {
    await A.req('POST', '/v1/wallets/transfer', { toUserId: B.id, tokens: 500, vendor: 'anthropic' }); // $5 of Claude credit
    const chat = (await B.req('POST', '/v1/claude/chats', {})).body;
    toolSteps = 1; // one tool step, then the reply: two API calls
    const before = calls.length;
    const r = await turn(B, chat.id, 'where am I?');
    expect(r.status).toBe(200);
    expect(String(r.body)).toContain('Done.');
    const mine = calls.slice(before);
    expect(mine).toHaveLength(2);
    for (const c of mine) {
      expect(c.model).toBe('claude-sonnet-5-5');
      // Prompt caching: the long, stable system prompt carries a breakpoint, and the request auto-caches the conversation.
      expect(c.system[0].cache_control).toEqual({ type: 'ephemeral' });
      expect(c.cache_control).toEqual({ type: 'ephemeral' });
    }
    // A member's Claude has only the member tools: no settings, warm GPU, sent media, camera or edit sessions.
    const names = mine[0].tools.map((t: any) => t.name);
    for (const owner of ['settings_change', 'warm_gpu_on', 'job_sent_media', 'camera_sessions_list', 'apply_edit_ops']) expect(names).not.toContain(owner);
    expect(names).toContain('suite_feed');
    // Settled to the actual cost: 2 steps × (1200 in, 300 out, 9000 cache writes) at Sonnet 5.5's prices.
    const want = claudeTurnUsd('claude-sonnet-5-5', { inputTokens: 2400, outputTokens: 600, cacheReadTokens: 0, cacheWriteTokens: 18000 });
    expect(want).toBeCloseTo((2400 * 2 + 600 * 10 + 18000 * 2.5) / 1e6, 9);
    const rows = await a.ctx.db.select().from(ledger).where(and(eq(ledger.userId, B.id), eq(ledger.vendor, 'anthropic')));
    const settle = rows.find(x => x.kind === 'settle')!;
    expect(settle.amountUsd).toBeCloseTo(want, 9);
    expect(settle.estimated).toBe(false);
    expect(rows.find(x => x.kind === 'hold')).toBeTruthy();
    expect(await a.ctx.db.select().from(moneyHolds).where(eq(moneyHolds.userId, B.id))).toEqual([]);
    const bal = (await B.req('GET', '/v1/balances')).body.vendors.find((v: any) => v.vendor === 'anthropic');
    expect(bal.spentUsd).toBeCloseTo(want, 6);
    expect(bal.leftUsd).toBeCloseTo(5 - Math.ceil(want * 100) / 100, 6);
  });

  it('cache reads are priced as reads (a warm conversation)', async () => {
    usage = { input_tokens: 200, output_tokens: 100, cache_creation_input_tokens: 400, cache_read_input_tokens: 20_000 };
    const chat = (await B.req('POST', '/v1/claude/chats', {})).body;
    expect((await turn(B, chat.id)).status).toBe(200);
    const rows = await a.ctx.db.select().from(ledger).where(and(eq(ledger.userId, B.id), eq(ledger.vendor, 'anthropic'), eq(ledger.kind, 'settle')));
    expect(rows.at(-1)!.amountUsd).toBeCloseTo((200 * 2 + 100 * 10 + 400 * 2.5 + 20_000 * 0.1) / 1e6, 9);
  });

  it('the owner picks the members model; a daily Claude cap; switching it off refuses again', async () => {
    expect((await A.req('PATCH', '/v1/claude/settings', { membersModel: 'claude-haiku-5-5' })).body.membersInApp.model).toBe('claude-haiku-5-5');
    expect((await A.req('PATCH', '/v1/claude/settings', { membersModel: 'gpt-4' })).status).toBe(400);
    const chat = (await B.req('POST', '/v1/claude/chats', {})).body;
    await B.req('PATCH', `/v1/claude/chats/${chat.id}`, { model: 'claude-fable-5-2' }); // the member's own pick doesn't change what the studio key runs
    const n = calls.length;
    expect((await turn(B, chat.id)).status).toBe(200);
    expect(calls[n].model).toBe('claude-haiku-5-5');
    await A.req('PATCH', '/v1/claude/settings', { membersModel: null });
    // A $0.01 daily cap on Claude: the next turn's hold is over it.
    await A.req('PATCH', `/v1/members/${B.id}/vendors/anthropic`, { capPerDay: 0.01 });
    const capped = await turn(B, chat.id);
    expect(capped.status).toBe(402);
    expect(capped.body.code).toBe('over_vendor_day_limit');
    await A.req('PATCH', `/v1/members/${B.id}/vendors/anthropic`, { capPerDay: null });
    await A.req('PATCH', '/v1/claude/settings', { membersEnabled: false });
    expect((await turn(B, chat.id)).body.code).toBe('members_claude_off');
  });

  it('a turn stops between steps when the member\'s Claude credit runs out', async () => {
    await A.req('PATCH', '/v1/claude/settings', { membersEnabled: true });
    const left = (await B.req('GET', '/v1/balances')).body.vendors.find((v: any) => v.vendor === 'anthropic').leftTokens;
    await A.req('POST', '/v1/wallets/reclaim', { fromUserId: B.id, tokens: left - 20, vendor: 'anthropic' }); // $0.20 left
    usage = { input_tokens: 100_000, output_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }; // $0.21 a step
    toolSteps = 5;
    const chat = (await B.req('POST', '/v1/claude/chats', {})).body;
    const n = calls.length;
    const r = await turn(B, chat.id);
    expect(r.status).toBe(200);
    expect(String(r.body)).toContain('your Claude credit ran out');
    expect(calls.length - n).toBe(1); // stopped after the first step, before calling Anthropic again
    toolSteps = 0;
  });

  it('the owner\'s own in-app turns are recorded as Anthropic spend (they weren\'t before)', async () => {
    await A.req('PATCH', '/v1/claude/settings', { apiFallback: true });
    const chat = (await A.req('POST', '/v1/claude/chats', {})).body;
    expect((await turn(A, chat.id)).status).toBe(200);
    const rows = await a.ctx.db.select().from(ledger).where(and(eq(ledger.userId, A.id), eq(ledger.vendor, 'anthropic')));
    expect(rows.at(-1)).toMatchObject({ kind: 'charge', estimated: false });
    expect(rows.at(-1)!.amountUsd).toBeGreaterThan(0);
  });
});
