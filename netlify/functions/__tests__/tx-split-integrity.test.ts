/**
 * Owner "ATOMIC CORRECTION HISTORY" (2026-11-28): a transaction split must never silently change the
 * customer's amounts. Record first (no record → no change); a stale or failed original update changes
 * nothing; a failed insert of a split row puts the original back, removes the rows created and voids
 * the record. Synthetic data only.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const ALICE = 'u-alice-split';
type Row = Record<string, unknown>;
const db: Record<string, Row[]> = { transactions: [], tag_activity_log: [] };
const faults = { history: false, update: false, insertAt: -1 };
let inserts = 0; let nextId = 1;

function query(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
  let payload: Row | null = null;
  let returning = false;
  const run = () => {
    const rows = db[table];
    if (op === 'insert') {
      if (table === 'tag_activity_log' && faults.history) return { data: null, error: { message: 'history down' } };
      if (table === 'transactions') { inserts++; if (inserts === faults.insertAt) return { data: null, error: { message: 'insert failed' } }; }
      const r = { id: `${table}-${nextId++}`, ...payload };
      rows.push(r);
      return { data: returning ? r : null, error: null };
    }
    const hit = rows.filter(r => filters.every(f => f(r)));
    if (op === 'update') {
      if (table === 'transactions' && faults.update) return { data: null, error: { message: 'update failed' } };
      hit.forEach(r => Object.assign(r, payload));
      return { data: returning ? hit.map(r => ({ id: r.id })) : null, error: null };
    }
    if (op === 'delete') { db[table] = rows.filter(r => !hit.includes(r)); return { data: null, error: null }; }
    return { data: hit.map(r => ({ ...r })), error: null }; // copies, like the real client
  };
  const b: Record<string, unknown> = {
    select: () => { if (op === 'select') op = 'select'; returning = true; return b; },
    insert: (p: Row) => { op = 'insert'; payload = p; return b; },
    update: (p: Row) => { op = 'update'; payload = p; return b; },
    delete: () => { op = 'delete'; return b; },
    eq: (k: string, v: unknown) => { filters.push(r => r[k] === v); return b; },
    in: (k: string, vs: unknown[]) => { filters.push(r => vs.includes(r[k])); return b; },
    single: async () => { const r = run(); const d = Array.isArray(r.data) ? r.data[0] ?? null : r.data; return { data: d, error: d ? null : { message: 'none' } }; },
    maybeSingle: async () => { const r = run(); return { data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: r.error }; },
    then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
  };
  return b;
}
const fakeClient = { from: (t: string) => query(t) };
vi.mock('../_shared/supabase.js', () => ({ serverSupabase: () => fakeClient, admin: () => fakeClient }));
vi.mock('../_shared/supabase', () => ({ serverSupabase: () => fakeClient, admin: () => fakeClient }));
vi.mock('../_shared/verifyAuth.js', () => ({ verifyAuth: async () => ({ userId: ALICE, error: null }) }));

const { handler } = await import('../tx-split');
const split = (splits: Array<{ amount: number; category: string }>) =>
  handler({ httpMethod: 'POST', headers: { authorization: 'Bearer t' }, body: JSON.stringify({ originalId: 'tx-1', splits }) } as never, {} as never) as Promise<{ statusCode: number; body: string }>;
const tx = (id: string) => db.transactions.find(r => r.id === id)!;
const total = () => db.transactions.filter(r => r.user_id === ALICE).reduce((s, r) => s + Number(r.amount), 0);

beforeEach(() => {
  db.transactions = [{ id: 'tx-1', user_id: ALICE, amount: -100, category: 'Shopping', subcategory: null, category_source: 'ai', merchant_name: 'Synthetic Store', type: 'expense', hash: 'h-orig' }];
  db.tag_activity_log = [];
  Object.assign(faults, { history: false, update: false, insertAt: -1 });
  inserts = 0; nextId = 1;
});

describe('tx-split integrity', () => {
  it('a good split: original updated, new rows created, total unchanged, one record first', async () => {
    const r = await split([{ amount: 60, category: 'Groceries' }, { amount: 40, category: 'Household' }]);
    expect(r.statusCode).toBe(200);
    expect(tx('tx-1')).toMatchObject({ amount: -60, category: 'Groceries', category_source: 'user_split' });
    expect(total()).toBe(-100);
    expect(db.tag_activity_log.map(x => x.change_source)).toEqual(['user_split.row']);
    expect(String(db.tag_activity_log[0].change_note)).toMatch(/prev_amount=-100/);
  });
  it('equal parts (50/50) never collide on the dedupe hash: every split row gets its own', async () => {
    const r = await split([{ amount: 50, category: 'Groceries' }, { amount: 50, category: 'Household' }]);
    expect(r.statusCode).toBe(200);
    const hashes = db.transactions.map(x => x.hash);
    expect(new Set(hashes).size).toBe(2);
    expect(hashes).toContain('h-orig');
  });
  it('no record → no change', async () => {
    faults.history = true;
    const r = await split([{ amount: 60, category: 'Groceries' }, { amount: 40, category: 'Household' }]);
    expect(r.statusCode).toBe(503);
    expect(JSON.parse(r.body).message).toMatch(/nothing was changed/);
    expect(db.transactions).toHaveLength(1);
    expect(tx('tx-1')).toMatchObject({ amount: -100, category: 'Shopping' });
  });
  it('the original update fails → nothing changed, the record is voided', async () => {
    faults.update = true;
    const r = await split([{ amount: 60, category: 'Groceries' }, { amount: 40, category: 'Household' }]);
    expect(r.statusCode).toBe(503);
    expect(db.transactions).toHaveLength(1);
    expect(db.tag_activity_log.map(x => x.change_source)).toEqual(['user_split.row.void']);
  });
  it('a split row fails to insert → the original is put back, created rows removed, the record voided; total unchanged', async () => {
    faults.insertAt = 2; // the 2nd new row fails
    const r = await split([{ amount: 50, category: 'Groceries' }, { amount: 30, category: 'Household' }, { amount: 20, category: 'Gifts' }]);
    expect(r.statusCode).toBe(503);
    expect(db.transactions).toHaveLength(1);
    expect(tx('tx-1')).toMatchObject({ amount: -100, category: 'Shopping', category_source: 'ai' });
    expect(total()).toBe(-100);
    expect(db.tag_activity_log.map(x => x.change_source)).toEqual(['user_split.row.void']);
  });
  it('splits that do not add up are refused before anything is written', async () => {
    const r = await split([{ amount: 60, category: 'Groceries' }, { amount: 30, category: 'Household' }]);
    expect(r.statusCode).toBe(400);
    expect(db.tag_activity_log).toHaveLength(0);
    expect(tx('tx-1').amount).toBe(-100);
  });
});
