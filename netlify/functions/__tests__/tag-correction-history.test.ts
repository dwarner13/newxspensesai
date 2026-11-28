/**
 * Authoritative correction history (owner "TAG APPROVAL RECONCILIATION", 2026-11-27): customer drawer
 * edits are recorded first (no change without its record; voided when not applied), and
 * tag-correction-history returns each transaction's history (who, previous → new, receipt), owner-
 * scoped, never voided records, never an empty answer on a read failure. Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
const db: Record<string, Row[]> = {};
const faults = { txUpdate: false, assistantInsert: false, uniqueOnClaim: false, activityLog: false, historyRead: false };
let txUpdateCalls = 0;
const get = (row: Row, col: string) => (col.includes('->>') ? (row[col.split('->>')[0]] || {})[col.split('->>')[1]] : row[col]);

function builder(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let op: 'select' | 'insert' | 'update' | 'upsert' = 'select';
  let payload: Row | null = null;
  let onConflict: string[] = [];
  let order: { col: string; asc: boolean } | null = null;
  let lim = Infinity;
  let rng: [number, number] | null = null;
  let head = false;
  const rows = () => (db[table] ||= []);
  const matches = () => rows().filter(r => filters.every(f => f(r)));
  const run = () => {
    if (op === 'insert' && Array.isArray(payload)) {
      if (table === 'tag_activity_log' && faults.activityLog) return { data: null, error: { message: 'log down' } };
      const inserted = (payload as unknown as Row[]).map(one => ({ id: `${table}-${rows().length + 1}`, ...one })).map(r => { rows().push(r); return r; });
      return { data: inserted, error: null };
    }
    if (op === 'insert') {
      if (table === 'tag_activity_log' && faults.activityLog) return { data: null, error: { message: 'log down' } };
      if (table === 'chat_messages' && faults.uniqueOnClaim && payload!.role === 'user' && payload!.client_message_id) return { data: null, error: { code: '23505', message: 'duplicate key' } };
      if (table === 'chat_messages' && faults.assistantInsert && payload!.role === 'assistant') return { data: null, error: { code: '500', message: 'down' } };
      if (table === 'chat_sessions' && rows().some(r => r.id === payload!.id)) return { data: null, error: { code: '23505', message: 'duplicate' } };
      const row = { id: payload!.id ?? `${table}-${rows().length + 1}`, created_at: new Date(Date.now() + rows().length).toISOString(), ...payload };
      rows().push(row);
      return { data: row, error: null };
    }
    if (op === 'update') {
      if (table === 'transactions') { txUpdateCalls++; if (faults.txUpdate) return { data: null, error: { message: 'tx update failed' } }; }
      const m = matches(); m.forEach(r => Object.assign(r, payload)); return { data: m, error: null };
    }
    if (op === 'upsert') {
      const existing = rows().find(r => onConflict.every(c => r[c] === payload![c]));
      if (existing) Object.assign(existing, payload); else rows().push({ ...payload });
      return { data: null, error: null };
    }
    if (table === 'tag_activity_log' && faults.historyRead) return { data: null, error: { message: 'down' }, count: null };
    let m = matches();
    if (order) m = [...m].sort((a, b) => (order!.asc ? 1 : -1) * String(a[order!.col]).localeCompare(String(b[order!.col])));
    const count = m.length;
    if (rng) m = m.slice(rng[0], rng[1] + 1);
    return { data: head ? null : m.slice(0, lim), error: null, count };
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const b: any = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    select: (_c?: string, o?: any) => { if (o?.head) head = true; return b; },
    neq: (c: string, v: unknown) => { filters.push(r => get(r, c) !== v); return b; },
    gte: (c: string, v: string) => { filters.push(r => r[c] != null && r[c] >= v); return b; },
    lte: (c: string, v: string) => { filters.push(r => r[c] != null && r[c] <= v); return b; },
    is: (c: string, v: unknown) => { filters.push(r => (r[c] ?? null) === v); return b; },
    ilike: (c: string, pat: string) => {
      const re = new RegExp('^' + pat.split('%').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
      filters.push(r => re.test(String(r[c] ?? '')));
      return b;
    },
    // Evaluates the clauses the protection filters use (col.is.null, col.not.in.(…), col.in.(…), col.eq.x, and(…)).
    or: (f: string) => {
      const clauses: string[] = [];
      let depth = 0; let cur = '';
      for (const ch of f) {
        if (ch === '(') depth++;
        if (ch === ')') depth--;
        if (ch === ',' && depth === 0) { clauses.push(cur); cur = ''; } else cur += ch;
      }
      if (cur) clauses.push(cur);
      const test = (r: Row, c: string): boolean => {
        if (c.startsWith('and(')) {
          const inner = c.slice(4, -1); const parts: string[] = []; let d = 0; let k = '';
          for (const ch of inner) { if (ch === '(') d++; if (ch === ')') d--; if (ch === ',' && d === 0) { parts.push(k); k = ''; } else k += ch; }
          if (k) parts.push(k);
          return parts.every(x => test(r, x));
        }
        const [col, op2, ...rest] = c.split('.'); const v = rest.join('.');
        if (op2 === 'is') return (r[col] ?? null) === null;
        if (op2 === 'not') { const list = v.replace(/^in\.\(/, '').replace(/\)$/, '').split(','); return !list.includes(String(r[col] ?? '')); }
        if (op2 === 'in') { const list = v.replace(/^\(/, '').replace(/\)$/, '').split(','); return list.includes(String(r[col] ?? '')); }
        if (op2 === 'eq') return String(r[col] ?? '') === v;
        return true;
      };
      filters.push(r => clauses.some(c => test(r, c)));
      return b;
    },
    not: () => b,
    range: (a: number, z: number) => { rng = [a, z]; return b; },
    eq: (c: string, v: unknown) => { filters.push(r => get(r, c) === v); return b; },
    in: (c: string, vs: unknown[]) => { filters.push(r => vs.includes(get(r, c))); return b; },
    order: (col: string, o?: { ascending?: boolean }) => { order = { col, asc: o?.ascending !== false }; return b; },
    limit: (n: number) => { lim = n; return b; },
    insert: (r: Row) => { op = 'insert'; payload = r; return b; },
    update: (p: Row) => { op = 'update'; payload = p; return b; },
    upsert: (p: Row, o?: { onConflict?: string }) => { op = 'upsert'; payload = p; onConflict = (o?.onConflict || '').split(',').filter(Boolean); return b; },
    maybeSingle: async () => { const r = run(); return { data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: r.error }; },
    single: async () => { const r = run(); return { data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: r.error }; },
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
  };
  return b;
}
const fakeClient = { from: (t: string) => builder(t), rpc: () => builder('rpc') };
vi.mock('@supabase/supabase-js', () => ({ createClient: () => fakeClient }));

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const authState = { userId: ALICE as string | null };
vi.mock('../_shared/verifyAuth.js', () => ({
  verifyAuth: async () => (authState.userId ? { userId: authState.userId, error: null } : { userId: null, error: 'unauthorized' }),
}));

process.env.SUPABASE_URL = 'http://localhost';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service';
process.env.CONVERSATION_SIGNING_SECRET = 'test-signing-secret-not-real-0123456789abcdef';

type Res = { statusCode: number; body: string };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function act(body: Record<string, unknown>): Promise<{ res: Res; json: any }> {
  const { handler } = await import('../tag-action');
  const res = await (handler as unknown as (e: unknown, c: unknown) => Promise<Res>)(
    { httpMethod: 'POST', headers: { authorization: 'Bearer test' }, body: JSON.stringify(body) }, {},
  );
  return { res, json: JSON.parse(res.body) };
}
const convo = (customerText: string, clientMessageId: string, extra: Record<string, unknown> = {}) => ({ conversation: { customerText, clientMessageId, ...extra } });


vi.mock('../_shared/supabase.js', () => ({ serverSupabase: () => fakeClient, admin: () => fakeClient, supabaseAdmin: fakeClient }));
vi.mock('../_shared/internalJobAuth.js', () => ({
  authenticateUser: async () => (authState.userId ? { ok: true, principal: { userId: authState.userId } } : { ok: false }),
  claimedUserIdMatches: (claimed: unknown, userId: string) => !claimed || claimed === userId,
}));
vi.mock('../../../src/lib/ai/userActivity.js', () => ({ logUserEvent: async () => undefined, recalcFluency: async () => undefined }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(fn: string, method: string, body: Record<string, unknown> | null, query: Record<string, string> = {}): Promise<{ res: Res; json: any }> {
  const mod = await import(`../${fn}`);
  const res = await (mod.handler as (e: unknown, c: unknown) => Promise<Res>)(
    { httpMethod: method, headers: { authorization: 'Bearer test' }, body: body ? JSON.stringify(body) : '', queryStringParameters: query }, {},
  );
  return { res, json: JSON.parse(res.body) };
}

// Synthetic data only.
const TX = 'eeeeeeee-0000-4000-8000-00000000c001';
const TX2 = 'eeeeeeee-0000-4000-8000-00000000c002';
const r = (id: string, category: string | null, source: string | null, user = ALICE) => ({
  id, user_id: user, merchant_name: 'CORNER COFFEE', merchant: 'CORNER COFFEE', description: 'POS CORNER COFFEE', amount: -4.5, type: 'expense',
  date: '2026-10-02', posted_at: '2026-10-02', category, subcategory: null, category_source: source, import_id: 'imp-hist',
});
const t = (id: string) => db.transactions.find(x => x.id === id)!;
const log = () => db.tag_activity_log ?? [];
const history = async (id: string) => call('tag-correction-history', 'GET', null, { transactionId: id });

beforeEach(() => {
  for (const k of Object.keys(db)) delete db[k];
  Object.assign(faults, { txUpdate: false, assistantInsert: false, uniqueOnClaim: false, activityLog: false });
  txUpdateCalls = 0; authState.userId = ALICE;
  db.transactions = [r(TX, 'Uncategorized', null), r(TX2, 'Food & Dining', 'ai'), r('eeeeeeee-0000-4000-8000-00000000c0b0', 'Travel', null, BOB)];
  for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

describe('Customer drawer edits are recorded first (no change without its record)', () => {
  it('an edit writes one customer record with the value before it, then changes the row', async () => {
    const { res } = await call('tx-update-category', 'POST', { id: TX, category: 'Groceries', applyToVendor: false });
    expect(res.statusCode).toBe(200);
    expect(t(TX)).toMatchObject({ category: 'Groceries', category_source: 'user_edit' });
    expect(log().filter(x => x.change_source === 'user_edit.row').map(x => [x.transaction_id, x.previous_category, x.new_category]))
      .toEqual([[TX, 'Uncategorized', 'Groceries']]);
  });
  it('the record cannot be saved → nothing changes and the customer is told so', async () => {
    faults.activityLog = true;
    const { res, json } = await call('tx-update-category', 'POST', { id: TX, category: 'Groceries', applyToVendor: false });
    expect(res.statusCode).toBe(503);
    expect(json).toMatchObject({ error: 'history_not_saved' });
    expect(json.message).toMatch(/nothing was changed/);
    expect(t(TX).category).toBe('Uncategorized');
    expect(txUpdateCalls).toBe(0);
  });
  it('the update fails after the record → the record is voided (history never claims it)', async () => {
    faults.txUpdate = true;
    const { res } = await call('tx-update-category', 'POST', { id: TX, category: 'Groceries', applyToVendor: false });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(t(TX).category).toBe('Uncategorized');
    expect(log().map(x => x.change_source)).toEqual(['user_edit.row.void']);
  });
});

describe('tag-correction-history returns the authoritative history', () => {
  it("one transaction's history: customer edit, then a confirmed Tag change — in order, with who, previous → new and the receipt", async () => {
    await call('tx-update-category', 'POST', { id: TX2, category: 'Groceries', applyToVendor: false });
    const p = await act({ intent: 'propose_bulk_move', fromCategory: 'Groceries', toCategory: 'Shopping', ...convo('move', 'msg_hist_0001') });
    // The customer's own edit is protected, so a bulk move never touches it…
    expect(p.json.conversation.receipt.state).toBe('failed');
    // …but a row Tag categorised can be moved, and that confirmed change is recorded too.
    db.transactions.push(r('eeeeeeee-0000-4000-8000-00000000c003', 'Groceries', 'ai'));
    const p2 = await act({ intent: 'propose_bulk_move', fromCategory: 'Groceries', toCategory: 'Shopping', ...convo('move', 'msg_hist_0002') });
    await act({ intent: 'commit_proposal', action: p2.json.proposal.action, subject: p2.json.proposal.subject, ...convo('yes', 'msg_hist_0003', { sessionId: p2.json.conversation.sessionId }) });
    const h1 = await history(TX2);
    expect(h1.res.statusCode).toBe(200);
    expect(h1.json.complete).toBe(true);
    expect(h1.json.entries).toEqual([expect.objectContaining({ by: 'customer', action: 'customer_edit', previousCategory: 'Food & Dining', newCategory: 'Groceries' })]);
    const h3 = await history('eeeeeeee-0000-4000-8000-00000000c003');
    expect(h3.json.entries).toEqual([expect.objectContaining({ by: 'tag_confirmed_by_customer', action: 'bulk_move_category', previousCategory: 'Groceries', newCategory: 'Shopping', receiptRef: 'msg_hist_0002' })]);
  });
  it('voided records are never returned', async () => {
    faults.txUpdate = true;
    await call('tx-update-category', 'POST', { id: TX, category: 'Groceries', applyToVendor: false });
    faults.txUpdate = false;
    const h = await history(TX);
    expect(h.json.entries).toEqual([]);
  });
  it("another customer's transaction → 404, nothing returned", async () => {
    const h = await history('eeeeeeee-0000-4000-8000-00000000c0b0');
    expect(h.res.statusCode).toBe(404);
  });
  it('a bad id → 400; a read failure → 503 (never an empty "no history")', async () => {
    expect((await history('not-a-uuid')).res.statusCode).toBe(400);
    faults.historyRead = true;
    const h = await history(TX);
    expect(h.res.statusCode).toBe(503);
  });
});
