// Disposable-database tests for sql/migrations/20261128_tag_atomic_corrections.sql.
// Synthetic data only. Real PostgreSQL 17 (embedded-postgres), Supabase-like roles + RLS.
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, createHmac, randomUUID } from 'node:crypto';

// Run from a scratch folder that has: npm i embedded-postgres@17.12.0-beta.19 pg@8
// XAI_REPO=<repo root> node atomic_corrections.pg.mjs   (synthetic data only; disposable database)
const REPO = process.env.XAI_REPO || 'C:/Users/user/Desktop/xspensesai-tag-t21';
const MIGRATION = readFileSync(process.env.MIGRATION_PATH || `${REPO}/sql/migrations/20261128_tag_atomic_corrections.sql`, 'utf8');
const ROLLBACK = readFileSync(`${REPO}/sql/migrations/20261128_tag_atomic_corrections.ROLLBACK.sql`, 'utf8');
const PORT = 54331 + Math.floor(Math.random() * 500);
const DIR = './data-atomic-' + Date.now();
rmSync(DIR, { recursive: true, force: true });
const server = new EmbeddedPostgres({ databaseDir: DIR, user: 'postgres', password: 'pw', port: PORT, persistent: false, initdbFlags: ['--encoding=UTF8', '--locale-provider=icu', '--icu-locale=en-US', '--locale=C'], onLog: () => {}, onError: () => {} });
await server.initialise();
await server.start();

const conn = async (user = 'postgres', password = 'pw') => { const c = new pg.Client({ host: 'localhost', port: PORT, user, password, database: 'postgres' }); await c.connect(); c.on('error', () => {}); return c; };
let admin = await conn();
const BOOT = `
create extension if not exists pgcrypto;
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create role authenticator login password 'pw' noinherit; grant anon, authenticated, service_role to authenticator;
create schema auth; grant usage on schema auth to anon, authenticated, service_role;
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant usage on schema public to anon, authenticated, service_role;
create table public.transactions (
  id uuid primary key default gen_random_uuid(), user_id uuid not null, merchant_name text, merchant text, description text, direction text,
  amount numeric(14,2), category text, subcategory text, category_source text, subcategory_source text, type text, hash text not null,
  updated_at timestamptz, created_at timestamptz not null default now());
create unique index transactions_dedupe_key on public.transactions (hash);
alter table public.transactions enable row level security;
create policy tx_owner on public.transactions for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
grant select, insert, update, delete on public.transactions to authenticated;
grant all on public.transactions to service_role;
create table public.tag_activity_log (id uuid primary key default gen_random_uuid(), user_id uuid not null, transaction_id uuid, merchant_name text,
  amount numeric, transaction_date date, previous_category text, previous_subcategory text, new_category text, new_subcategory text,
  change_source text, change_note text, created_at timestamptz not null default now());
grant all on public.tag_activity_log to service_role;
-- Supabase default: new functions in public are executable by anon/authenticated (the migration must revoke).
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
`;
await admin.query(BOOT);

const ALICE = '00000000-0000-4000-8000-00000000a11c';
const BOB = '00000000-0000-4000-8000-0000000000b0';
const CAROL = '00000000-0000-4000-8000-0000000ca201';
const PROTECTED = ['user_edit', 'user_split', 'user_type_fix', 'tag_rule', 'tag_chat', 'user_correction', 'user_chat', 'user_undo', 'manual', 'manual_edit', 'user_confirmed'];
const nodeFingerprint = ids => ids.length === 0 ? 'none' : createHash('sha256').update([...ids].sort().join(',')).digest('hex').slice(0, 16);

// Pre-existing synthetic rows BEFORE the migration (to prove no historical rewrite).
async function seed(user, n, over = {}) {
  const ids = [];
  for (let i = 0; i < n; i++) {
    const id = randomUUID(); ids.push(id);
    await admin.query(`insert into public.transactions (id, user_id, merchant_name, amount, category, subcategory, category_source, type, hash)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [id, user, over.merchant ?? `Synthetic Merchant ${i % 7}`, -(10 + i), over.category ?? 'Uncategorized', over.subcategory ?? null, over.source ?? 'none', over.type ?? 'expense', 'h-' + randomUUID()]);
  }
  return ids;
}
await seed(ALICE, 30); await seed(BOB, 10);
const checksum = async () => (await admin.query(`select md5(string_agg(t::text, '|' order by id)) h, count(*) n from public.transactions t`)).rows[0];
const before = await checksum();

// ── Apply the migration (twice: must be idempotent) ──
const t0 = Date.now();
await admin.query(MIGRATION);
const migrateMs = Date.now() - t0;
await admin.query(MIGRATION);
const afterMigrate = await checksum();

// Test-only fault injection (NOT part of the migration).
await admin.query(`
create function public.test_fail_history() returns trigger language plpgsql as $$ begin
  if current_setting('test.fail_history', true) = '1' then raise exception 'injected: history write failed'; end if; return new; end $$;
create trigger test_fail_history before insert on public.transaction_change_history for each row execute function public.test_fail_history();
create function public.test_tx_faults() returns trigger language plpgsql as $$ begin
  if new.id::text = current_setting('test.fail_tx_id', true) then raise exception 'injected: transaction write failed'; end if;
  if new.id::text = current_setting('test.sleep_tx_id', true) then perform pg_sleep(3); end if; return new; end $$;
create trigger test_tx_faults before update on public.transactions for each row execute function public.test_tx_faults();
create function public.test_insert_faults() returns trigger language plpgsql as $$ begin
  if new.category = 'FAIL_ON_INSERT' then raise exception 'injected: split row insert failed'; end if; return new; end $$;
create trigger test_insert_faults before insert on public.transactions for each row execute function public.test_insert_faults();`);

const svc = async () => { const c = await conn('authenticator'); await c.query(`set role service_role`); return c; };
const client = async uid => { const c = await conn('authenticator'); await c.query(`set role authenticated`); await c.query(`select set_config('request.jwt.claim.sub', $1, false)`, [uid]); return c; };
const row = async id => (await admin.query(`select * from public.transactions where id = $1`, [id])).rows[0];
const hist = async (where = 'true', params = []) => (await admin.query(`select * from public.transaction_change_history where ${where} order by user_id, seq`, params)).rows;
const histCount = async () => Number((await admin.query(`select count(*) from public.transaction_change_history`)).rows[0].count);
const ctxConfirmed = (over = {}) => ({ kind: 'tag_approved_proposal', action: 'bulk_move_category', session_id: 'sess-1', proposal_ref: 'prop-' + randomUUID().slice(0, 8), confirm_ref: 'conf-' + randomUUID().slice(0, 8), proposal_fingerprint: 'fp-signed', ...over });
const rowsFor = (rs, set) => rs.map(r => ({ id: r.id, expected: { category: r.category, subcategory: r.subcategory, category_source: r.category_source }, set }));
async function apply(c, user, ctx, rows, fp = nodeFingerprint(rows.map(r => r.id))) {
  return (await c.query(`select public.apply_transaction_correction($1, $2, $3, $4, $5) r`, [user, ctx, JSON.stringify(rows), fp, PROTECTED])).rows[0].r;
}
async function revert(c, user, origRef, ctx, fp) {
  return (await c.query(`select public.revert_transaction_correction($1, $2, $3, $4) r`, [user, origRef, ctx, fp])).rows[0].r;
}
const errOf = async p => { try { await p; return null; } catch (e) { return e.message; } };
const fresh = async (user, n, over) => { const ids = await seed(user, n, over); return Promise.all(ids.map(row)); };

const results = [];
async function test(group, name, fn) {
  const s = Date.now();
  try { const note = await fn(); results.push({ group, name, ok: true, ms: Date.now() - s, note: note ?? '' }); }
  catch (e) { results.push({ group, name, ok: false, ms: Date.now() - s, note: String(e && e.message || e).slice(0, 300) }); }
}
function assert(c, msg) { if (!c) throw new Error('ASSERT: ' + msg); }
function eq(a, b, msg) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`ASSERT ${msg}: got ${JSON.stringify(a)} expected ${JSON.stringify(b)}`); }

// ═════ M. Migration ═════
await test('M', 'migration applies cleanly and is idempotent (applied twice)', async () => `first apply ${migrateMs} ms`);
await test('M', 'no historical transaction rewritten: all pre-existing rows byte-identical after migration', async () => {
  eq(afterMigrate, before, 'checksum'); eq(await histCount(), 0, 'no backfill'); return `${before.n} rows unchanged`;
});
await test('M', 'database fingerprint equals the app fingerprint (tagProposals.scopeFingerprint)', async () => {
  for (let i = 0; i < 25; i++) {
    const ids = Array.from({ length: 1 + i * 7 }, () => randomUUID());
    const dbfp = (await admin.query(`select public.tch_fingerprint($1::uuid[]) f`, [ids])).rows[0].f;
    eq(dbfp, nodeFingerprint(ids), 'fp');
  }
  eq((await admin.query(`select public.tch_fingerprint('{}'::uuid[]) f`)).rows[0].f, 'none', 'empty');
  return '25 random id sets matched';
});

// ═════ A. Atomicity and failed writes ═════
await test('A', 'confirmed change: rows changed and one record per row, with previous and new values and confirmation identity', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 3);
  const ctx = ctxConfirmed();
  const out = await apply(s, ALICE, ctx, rowsFor(rs, { category: 'Groceries', category_source: 'tag_chat' }));
  eq(out.applied, 3, 'applied');
  for (const r of rs) {
    const now = await row(r.id); eq([now.category, now.category_source], ['Groceries', 'tag_chat'], 'row');
    const h = await hist('transaction_id = $1', [r.id]); eq(h.length, 1, 'one record');
    eq(h[0].previous_values, { category: 'Uncategorized', category_source: 'none' }, 'previous');
    eq(h[0].new_values, { category: 'Groceries', category_source: 'tag_chat' }, 'new');
    eq([h[0].change_kind, h[0].db_role, h[0].session_id, h[0].proposal_ref, h[0].confirm_ref, h[0].proposal_fingerprint, h[0].action],
       ['tag_approved_proposal', 'service_role', ctx.session_id, ctx.proposal_ref, ctx.confirm_ref, ctx.proposal_fingerprint, 'bulk_move_category'], 'identity');
  }
  await s.end();
});
await test('A', 'history write fails → the transaction change is rolled back (function path)', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 3); const n0 = await histCount();
  await s.query(`set test.fail_history = '1'`);
  const e = await errOf(apply(s, ALICE, ctxConfirmed(), rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' })));
  assert(/history write failed/.test(e), e);
  for (const r of rs) eq((await row(r.id)).category, 'Uncategorized', 'unchanged');
  eq(await histCount(), n0, 'no records'); await s.end();
});
await test('A', 'history write fails → a DIRECT update (any server path) is rolled back too', async () => {
  const s = await svc(); const [r] = await fresh(ALICE, 1); const n0 = await histCount();
  await s.query(`set test.fail_history = '1'`);
  const e = await errOf(s.query(`update public.transactions set category = 'Travel' where id = $1`, [r.id]));
  assert(/history write failed/.test(e), e);
  eq((await row(r.id)).category, 'Uncategorized', 'unchanged'); eq(await histCount(), n0, 'no records'); await s.end();
});
await test('A', 'transaction write fails on row 3 of 5 → no row changed, no record (all or nothing)', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 5); const n0 = await histCount();
  await s.query(`select set_config('test.fail_tx_id', $1, false)`, [rs[2].id]);
  const e = await errOf(apply(s, ALICE, ctxConfirmed(), rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' })));
  assert(/transaction write failed/.test(e), e);
  for (const r of rs) eq((await row(r.id)).category, 'Uncategorized', 'unchanged');
  eq(await histCount(), n0, 'no records'); await s.end();
});
await test('A', 'stale row in the middle of a batch → whole batch refused (stale_row), nothing changed', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 4); const n0 = await histCount();
  await admin.query(`update public.transactions set category = 'Gifts', category_source = 'user_edit' where id = $1`, [rs[2].id]);
  const n1 = await histCount(); eq(n1, n0 + 1, 'the admin change itself is recorded (system)');
  const e = await errOf(apply(s, ALICE, ctxConfirmed(), rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' })));
  eq(e, 'stale_row', 'err');
  for (const r of [rs[0], rs[1], rs[3]]) eq((await row(r.id)).category, 'Uncategorized', 'unchanged');
  eq(await histCount(), n1, 'no new records'); await s.end();
});
await test('A', 'an update that changes nothing writes no record; a non-correction field (description) writes no record', async () => {
  const s = await svc(); const [r] = await fresh(ALICE, 1); const n0 = await histCount();
  await s.query(`update public.transactions set category = category where id = $1`, [r.id]);
  await s.query(`update public.transactions set description = 'note' where id = $1`, [r.id]);
  eq(await histCount(), n0, 'no records'); await s.end();
});
await test('A', 'client ROLLBACK after the function returned → nothing changed, no record', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 2); const n0 = await histCount();
  await s.query('begin'); await apply(s, ALICE, ctxConfirmed(), rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' })); await s.query('rollback');
  for (const r of rs) eq((await row(r.id)).category, 'Uncategorized', 'unchanged');
  eq(await histCount(), n0, 'no records'); await s.end();
});

// ═════ B. Interrupted operations ═════
await test('B', 'connection killed after the change, before COMMIT → nothing changed, no record', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 3); const n0 = await histCount();
  const pid = (await s.query('select pg_backend_pid() p')).rows[0].p;
  await s.query('begin'); await apply(s, ALICE, ctxConfirmed(), rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' }));
  await admin.query('select pg_terminate_backend($1)', [pid]);
  await new Promise(r => setTimeout(r, 300));
  for (const r of rs) eq((await row(r.id)).category, 'Uncategorized', 'unchanged');
  eq(await histCount(), n0, 'no records');
});
await test('B', 'connection killed IN THE MIDDLE of a batch (row 3 of 5 stalls) → nothing changed, no record', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 5); const n0 = await histCount();
  const pid = (await s.query('select pg_backend_pid() p')).rows[0].p;
  await s.query(`select set_config('test.sleep_tx_id', $1, false)`, [rs[2].id]);
  const running = errOf(apply(s, ALICE, ctxConfirmed(), rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' })));
  await new Promise(r => setTimeout(r, 800));
  await admin.query('select pg_terminate_backend($1)', [pid]);
  const e = await running; assert(e, 'call failed');
  await new Promise(r => setTimeout(r, 300));
  for (const r of rs) eq((await row(r.id)).category, 'Uncategorized', 'unchanged');
  eq(await histCount(), n0, 'no records');
  return `client saw: ${e.slice(0, 60)}`;
});
await test('B', 'statement timeout mid-batch → nothing changed, no record', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 5); const n0 = await histCount();
  await s.query(`select set_config('test.sleep_tx_id', $1, false)`, [rs[3].id]);
  await s.query(`set statement_timeout = '700ms'`);
  const e = await errOf(apply(s, ALICE, ctxConfirmed(), rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' })));
  assert(/statement timeout/.test(e), e);
  for (const r of rs) eq((await row(r.id)).category, 'Uncategorized', 'unchanged');
  eq(await histCount(), n0, 'no records'); await s.end();
});
// ═════ C. Concurrent corrections ═════
await test('C', 'two concurrent corrections of the same row from the same snapshot → exactly one applies; the other is stale; one record', async () => {
  const [a, b] = [await svc(), await svc()]; const [r] = await fresh(ALICE, 1); const n0 = await histCount();
  await a.query('begin'); await b.query('begin');
  const pa = apply(a, ALICE, ctxConfirmed(), rowsFor([r], { category: 'Dining', category_source: 'tag_chat' }));
  await pa;
  const pb = errOf(apply(b, ALICE, ctxConfirmed(), rowsFor([r], { category: 'Travel', category_source: 'tag_chat' })));
  await new Promise(x => setTimeout(x, 300)); // b is now waiting on a's row lock
  await a.query('commit');
  const eb = await pb; await b.query('rollback');
  eq(eb, 'stale_row', 'second'); eq((await row(r.id)).category, 'Dining', 'first wins');
  eq(await histCount(), n0 + 1, 'one record'); await a.end(); await b.end();
});
await test('C', 'customer edit (browser) racing a Tag change on the same row → Tag change refused, record trail matches the final row', async () => {
  const s = await svc(); const cl = await client(ALICE); const [r] = await fresh(ALICE, 1);
  await cl.query('begin');
  await cl.query(`update public.transactions set category = 'Gifts', category_source = 'user_edit' where id = $1`, [r.id]);
  const pt = errOf(apply(s, ALICE, ctxConfirmed(), rowsFor([r], { category: 'Dining', category_source: 'tag_chat' })));
  await new Promise(x => setTimeout(x, 300));
  await cl.query('commit');
  eq(await pt, 'stale_row', 'tag refused');
  const now = await row(r.id); eq([now.category, now.category_source], ['Gifts', 'user_edit'], 'customer wins');
  const h = await hist('transaction_id = $1', [r.id]); eq(h.map(x => x.change_kind), ['direct_client'], 'one record');
  eq(h[0].actor_user_id, ALICE, 'actor'); await s.end(); await cl.end();
});
await test('C', '40 concurrent corrections for one customer (8 connections) → all recorded, chain intact, seq gap-free', async () => {
  const conns = await Promise.all(Array.from({ length: 8 }, svc)); const rs = await fresh(CAROL, 40);
  await Promise.all(rs.map((r, i) => apply(conns[i % 8], CAROL, ctxConfirmed(), rowsFor([r], { category: 'Dining', category_source: 'tag_chat' }))));
  const v = (await admin.query(`select public.verify_transaction_change_history($1) v`, [CAROL])).rows[0].v;
  eq(v, { ok: true, records_checked: 40 }, 'chain');
  const seqs = (await hist('user_id = $1', [CAROL])).map(x => Number(x.seq)); eq(seqs, Array.from({ length: 40 }, (_, i) => i + 1), 'seq');
  await Promise.all(conns.map(c => c.end()));
});
await test('C', 'overlapping concurrent batches (rows in opposite order) → no deadlock; one batch applies, the other is stale', async () => {
  const [a, b] = [await svc(), await svc()]; const rs = await fresh(ALICE, 6);
  const r1 = rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' });
  const r2 = rowsFor([...rs].reverse(), { category: 'Travel', category_source: 'tag_chat' });
  const out = await Promise.all([errOf(apply(a, ALICE, ctxConfirmed(), r1)), errOf(apply(b, ALICE, ctxConfirmed(), r2))]);
  const cats = new Set((await Promise.all(rs.map(r => row(r.id)))).map(x => x.category));
  eq(out.filter(x => x === null).length, 1, 'exactly one applied'); eq(out.filter(x => x === 'stale_row').length, 1, 'other stale');
  eq(cats.size, 1, 'batch not mixed'); await a.end(); await b.end();
  return `final category ${[...cats][0]}`;
});
await test('C', 'two concurrent undos of the same change → exactly one undo applies', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 3); const ctx = ctxConfirmed();
  await apply(s, ALICE, ctx, rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' }));
  const fp = nodeFingerprint(rs.map(r => r.id)); const [a, b] = [await svc(), await svc()];
  const out = await Promise.all([errOf(revert(a, ALICE, ctx.proposal_ref, ctxConfirmed({ action: 'revert_tag_change' }), fp)), errOf(revert(b, ALICE, ctx.proposal_ref, ctxConfirmed({ action: 'revert_tag_change' }), fp))]);
  eq(out.filter(x => x === null).length, 1, 'one undo'); assert(out.some(x => x && /stale_row|nothing_to_undo|duplicate key/.test(x)), JSON.stringify(out));
  for (const r of rs) eq((await row(r.id)).category, 'Uncategorized', 'restored once');
  eq((await hist('reverts_id is not null and transaction_id = any($1::uuid[])', [rs.map(r => r.id)])).length, 3, 'three undo records');
  await s.end(); await a.end(); await b.end(); return `loser: ${out.find(x => x)}`;
});
await test('C', 'deterministic undo race: the second undo waits on the first, then FAILS (never "success, 0 undone")', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 3); const ctx = ctxConfirmed();
  await apply(s, ALICE, ctx, rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' }));
  const fp = nodeFingerprint(rs.map(r => r.id)); const [a, b] = [await svc(), await svc()];
  await a.query('begin'); const ra = await revert(a, ALICE, ctx.proposal_ref, ctxConfirmed(), fp); eq(ra.reverted, 3, 'first');
  const pb = errOf(revert(b, ALICE, ctx.proposal_ref, ctxConfirmed(), fp));
  await new Promise(x => setTimeout(x, 400)); await a.query('commit');
  eq(await pb, 'nothing_to_undo', 'second fails');
  eq((await hist('reverts_id is not null and transaction_id = any($1::uuid[])', [rs.map(r => r.id)])).length, 3, 'three undo records');
  await s.end(); await a.end(); await b.end();
});
await test('C', 'undo racing a customer edit of one of its rows → undo refused entirely; customer edit kept', async () => {
  const s = await svc(); const cl = await client(ALICE); const rs = await fresh(ALICE, 3); const ctx = ctxConfirmed();
  await apply(s, ALICE, ctx, rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' }));
  await cl.query('begin'); await cl.query(`update public.transactions set category = 'Gifts', category_source = 'user_edit' where id = $1`, [rs[1].id]);
  const pu = errOf(revert(s, ALICE, ctx.proposal_ref, ctxConfirmed(), nodeFingerprint(rs.map(r => r.id))));
  await new Promise(x => setTimeout(x, 300)); await cl.query('commit');
  eq(await pu, 'stale_row', 'undo refused');
  eq((await Promise.all(rs.map(r => row(r.id)))).map(x => x.category), ['Dining', 'Gifts', 'Dining'], 'nothing undone');
  await s.end(); await cl.end();
});

// ═════ D. Unauthorized access ═════
await test('D', 'browser roles cannot call the correction, undo, verify or purge functions', async () => {
  for (const c of [await client(ALICE), await (async () => { const x = await conn('authenticator'); await x.query('set role anon'); return x; })()]) {
    for (const sql of [
      [`select public.apply_transaction_correction($1, '{"kind":"customer_edit"}', '[]', null, null)`, [ALICE]],
      [`select public.revert_transaction_correction($1, 'x', '{}', 'x')`, [ALICE]],
      [`select public.verify_transaction_change_history($1)`, [ALICE]],
      [`select public.purge_transaction_change_history($1)`, [ALICE]]]) {
      const e = await errOf(c.query(sql[0], sql[1])); assert(/permission denied/.test(e || ''), `${sql[0].slice(7, 50)}: ${e}`);
    }
    await c.end();
  }
});
await test('D', 'a customer reads only their own history; anon reads nothing', async () => {
  const cl = await client(BOB); const own = (await cl.query(`select distinct user_id from public.transaction_change_history`)).rows;
  assert(own.every(x => x.user_id === BOB), 'only own');
  const an = await conn('authenticator'); await an.query('set role anon');
  assert(/permission denied/.test(await errOf(an.query(`select 1 from public.transaction_change_history`)) || ''), 'anon denied');
  await cl.end(); await an.end();
});
await test('D', 'nobody can write history directly: browser insert/update/delete denied; service role update/delete/truncate blocked', async () => {
  const cl = await client(ALICE); const s = await svc(); const n0 = await histCount();
  for (const q of [`insert into public.transaction_change_history (user_id, seq, transaction_id, change_kind, db_role, previous_values, new_values, hash) values ('${ALICE}', 999, gen_random_uuid(), 'customer_correction', 'x', '{}', '{}', 'x')`,
                   `update public.transaction_change_history set new_values = '{}'`, `delete from public.transaction_change_history`]) {
    assert(/permission denied/.test(await errOf(cl.query(q)) || ''), 'client: ' + q.slice(0, 30));
    assert(/permission denied/.test(await errOf(s.query(q)) || ''), 'service: ' + q.slice(0, 30));
  }
  assert(/append-only/.test(await errOf(admin.query(`update public.transaction_change_history set action = 'x'`)) || ''), 'owner update blocked');
  assert(/append-only/.test(await errOf(admin.query(`delete from public.transaction_change_history`)) || ''), 'owner delete blocked');
  assert(/append-only/.test(await errOf(admin.query(`truncate public.transaction_change_history`)) || ''), 'owner truncate blocked');
  eq(await histCount(), n0, 'intact'); await cl.end(); await s.end();
});
await test('D', "server call with another customer's transaction → not_owned, nothing changed", async () => {
  const s = await svc(); const [bobRow] = await fresh(BOB, 1); const [aliceRow] = await fresh(ALICE, 1);
  const e = await errOf(apply(s, ALICE, ctxConfirmed(), rowsFor([aliceRow, bobRow], { category: 'Dining', category_source: 'tag_chat' })));
  eq(e, 'not_owned', 'err'); eq((await row(bobRow.id)).category, 'Uncategorized', 'bob unchanged'); eq((await row(aliceRow.id)).category, 'Uncategorized', 'alice unchanged');
  await s.end();
});
await test('D', "a browser session cannot change another customer's transaction (RLS: 0 rows, no record)", async () => {
  const cl = await client(ALICE); const [bobRow] = await fresh(BOB, 1); const n0 = await histCount();
  const r = await cl.query(`update public.transactions set category = 'Dining' where id = $1`, [bobRow.id]);
  eq(r.rowCount, 0, 'rls'); eq((await row(bobRow.id)).category, 'Uncategorized', 'unchanged'); eq(await histCount(), n0, 'no record'); await cl.end();
});
await test('D', 'a transaction can never be moved to another customer (any role, including service role)', async () => {
  const s = await svc(); const cl = await client(ALICE); const [r] = await fresh(ALICE, 1);
  eq(await errOf(s.query(`update public.transactions set user_id = $1 where id = $2`, [BOB, r.id])), 'ownership_change_forbidden', 'service');
  assert(await errOf(cl.query(`update public.transactions set user_id = $1 where id = $2`, [BOB, r.id])), 'client');
  eq((await row(r.id)).user_id, ALICE, 'still alice'); await s.end(); await cl.end();
});
await test('D', 'a browser session cannot forge a Tag confirmation (spoofed context is ignored → recorded as direct_client)', async () => {
  const cl = await client(ALICE); const [r] = await fresh(ALICE, 1);
  await cl.query('begin');
  await cl.query(`select set_config('xai.tch_ctx', '{"kind":"tag_confirmed","proposal_ref":"forged","session_id":"x","confirm_ref":"x","proposal_fingerprint":"x"}', true)`);
  await cl.query(`select set_config('xai.tch_reverts', '1', true)`);
  await cl.query(`update public.transactions set category = 'Dining' where id = $1`, [r.id]);
  await cl.query('commit');
  const h = await hist('transaction_id = $1', [r.id]);
  eq([h[0].change_kind, h[0].proposal_ref, h[0].reverts_id, h[0].db_role, h[0].actor_user_id], ['direct_client', null, null, 'authenticated', ALICE], 'not forged');
  await cl.end();
});
await test('D', 'unknown / non-writable fields are refused (e.g. user_id, amount via the function)', async () => {
  const s = await svc(); const [r] = await fresh(ALICE, 1);
  for (const set of [{ user_id: BOB }, { amount: '1.00' }, { nonexistent: 'x' }]) {
    const rows = [{ id: r.id, expected: { category_source: r.category_source, ...Object.fromEntries(Object.keys(set).map(k => [k, null])) }, set }];
    eq(await errOf(apply(s, ALICE, { kind: 'customer_correction' }, rows, null)), 'invalid_request', JSON.stringify(set));
  }
  eq((await row(r.id)).user_id, ALICE, 'unchanged'); await s.end();
});

// ═════ E. Stale proposals, protection, confirmation identity, direction ═════
await test('E', 'row set differs from the signed fingerprint → stale_proposal, nothing changed', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 3);
  eq(await errOf(apply(s, ALICE, ctxConfirmed(), rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' }), nodeFingerprint(rs.slice(0, 2).map(r => r.id)))), 'stale_proposal', 'fp');
  eq(await errOf(apply(s, ALICE, ctxConfirmed(), rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' }), null)), 'stale_proposal', 'missing fp');
  for (const r of rs) eq((await row(r.id)).category, 'Uncategorized', 'unchanged'); await s.end();
});
await test('E', 'Tag-confirmed change without full confirmation identity → missing_confirmation', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 1);
  for (const k of ['session_id', 'proposal_ref', 'confirm_ref', 'proposal_fingerprint'])
    eq(await errOf(apply(s, ALICE, ctxConfirmed({ [k]: '' }), rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' }))), 'missing_confirmation', k);
  await s.end();
});
await test('E', "Tag kinds never overwrite a customer's choice (protected_row); the customer's own edit may", async () => {
  const s = await svc(); const rs = await fresh(ALICE, 2, { category: 'Gifts', source: 'user_edit' });
  eq(await errOf(apply(s, ALICE, ctxConfirmed(), rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' }))), 'protected_row', 'confirmed');
  eq(await errOf(apply(s, ALICE, { kind: 'automatic_categorization', action: 'categorize' }, rowsFor(rs, { category: 'Dining', category_source: 'ai' }))), 'protected_row', 'automatic');
  const out = await apply(s, ALICE, { kind: 'customer_correction', action: 'customer_correction', session_id: 'drawer' }, rowsFor([rs[0]], { category: 'Dining', category_source: 'user_edit' }), null);
  eq(out.applied, 1, 'customer may'); eq((await hist('transaction_id = $1', [rs[0].id]))[0].change_kind, 'customer_correction', 'kind');
  await s.end();
});
await test('E', 'income/expense (direction) change: previous and new type recorded, atomic, stale-checked', async () => {
  const s = await svc(); const [r] = await fresh(ALICE, 1);
  const rows = [{ id: r.id, expected: { type: 'expense', category: r.category, category_source: r.category_source }, set: { type: 'income', category: 'Income', category_source: 'user_type_fix' } }];
  await apply(s, ALICE, { kind: 'direction_correction', action: 'type_fix' }, rows, null);
  const h = (await hist('transaction_id = $1', [r.id]))[0];
  eq([h.change_kind, h.previous_values.type, h.new_values.type, h.new_values.category], ['direction_correction', 'expense', 'income', 'Income'], 'record');
  eq(await errOf(apply(s, ALICE, { kind: 'direction_correction', action: 'type_fix' }, rows, null)), 'stale_row', 'replay is stale');
  await s.end();
});
await test('E', 'a browser direction change (direct write) is recorded too', async () => {
  const cl = await client(ALICE); const [r] = await fresh(ALICE, 1);
  await cl.query(`update public.transactions set type = 'income' where id = $1`, [r.id]);
  const h = (await hist('transaction_id = $1', [r.id]))[0];
  eq([h.change_kind, h.previous_values, h.new_values], ['direct_client', { type: 'expense' }, { type: 'income' }], 'record'); await cl.end();
});
await test('E', 'server paths not yet passing a context are still recorded (server_unattributed); merchant rename and amount recorded', async () => {
  const s = await svc(); const [r] = await fresh(ALICE, 1);
  await s.query(`update public.transactions set merchant_name = 'Renamed Synthetic', amount = -99.99 where id = $1`, [r.id]);
  const h = (await hist('transaction_id = $1', [r.id]))[0];
  eq([h.change_kind, h.new_values.merchant_name, Number(h.new_values.amount)], ['server_unattributed', 'Renamed Synthetic', -99.99], 'record'); await s.end();
});
await test('E', 'the context does not leak: a later plain update in the same transaction is not attributed to the proposal', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 2);
  await s.query('begin'); await apply(s, ALICE, ctxConfirmed(), rowsFor([rs[0]], { category: 'Dining', category_source: 'tag_chat' }));
  await s.query(`update public.transactions set category = 'Travel' where id = $1`, [rs[1].id]); await s.query('commit');
  eq((await hist('transaction_id = $1', [rs[1].id]))[0].change_kind, 'server_unattributed', 'not leaked'); await s.end();
});

// ═════ F. Signed undo ═════
await test('F', 'undo restores exactly the previous values; each undo record points to the record it reverses; undo identity recorded', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 3, { category: 'Other', source: 'ai' }); const ctx = ctxConfirmed();
  await apply(s, ALICE, ctx, rowsFor(rs, { category: 'Dining', subcategory: 'Restaurants', category_source: 'tag_chat' }));
  const undoCtx = ctxConfirmed({ action: 'revert_tag_change' });
  eq((await revert(s, ALICE, ctx.proposal_ref, undoCtx, nodeFingerprint(rs.map(r => r.id)))).reverted, 3, 'reverted');
  for (const r of rs) {
    const now = await row(r.id); eq([now.category, now.subcategory, now.category_source], ['Other', null, 'ai'], 'restored');
    const h = await hist('transaction_id = $1', [r.id]); eq(h.map(x => x.change_kind), ['tag_approved_proposal', 'undo'], 'kinds');
    eq(String(h[1].reverts_id), String(h[0].id), 'points'); eq(h[1].proposal_ref, undoCtx.proposal_ref, 'undo identity');
    eq(h[1].new_values, h[0].previous_values, 'exact restore');
  }
  eq(await errOf(revert(s, ALICE, ctx.proposal_ref, undoCtx, nodeFingerprint(rs.map(r => r.id)))), 'replayed_confirmation', 'same undo confirmation refused');
  eq(await errOf(revert(s, ALICE, ctx.proposal_ref, ctxConfirmed(), nodeFingerprint(rs.map(r => r.id)))), 'nothing_to_undo', 'second undo refused');
  await s.end();
});
await test('F', 'undo requires the signed undo fingerprint and confirmation identity', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 2); const ctx = ctxConfirmed();
  await apply(s, ALICE, ctx, rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' }));
  eq(await errOf(revert(s, ALICE, ctx.proposal_ref, ctxConfirmed(), nodeFingerprint([rs[0].id]))), 'stale_proposal', 'fp');
  eq(await errOf(revert(s, ALICE, ctx.proposal_ref, { session_id: 's' }, nodeFingerprint(rs.map(r => r.id)))), 'missing_confirmation', 'identity');
  for (const r of rs) eq((await row(r.id)).category, 'Dining', 'nothing undone'); await s.end();
});
await test('F', "undo of another customer's change, or of a customer's own edit, is impossible", async () => {
  const s = await svc(); const rs = await fresh(ALICE, 1); const ctx = ctxConfirmed();
  await apply(s, ALICE, ctx, rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' }));
  eq(await errOf(revert(s, BOB, ctx.proposal_ref, ctxConfirmed(), nodeFingerprint(rs.map(r => r.id)))), 'nothing_to_undo', 'bob');
  const [r2] = await fresh(ALICE, 1); const ce = { kind: 'customer_correction', proposal_ref: 'drawer-edit-1' };
  await apply(s, ALICE, ce, rowsFor([r2], { category: 'Gifts', category_source: 'user_edit' }), null);
  eq(await errOf(revert(s, ALICE, 'drawer-edit-1', ctxConfirmed(), nodeFingerprint([r2.id]))), 'nothing_to_undo', 'customer edit');
  await s.end();
});
await test('F', 'undo after an undo-then-redo cycle undoes only the latest confirmed change', async () => {
  const s = await svc(); const [r] = await fresh(ALICE, 1); const c1 = ctxConfirmed(); const fp = nodeFingerprint([r.id]);
  await apply(s, ALICE, c1, rowsFor([r], { category: 'Dining', category_source: 'tag_chat' }));
  await revert(s, ALICE, c1.proposal_ref, ctxConfirmed(), fp);
  const c2 = ctxConfirmed(); await apply(s, ALICE, c2, rowsFor([await row(r.id)], { category: 'Travel', category_source: 'tag_chat' }));
  eq(await errOf(revert(s, ALICE, c1.proposal_ref, ctxConfirmed(), fp)), 'nothing_to_undo', 'old one done');
  await revert(s, ALICE, c2.proposal_ref, ctxConfirmed(), fp); eq((await row(r.id)).category, 'Uncategorized', 'restored'); await s.end();
});

// ═════ S. Atomic split ═════
const splitCall = (c, user, id, expected, splits, ctx = { session_id: 'drawer', proposal_ref: 'split-1', confirm_ref: 'split-1' }) =>
  c.query('select public.split_transaction($1, $2, $3, $4, $5) r', [user, id, expected, JSON.stringify(splits), ctx]).then(x => x.rows[0].r);
const sumOf = async ids => Number((await admin.query('select coalesce(sum(amount), 0) s from public.transactions where id = any($1::uuid[])', [ids])).rows[0].s);
await test('S', 'split: original + new rows + their records in one transaction; total preserved to the cent; new rows copy merchant/type', async () => {
  const s = await svc(); const [r] = await fresh(ALICE, 1); await admin.query('update public.transactions set amount = -100.00 where id = $1', [r.id]);
  const n0 = await histCount();
  const out = await splitCall(s, ALICE, r.id, { amount: -100, category_source: 'none' }, [{ amount: 60.25, category: 'Groceries' }, { amount: 39.75, category: 'Household', subcategory: 'Cleaning' }]);
  const ids = [r.id, ...out.created]; eq(await sumOf(ids), -100, 'total');
  const nr = await row(out.created[0]); eq([Number(nr.amount), nr.category, nr.category_source, nr.merchant_name, nr.type, nr.user_id], [-39.75, 'Household', 'user_split', r.merchant_name, 'expense', ALICE], 'new row');
  const h = await hist('db_txid = (select db_txid from public.transaction_change_history where transaction_id = $1 order by seq desc limit 1)', [out.created[0]]);
  eq(h.length, 2, 'two records, one transaction'); eq(await histCount(), n0 + 2, 'count');
  eq(h.map(x => x.action), ['split_transaction', 'split_transaction'], 'action');
  eq(h[1].new_values.split_of, r.id, 'new row points to the original'); eq(h[1].previous_values, {}, 'created');
  eq(Number(h[0].previous_values.amount), -100, 'original previous amount'); await s.end();
});
await test('S', 'split parts that do not add up EXACTLY are refused (no rounding tolerance)', async () => {
  const s = await svc(); const [r] = await fresh(ALICE, 1); await admin.query('update public.transactions set amount = -100.00 where id = $1', [r.id]); const n0 = await histCount();
  eq(await errOf(splitCall(s, ALICE, r.id, { amount: -100, category_source: 'none' }, [{ amount: 60, category: 'A' }, { amount: 39.99, category: 'B' }])), 'amount_mismatch', 'mismatch');
  eq(await errOf(splitCall(s, ALICE, r.id, { amount: -100, category_source: 'none' }, [{ amount: 60.001, category: 'A' }, { amount: 39.999, category: 'B' }])), 'invalid_request', 'sub-cent');
  eq(Number((await row(r.id)).amount), -100, 'unchanged'); eq(await histCount(), n0, 'no records'); await s.end();
});
await test('S', 'a split row fails to insert (row 3 of 3) → original NOT changed, no rows created, no records', async () => {
  const s = await svc(); const [r] = await fresh(ALICE, 1); await admin.query('update public.transactions set amount = -90.00 where id = $1', [r.id]);
  const n0 = await histCount(); const c0 = Number((await admin.query('select count(*) from public.transactions')).rows[0].count);
  const e = await errOf(splitCall(s, ALICE, r.id, { amount: -90, category_source: 'none' }, [{ amount: 30, category: 'A' }, { amount: 30, category: 'B' }, { amount: 30, category: 'FAIL_ON_INSERT' }]));
  assert(/split row insert failed/.test(e), e);
  const now = await row(r.id); eq([Number(now.amount), now.category], [-90, 'Uncategorized'], 'original intact');
  eq(Number((await admin.query('select count(*) from public.transactions')).rows[0].count), c0, 'no rows created'); eq(await histCount(), n0, 'no records'); await s.end();
});
await test('S', 'split is stale-checked (amount changed since the drawer read it) and ownership-checked; browser cannot call it', async () => {
  const s = await svc(); const [r] = await fresh(ALICE, 1); await admin.query('update public.transactions set amount = -50.00 where id = $1', [r.id]);
  eq(await errOf(splitCall(s, ALICE, r.id, { amount: -40, category_source: 'none' }, [{ amount: 20, category: 'A' }, { amount: 20, category: 'B' }])), 'stale_row', 'stale');
  eq(await errOf(splitCall(s, BOB, r.id, { amount: -50, category_source: 'none' }, [{ amount: 25, category: 'A' }, { amount: 25, category: 'B' }])), 'not_owned', 'owner');
  const cl = await client(ALICE);
  assert(/permission denied/.test(await errOf(splitCall(cl, ALICE, r.id, { amount: -50, category_source: 'none' }, [{ amount: 25, category: 'A' }, { amount: 25, category: 'B' }])) || ''), 'browser');
  eq(Number((await row(r.id)).amount), -50, 'unchanged'); await s.end(); await cl.end();
});
await test('S', 'ordinary inserts (imports, browser) are NOT recorded as corrections; the internal append function cannot be called by any role', async () => {
  const s = await svc(); const cl = await client(ALICE); const n0 = await histCount();
  await s.query("insert into public.transactions (user_id, category, amount, hash) values ($1, 'Uncategorized', -1, md5(random()::text))", [ALICE]);
  await cl.query("insert into public.transactions (user_id, category, amount, hash) values ($1, 'Uncategorized', -1, md5(random()::text))", [ALICE]);
  await cl.query('begin'); await cl.query(`select set_config('xai.tch_ctx', '{"kind":"customer_edit","split_of":"x"}', true)`);
  await cl.query("insert into public.transactions (user_id, category, amount, hash) values ($1, 'Uncategorized', -1, md5(random()::text))", [ALICE]); await cl.query('commit');
  eq(await histCount(), n0, 'no records');
  for (const c of [s, cl]) assert(/permission denied/.test(await errOf(c.query(`select public.tch_append_record($1, gen_random_uuid(), 'customer_correction', 'x', null, '{}', null, '{}', '{}')`, [ALICE])) || ''), 'append');
  await s.end(); await cl.end();
});

// ═════ X. Exactly one record per change (no double records) ═════
await test('X', "the app's record-first sequence (log row, guarded update, void on no-op) gives exactly ONE history record per changed row, none for the unchanged row", async () => {
  const s = await svc(); const rs = await fresh(ALICE, 3, { category: 'Uncategorized', source: 'none' });
  await admin.query("update public.transactions set category = 'Gifts', category_source = 'user_edit' where id = $1", [rs[2].id]); // protected row
  const before = await histCount();
  // historyFirstUpdate, step for step: 1) log rows  2) guarded update  3) void the unapplied record
  const log = await s.query("insert into public.tag_activity_log (user_id, transaction_id, change_source, previous_category, new_category) select $1, unnest($2::uuid[]), 'bulk_move_category.row', 'Uncategorized', 'Dining' returning id, transaction_id", [ALICE, rs.map(r => r.id)]);
  const done = await s.query("update public.transactions set category = 'Dining', category_source = 'tag_chat' where id = any($1::uuid[]) and user_id = $2 and (category_source is null or category_source not in ('user_edit','user_split','user_type_fix','tag_rule','tag_chat')) returning id", [rs.map(r => r.id), ALICE]);
  const changed = new Set(done.rows.map(r => r.id));
  const voidIds = log.rows.filter(r => !changed.has(r.transaction_id)).map(r => r.id);
  await s.query("update public.tag_activity_log set change_source = 'bulk_move_category.row.void' where id = any($1::uuid[])", [voidIds]);
  eq(done.rows.length, 2, 'two rows changed');
  const recs = await hist('transaction_id = any($1::uuid[]) and seq > 0', [rs.map(r => r.id)]);
  const after = await histCount();
  eq(after - before, 2, 'exactly one history record per changed row (the log inserts/voids add none)');
  eq(recs.filter(r => r.transaction_id === rs[0].id).length, 1, 'row 1: one record');
  eq(recs.filter(r => r.transaction_id === rs[1].id && r.new_values.category === 'Dining').length, 1, 'row 2: one record');
  eq(recs.filter(r => r.transaction_id === rs[2].id && r.new_values.category === 'Dining').length, 0, 'protected row: none');
  await s.end();
});
await test('X', 'one statement changing several fields of a row = one record (not one per field); each separate change = its own record', async () => {
  const s = await svc(); const [r] = await fresh(ALICE, 1); const before = await histCount();
  await s.query("update public.transactions set category = 'Dining', subcategory = 'Cafe', category_source = 'tag_chat', type = 'expense', merchant_name = 'Synthetic Cafe' where id = $1", [r.id]);
  eq(await histCount() - before, 1, 'one record');
  const h = (await hist('transaction_id = $1', [r.id]))[0];
  eq(Object.keys(h.new_values).sort(), ['category', 'category_source', 'merchant_name', 'subcategory'], 'only changed fields (type unchanged)');
  await s.query("update public.transactions set category = 'Travel' where id = $1", [r.id]);
  eq(await histCount() - before, 2, 'second change, second record'); await s.end();
});
await test('X', 'function paths: apply / revert / split each write exactly one record per changed row', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 4); const ctx = ctxConfirmed(); const b0 = await histCount();
  await apply(s, ALICE, ctx, rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' })); eq(await histCount() - b0, 4, 'apply');
  await revert(s, ALICE, ctx.proposal_ref, ctxConfirmed(), nodeFingerprint(rs.map(r => r.id))); eq(await histCount() - b0, 8, 'revert');
  const [o] = await fresh(ALICE, 1); await admin.query('update public.transactions set amount = -30.00 where id = $1', [o.id]); const b1 = await histCount();
  await splitCall(s, ALICE, o.id, { amount: -30, category_source: 'none' }, [{ amount: 10, category: 'A' }, { amount: 10, category: 'B' }, { amount: 10, category: 'C' }]);
  eq(await histCount() - b1, 3, 'split: original + 2 new rows'); await s.end();
});

// ═════ N. Owner direction (2026-11-28): sources, rule identity + reason, replay, append-only undo ═════
const autoRows = (rs, set, why) => rs.map((r, i) => ({ ...rowsFor([r], set)[0], ...(why ? { why: typeof why === 'function' ? why(i) : why } : {}) }));
await test('N', 'automatic categorization records the rule identity and reason per row (different rules in one batch)', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 2);
  await apply(s, ALICE, { kind: 'automatic_categorization', action: 'apply_category_rules' },
    autoRows(rs, { category: 'Groceries', category_source: 'merchant_rule' }, i => i === 0 ? { reason: 'merchant_rule', rule_id: 'rule:7f3a' } : { reason: 'learned_memory', rule_id: 'memory:SYNTHETIC MERCHANT 1' }));
  const h0 = (await hist('transaction_id = $1', [rs[0].id]))[0]; const h1 = (await hist('transaction_id = $1', [rs[1].id]))[0];
  eq([h0.change_kind, h0.reason, h0.rule_id], ['automatic_categorization', 'merchant_rule', 'rule:7f3a'], 'row 1');
  eq([h1.reason, h1.rule_id], ['learned_memory', 'memory:SYNTHETIC MERCHANT 1'], 'row 2'); await s.end();
});
await test('N', 'automatic categorization WITHOUT a reason (or with free text) is refused; nothing changes', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 2); const n0 = await histCount();
  eq(await errOf(apply(s, ALICE, { kind: 'automatic_categorization' }, autoRows(rs, { category: 'Dining', category_source: 'ai' }))), 'missing_reason', 'none');
  eq(await errOf(apply(s, ALICE, { kind: 'automatic_categorization' }, autoRows(rs, { category: 'Dining', category_source: 'ai' }, { reason: 'Customer likes coffee' }))), 'missing_reason', 'free text');
  eq(await errOf(apply(s, ALICE, { kind: 'automatic_categorization' }, autoRows(rs, { category: 'Dining', category_source: 'ai' }, i => i === 0 ? { reason: 'ai_suggestion' } : {}))), 'missing_reason', 'one row missing');
  for (const r of rs) eq((await row(r.id)).category, 'Uncategorized', 'unchanged'); eq(await histCount(), n0, 'no records'); await s.end();
});
await test('N', 'no invented reasons: paths without context record reason NULL; the table refuses an automatic record without a reason', async () => {
  const s = await svc(); const [r] = await fresh(ALICE, 1);
  await s.query("update public.transactions set category = 'Dining' where id = $1", [r.id]);
  const h = (await hist('transaction_id = $1', [r.id]))[0]; eq([h.change_kind, h.reason, h.rule_id], ['server_unattributed', null, null], 'honest');
  const e = await errOf(admin.query(`insert into public.transaction_change_history (user_id, seq, transaction_id, change_kind, db_role, previous_values, new_values, hash) values ($1, 999999, gen_random_uuid(), 'automatic_categorization', 'x', '{}', '{}', 'x')`, [ALICE]));
  assert(/check constraint/.test(e || ''), e); await s.end();
});
await test('N', 'category merge: its own source, needs the signed confirmation, never moves a customer-approved row, undoable', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 2, { category: 'Coffee', source: 'ai' }); const [mine] = await fresh(ALICE, 1, { category: 'Coffee', source: 'user_edit' });
  eq(await errOf(apply(s, ALICE, { kind: 'category_merge', action: 'merge_categories' }, rowsFor(rs, { category: 'Dining', category_source: 'tag_confirmed' }))), 'missing_confirmation', 'unsigned');
  eq(await errOf(apply(s, ALICE, ctxConfirmed({ kind: 'category_merge' }), rowsFor([...rs, mine], { category: 'Dining', category_source: 'tag_confirmed' }))), 'protected_row', 'customer choice kept');
  const ctx = ctxConfirmed({ kind: 'category_merge', action: 'merge_categories' });
  await apply(s, ALICE, ctx, rowsFor(rs, { category: 'Dining', category_source: 'tag_confirmed' }));
  eq((await hist('transaction_id = $1', [rs[0].id]))[0].change_kind, 'category_merge', 'kind');
  eq((await revert(s, ALICE, ctx.proposal_ref, ctxConfirmed(), nodeFingerprint(rs.map(r => r.id)))).reverted, 2, 'undoable');
  eq((await row(mine.id)).category, 'Coffee', 'mine untouched'); await s.end();
});
await test('N', 'REPLAY: the same confirmation cannot be applied twice — not even after an undo restored the rows', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 2); const ctx = ctxConfirmed();
  const rows = rowsFor(rs, { category: 'Dining', category_source: 'tag_confirmed' });
  await apply(s, ALICE, ctx, rows);
  await revert(s, ALICE, ctx.proposal_ref, ctxConfirmed(), nodeFingerprint(rs.map(r => r.id)));
  for (const r of rs) eq((await row(r.id)).category, 'Uncategorized', 'restored: the snapshot matches again');
  eq(await errOf(apply(s, ALICE, ctx, rows)), 'replayed_confirmation', 'replay refused');
  for (const r of rs) eq((await row(r.id)).category, 'Uncategorized', 'still restored'); await s.end();
});
await test('N', 'REPLAY: two concurrent uses of one confirmation on different rows → exactly one applies', async () => {
  const [a, b] = [await svc(), await svc()]; const r1 = await fresh(ALICE, 1); const r2 = await fresh(ALICE, 1); const ctx = ctxConfirmed();
  await a.query('begin'); await apply(a, ALICE, ctx, rowsFor(r1, { category: 'Dining', category_source: 'tag_confirmed' }));
  const pb = errOf(apply(b, ALICE, ctx, rowsFor(r2, { category: 'Dining', category_source: 'tag_confirmed' })));
  await new Promise(x => setTimeout(x, 400)); await a.query('commit');
  eq(await pb, 'replayed_confirmation', 'second refused'); eq((await row(r2[0].id)).category, 'Uncategorized', 'not applied');
  await a.end(); await b.end();
});
await test('N', 'REPLAY: an undo confirmation cannot be used twice', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 1); const c1 = ctxConfirmed(); const fp = nodeFingerprint([rs[0].id]); const undoCtx = ctxConfirmed();
  await apply(s, ALICE, c1, rowsFor(rs, { category: 'Dining', category_source: 'tag_confirmed' }));
  await revert(s, ALICE, c1.proposal_ref, undoCtx, fp);
  const c2 = ctxConfirmed(); await apply(s, ALICE, c2, rowsFor([await row(rs[0].id)], { category: 'Travel', category_source: 'tag_confirmed' }));
  eq(await errOf(revert(s, ALICE, c2.proposal_ref, undoCtx, fp)), 'replayed_confirmation', 'reused undo confirmation'); await s.end();
});
await test('N', 'undo APPENDS: the original records are byte-identical afterwards and still present', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 2); const ctx = ctxConfirmed();
  await apply(s, ALICE, ctx, rowsFor(rs, { category: 'Dining', category_source: 'tag_confirmed' }));
  const before = (await admin.query("select to_jsonb(h) j from public.transaction_change_history h where proposal_ref = $1 order by seq", [ctx.proposal_ref])).rows.map(x => JSON.stringify(x.j));
  const n0 = await histCount();
  await revert(s, ALICE, ctx.proposal_ref, ctxConfirmed(), nodeFingerprint(rs.map(r => r.id)));
  const after = (await admin.query("select to_jsonb(h) j from public.transaction_change_history h where proposal_ref = $1 order by seq", [ctx.proposal_ref])).rows.map(x => JSON.stringify(x.j));
  eq(after, before, 'originals unchanged'); eq(await histCount(), n0 + 2, 'two new undo events'); await s.end();
});

// ═════ T. Tamper evidence — what the hash chain does and does NOT prove ═════
const KEY = 'synthetic-test-key-not-a-secret'; const sign = (u, seq, h) => createHmac('sha256', KEY).update(`${u}|${seq}|${h}`).digest('hex');
const DAVE = '00000000-0000-4000-8000-0000000da7e0';
async function checkpointHead(s, user) {
  const head = (await admin.query('select seq, hash from public.transaction_change_history where user_id = $1 order by seq desc limit 1', [user])).rows[0];
  await s.query('select public.record_history_checkpoint($1, $2, $3, $4, $5)', [user, head.seq, head.hash, sign(user, head.seq, head.hash), 'k1']);
  return head;
}
// What the server would do: chain check + every checkpoint's signature (with its key) + hash still matches.
async function serverVerify(s, user) {
  const chain = (await s.query('select public.verify_transaction_change_history($1) v', [user])).rows[0].v;
  const cps = (await s.query('select * from public.history_checkpoint_status($1)', [user])).rows;
  const badSig = cps.filter(c => c.signature !== sign(user, c.seq, c.signed_hash)).length;
  const moved = cps.filter(c => !c.hash_matches).length;
  return { chainOk: chain.ok, checkpoints: cps.length, badSig, moved, ok: chain.ok && badSig === 0 && moved === 0 && cps.length > 0 };
}
await test('T', 'the chain covers the rule identity and reason: editing either on a record is detected', async () => {
  const ERIN = '00000000-0000-4000-8000-0000000e5140'; const s = await svc(); const rs = await fresh(ERIN, 2);
  await apply(s, ERIN, { kind: 'automatic_categorization', action: 'apply_category_rules' }, autoRows(rs, { category: 'Groceries', category_source: 'merchant_rule' }, { reason: 'merchant_rule', rule_id: 'rule:1' }));
  eq((await admin.query('select public.verify_transaction_change_history($1) v', [ERIN])).rows[0].v.ok, true, 'ok before');
  await admin.query('alter table public.transaction_change_history disable trigger tch_append_only');
  await admin.query("update public.transaction_change_history set rule_id = 'rule:999' where user_id = $1 and seq = 1", [ERIN]);
  const v1 = (await admin.query('select public.verify_transaction_change_history($1) v', [ERIN])).rows[0].v;
  await admin.query("update public.transaction_change_history set rule_id = 'rule:1', reason = 'learned_memory' where user_id = $1 and seq = 1", [ERIN]);
  const v2 = (await admin.query('select public.verify_transaction_change_history($1) v', [ERIN])).rows[0].v;
  await admin.query('alter table public.transaction_change_history enable trigger tch_append_only');
  eq([v1.ok, Number(v1.first_broken_seq), v2.ok, Number(v2.first_broken_seq)], [false, 1, false, 1], 'rule and reason edits detected'); await s.end();
});
await test('T', 'baseline: a fresh chain with a signed checkpoint verifies', async () => {
  const s = await svc(); const rs = await fresh(DAVE, 3);
  for (const r of rs) await apply(s, DAVE, ctxConfirmed(), rowsFor([r], { category: 'Dining', category_source: 'tag_confirmed' }));
  await checkpointHead(s, DAVE); eq((await serverVerify(s, DAVE)).ok, true, 'ok'); await s.end();
});
await test('T', 'LIMIT (honest): an attacker with database-owner access who edits a record AND recomputes every later hash passes the chain check alone', async () => {
  await admin.query('alter table public.transaction_change_history disable trigger tch_append_only');
  await admin.query(`update public.transaction_change_history set new_values = '{"category":"Forged"}' where user_id = $1 and seq = 2`, [DAVE]);
  await admin.query(`do $$ declare h record; v_prev text := null; begin
    for h in select * from public.transaction_change_history where user_id = '${DAVE}' order by seq loop
      update public.transaction_change_history set prev_hash = v_prev, hash = public.tch_record_hash(h.user_id, h.seq, h.transaction_id, h.change_kind, h.action, h.db_role, h.actor_user_id,
        h.session_id, h.proposal_ref, h.confirm_ref, h.proposal_fingerprint, h.reverts_id, h.rule_id, h.reason, h.previous_values, h.new_values, v_prev) where id = h.id
      returning hash into v_prev;
    end loop; end $$`);
  await admin.query('alter table public.transaction_change_history enable trigger tch_append_only');
  const chain = (await admin.query('select public.verify_transaction_change_history($1) v', [DAVE])).rows[0].v;
  eq(chain.ok, true, 'the chain alone is fooled'); return 'documented: the chain proves order and detects naive edits, not a privileged rewrite';
});
await test('T', '…but the signed checkpoint catches that rewrite (the signed head no longer matches)', async () => {
  const s = await svc(); const v = await serverVerify(s, DAVE);
  eq([v.chainOk, v.moved > 0, v.ok], [true, true, false], 'detected'); await s.end();
});
await test('T', '…and a forged checkpoint without the server key fails the signature check; a checkpoint of a non-matching hash is refused', async () => {
  const s = await svc(); const head = (await admin.query('select seq, hash from public.transaction_change_history where user_id = $1 order by seq desc limit 1', [DAVE])).rows[0];
  await admin.query(`insert into public.transaction_change_history_checkpoints (user_id, seq, hash, signature, key_id) values ($1, $2, $3, $4, 'k1')`, [DAVE, head.seq, head.hash, 'f'.repeat(64)]);
  eq((await serverVerify(s, DAVE)).badSig > 0, true, 'forged signature detected');
  eq(await errOf(s.query('select public.record_history_checkpoint($1, $2, $3, $4, $5)', [DAVE, head.seq, 'deadbeef', sign(DAVE, head.seq, 'deadbeef'), 'k1'])), 'stale_checkpoint', 'refused');
  const cl = await client(DAVE);
  assert(/permission denied/.test(await errOf(cl.query('select public.record_history_checkpoint($1, $2, $3, $4, $5)', [DAVE, head.seq, head.hash, sign(DAVE, head.seq, head.hash), 'k1'])) || ''), 'browser');
  assert(/permission denied/.test(await errOf(cl.query('select 1 from public.transaction_change_history_checkpoints')) || ''), 'browser read');
  assert(/append-only/.test(await errOf(admin.query('delete from public.transaction_change_history_checkpoints')) || ''), 'checkpoints append-only');
  await s.end(); await cl.end();
});

// ═════ V. Architecture HQ R1–R4 ═════
await test('V', 'R4: equal-part splits (50/50, three equal parts) succeed under the UNIQUE NOT NULL dedupe hash; every row has its own hash', async () => {
  const s = await svc();
  for (const parts of [[50, 50], [10, 10, 10]]) {
    const [r] = await fresh(ALICE, 1); const total = parts.reduce((a, b) => a + b, 0);
    await admin.query('update public.transactions set amount = $2 where id = $1', [r.id, -total]);
    const orig = await row(r.id);
    const out = await splitCall(s, ALICE, r.id, { amount: -total, category_source: 'none' }, parts.map((a, i) => ({ amount: a, category: 'Part ' + i })));
    const hashes = (await admin.query('select hash from public.transactions where id = any($1::uuid[])', [[r.id, ...out.created]])).rows.map(x => x.hash);
    eq(new Set(hashes).size, parts.length, 'distinct hashes'); assert(hashes.includes(orig.hash), 'original keeps its hash');
    eq(await sumOf([r.id, ...out.created]), -total, 'total');
  }
  await s.end();
});
await test('V', 'R4: if the live key were (user, merchant, amount) instead, an equal split fails ATOMICALLY (nothing changed) — run the definition query before the owner run', async () => {
  await admin.query("create unique index test_alt_dedupe on public.transactions (user_id, merchant_name, amount) where merchant_name = 'Alt Key Synthetic'");
  try {
    const s = await svc(); const [r] = await fresh(CAROL, 1, { merchant: 'Alt Key Synthetic' }); await admin.query('update public.transactions set amount = -40 where id = $1', [r.id]);
    const n0 = await histCount();
    const e = await errOf(splitCall(s, CAROL, r.id, { amount: -40, category_source: 'none' }, [{ amount: 20, category: 'A' }, { amount: 20, category: 'B' }]));
    assert(/duplicate key/.test(e || ''), e); eq(Number((await row(r.id)).amount), -40, 'unchanged'); eq(await histCount(), n0, 'no records'); await s.end();
  } finally { await admin.query('drop index test_alt_dedupe'); }
});
await test('V', 'R3: an empty or null protected list cannot disable protection (database-owned list; callers can only add)', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 1, { category: 'Gifts', source: 'tag_confirmed' });
  for (const list of [[], null]) {
    const e = await errOf(s.query('select public.apply_transaction_correction($1, $2, $3, $4, $5) r', [ALICE, ctxConfirmed(), JSON.stringify(rowsFor(rs, { category: 'Dining', category_source: 'tag_confirmed' })), nodeFingerprint([rs[0].id]), list]));
    eq(e, 'protected_row', JSON.stringify(list));
  }
  const [x] = await fresh(ALICE, 1, { source: 'custom_lock' });
  eq(await errOf(s.query('select public.apply_transaction_correction($1, $2, $3, $4, $5) r', [ALICE, ctxConfirmed(), JSON.stringify(rowsFor([x], { category: 'Dining', category_source: 'tag_confirmed' })), nodeFingerprint([x.id]), ['custom_lock']])), 'protected_row', 'caller may add');
  await s.end();
});
await test('V', 'R1: the health check reports every guarding trigger; a disabled one is named', async () => {
  const s = await svc();
  eq((await s.query('select public.transaction_history_health() h')).rows[0].h, { ok: true, problems: [] }, 'healthy');
  await admin.query('alter table public.transactions disable trigger transaction_change_history_record');
  const h = (await s.query('select public.transaction_history_health() h')).rows[0].h;
  await admin.query('alter table public.transactions enable trigger transaction_change_history_record');
  eq([h.ok, h.problems.length, h.problems[0].table, h.problems[0].trigger, h.problems[0].state], [false, 1, 'transactions', 'transaction_change_history_record', 'disabled'], 'named');
  // ENABLE REPLICA: fires only in replica mode, so off in normal operation — must be reported, never ok
  await admin.query('alter table public.transaction_change_history enable replica trigger tch_append_only');
  const hr = (await s.query('select public.transaction_history_health() h')).rows[0].h;
  await admin.query('alter table public.transaction_change_history enable trigger tch_append_only');
  eq([hr.ok, hr.problems.length, hr.problems[0].trigger, hr.problems[0].state], [false, 1, 'tch_append_only', 'replica_only'], 'replica-only reported');
  await admin.query('alter table public.transactions enable always trigger transaction_owner_immutable');
  const ha = (await s.query('select public.transaction_history_health() h')).rows[0].h;
  await admin.query('alter table public.transactions enable trigger transaction_owner_immutable');
  eq(ha.ok, true, "'always' is healthy");
  eq((await s.query('select public.transaction_history_health() h')).rows[0].h.ok, true, 'healthy again');
  // MISSING: drop one guarding trigger (all others healthy) → ok:false, state missing; then restore it
  await admin.query('drop trigger tcc_no_truncate on public.transaction_correction_confirmations');
  const hm = (await s.query('select public.transaction_history_health() h')).rows[0].h;
  await admin.query('create trigger tcc_no_truncate before truncate on public.transaction_correction_confirmations for each statement execute function public.tch_block_mutation()');
  eq([hm.ok, hm.problems.length, hm.problems[0].trigger, hm.problems[0].state], [false, 1, 'tcc_no_truncate', 'missing'], 'missing reported, ok false');
  // ALL MISSING: the same check over a list where nothing exists is false, never NULL
  const allMissing = (await admin.query("select coalesce(bool_and(coalesce(t.tgenabled in ('O', 'A'), false)), false) ok from (values ('nope_1'), ('nope_2')) w(name) left join pg_trigger t on t.tgname = w.name")).rows[0].ok;
  const empty = (await admin.query("select coalesce(bool_and(coalesce(t.tgenabled in ('O', 'A'), false)), false) ok from (select null::text name where false) w left join pg_trigger t on t.tgname = w.name")).rows[0].ok;
  eq([allMissing, empty], [false, false], 'all-missing and empty are false');
  eq((await s.query('select public.transaction_history_health() h')).rows[0].h.ok, true, 'healthy after restore');
  const cl = await client(ALICE); assert(/permission denied/.test(await errOf(cl.query('select public.transaction_history_health()')) || ''), 'browser'); await cl.end();
  await s.end();
});
await test('V', 'R2: an owner who deletes the newest records AND their checkpoint passes every in-database check; only the EXTERNAL anchor detects it', async () => {
  const FRAN = '00000000-0000-4000-8000-00000000f4a0'; const s = await svc(); const rs = await fresh(FRAN, 4);
  await apply(s, FRAN, ctxConfirmed(), rowsFor(rs.slice(0, 2), { category: 'Dining', category_source: 'tag_confirmed' }));
  await checkpointHead(s, FRAN);
  await apply(s, FRAN, ctxConfirmed(), rowsFor(rs.slice(2), { category: 'Travel', category_source: 'tag_confirmed' }));
  const external = await checkpointHead(s, FRAN); // the server ALSO keeps this signed head outside the database
  const externalSig = sign(FRAN, external.seq, external.hash);
  // owner: removes the newest records and the newest checkpoint (purge GUC is owner-settable)
  await admin.query('begin');
  await admin.query("select set_config('xai.tch_purge_user', $1, true)", [FRAN]);
  await admin.query('delete from public.transaction_change_history where user_id = $1 and seq > 2', [FRAN]);
  await admin.query('delete from public.transaction_change_history_checkpoints where user_id = $1 and seq > 2', [FRAN]);
  await admin.query('commit');
  const v = await serverVerify(s, FRAN);
  eq(v.ok, true, 'every in-database check passes (shorter, valid chain; remaining checkpoint matches)');
  const head = (await admin.query('select max(seq) m from public.transaction_change_history where user_id = $1', [FRAN])).rows[0].m;
  const anchorOk = externalSig === sign(FRAN, external.seq, external.hash) && Number(head) >= Number(external.seq);
  eq(anchorOk, false, 'external anchor: the database head is behind the signed external head → detected');
  await s.end(); return 'claim narrowed accordingly; external anchor required in integration';
});

// ═════ G. Integrity of the trail ═════
await test('G', 'every transaction: the latest record equals the current row (orphan records = 0, missing records = 0)', async () => {
  const q = await admin.query(`
    with latest as (select distinct on (user_id, transaction_id) * from public.transaction_change_history where user_id not in ('00000000-0000-4000-8000-0000000da7e0', '00000000-0000-4000-8000-0000000e5140', '00000000-0000-4000-8000-00000000f4a0') order by user_id, transaction_id, seq desc)
    select count(*) filter (where exists (select 1 from jsonb_each(l.new_values) e where to_jsonb(t) ? e.key and (to_jsonb(t) -> e.key) is distinct from e.value)) as orphans,
           count(*) as transactions_with_history
      from latest l join public.transactions t on t.id = l.transaction_id`);
  eq(Number(q.rows[0].orphans), 0, 'orphans'); return `${q.rows[0].transactions_with_history} transactions checked`;
});
await test('G', 'chain verifies for every customer; a tampered record is detected (first broken seq)', async () => {
  for (const u of [ALICE, BOB, CAROL]) eq((await admin.query(`select public.verify_transaction_change_history($1) v`, [u])).rows[0].v.ok, true, u);
  await admin.query(`alter table public.transaction_change_history disable trigger tch_append_only`);
  await admin.query(`update public.transaction_change_history set new_values = '{"category":"Tampered"}' where user_id = $1 and seq = 5`, [CAROL]);
  await admin.query(`alter table public.transaction_change_history enable trigger tch_append_only`);
  const v = (await admin.query(`select public.verify_transaction_change_history($1) v`, [CAROL])).rows[0].v;
  eq([v.ok, Number(v.first_broken_seq)], [false, 5], 'detected');
});
await test('G', 'account deletion purge removes only that customer\'s history (service role only)', async () => {
  const s = await svc(); const bob0 = (await hist('user_id = $1', [BOB])).length; const alice0 = (await hist('user_id = $1', [ALICE])).length;
  const n = Number((await s.query(`select public.purge_transaction_change_history($1) n`, [BOB])).rows[0].n);
  eq(n, bob0, 'purged'); eq((await hist('user_id = $1', [BOB])).length, 0, 'bob gone'); eq((await hist('user_id = $1', [ALICE])).length, alice0, 'alice kept');
  await s.end();
});

// ═════ P. Performance (synthetic) ═════
await test('P', 'import-scale categorization: one statement updating 5,000 rows (server path) → 5,000 records', async () => {
  const ids = []; for (let i = 0; i < 5000; i++) ids.push(randomUUID());
  await admin.query(`insert into public.transactions (id, user_id, category, category_source, type, hash) select x, $2, 'Uncategorized', 'none', 'expense', md5(x::text) from unnest($1::uuid[]) x`, [ids, ALICE]);
  const s = await svc(); const t = Date.now();
  await s.query(`update public.transactions set category = 'Dining', category_source = 'ai' where id = any($1::uuid[])`, [ids]);
  const ms = Date.now() - t; eq(Number((await admin.query(`select count(*) from public.transaction_change_history where transaction_id = any($1::uuid[])`, [ids])).rows[0].count), 5000, 'records');
  await s.end(); return `${ms} ms (${(ms / 5000).toFixed(2)} ms/row)`;
});
await test('P', 'one confirmed Tag batch of 1,000 rows through the function', async () => {
  const rs = await fresh(BOB, 1000); const s = await svc(); const t = Date.now();
  await apply(s, BOB, ctxConfirmed(), rowsFor(rs, { category: 'Dining', category_source: 'tag_chat' }));
  const ms = Date.now() - t; await s.end(); return `${ms} ms`;
});

// ═════ B2. Real server crash ═════
await test('B', 'SERVER CRASH: postgres process force-killed during an open correction → after restart (crash recovery) nothing changed, no record; a committed one survives', async () => {
  const s = await svc(); const rs = await fresh(ALICE, 3); const [done] = await fresh(ALICE, 1);
  await apply(s, ALICE, ctxConfirmed(), rowsFor([done], { category: 'Dining', category_source: 'tag_chat' })); // committed
  const n0 = await histCount();
  await s.query('begin'); await apply(s, ALICE, ctxConfirmed(), rowsFor(rs, { category: 'Travel', category_source: 'tag_chat' }));
  const pmPid = Number(readFileSync(join(DIR, 'postmaster.pid'), 'utf8').split(String.fromCharCode(10))[0].trim());
  process.kill(pmPid, 'SIGKILL'); // hard kill: no shutdown, no checkpoint; workers exit on postmaster death
  for (let i = 0; i < 40; i++) { try { const probe = await conn(); await probe.end(); await new Promise(r => setTimeout(r, 250)); } catch { break; } }
  await new Promise(r => setTimeout(r, 1500));
  try { rmSync(join(DIR, 'postmaster.pid'), { force: true }); } catch {}
  await server.start();
  admin = await conn();
  for (const r of rs) eq((await row(r.id)).category, 'Uncategorized', 'open correction gone');
  eq((await row(done.id)).category, 'Dining', 'committed survives');
  eq(await histCount(), n0, 'no records for the lost correction');
  eq((await admin.query(`select public.verify_transaction_change_history($1) v`, [ALICE])).rows[0].v.ok, true, 'chain intact');
  return 'postmaster pid ' + pmPid + ' killed; recovered';
});

// ═════ R. Rollback plan ═════
await test('R', 'rollback removes triggers and functions, keeps the history; app writes keep working; re-apply continues the chains', async () => {
  const n0 = await histCount();
  await admin.query(`drop trigger test_tx_faults on public.transactions`);
  await admin.query(`drop trigger test_insert_faults on public.transactions`);
  await admin.query(ROLLBACK);
  const left = (await admin.query(`select count(*) from pg_proc where proname in ('apply_transaction_correction','revert_transaction_correction','tch_record_change','tch_record_insert','tch_append_record','split_transaction','tch_owner_immutable','verify_transaction_change_history','purge_transaction_change_history')`)).rows[0].count;
  eq(Number(left), 0, 'functions gone');
  const [r] = await fresh(ALICE, 1); const s = await svc();
  await s.query(`update public.transactions set category = 'Dining' where id = $1`, [r.id]);
  eq((await row(r.id)).category, 'Dining', 'writes work'); eq(await histCount(), n0, 'history kept, nothing new');
  for (const t of ['transaction_change_history', 'transaction_change_history_checkpoints', 'transaction_correction_confirmations'])
    eq(Number((await admin.query('select count(*) from pg_tables where schemaname = $1 and tablename = $2', ['public', t])).rows[0].count), 1, 'kept: ' + t);
  await admin.query(MIGRATION);
  await s.query(`update public.transactions set category = 'Travel' where id = $1`, [r.id]);
  eq((await admin.query(`select public.verify_transaction_change_history($1) v`, [ALICE])).rows[0].v.ok, true, 'chain continues');
  eq(await histCount(), n0 + 1, 'recording again'); await s.end();
});

// ── Report ── (written before cleanup; cleanup failures never hide results)
const pass = results.filter(r => r.ok).length;
const lines = results.map(r => `| ${r.group} | ${r.ok ? 'PASS' : '**FAIL**'} | ${r.name} | ${r.ms} | ${r.note.replace(/\|/g, '/')} |`);
writeFileSync('./atomic-results.md', `PostgreSQL 17.12 (embedded, disposable), ${new Date().toISOString()}\n\n**${pass}/${results.length} passed**\n\n| Group | Result | Test | ms | Note |\n|---|---|---|---|---|\n${lines.join('\n')}\n`);
console.log(`${pass}/${results.length} passed`);
for (const r of results.filter(r => !r.ok)) console.log('FAIL', r.group, r.name, '::', r.note);
try { await admin.end(); } catch {}
try { await Promise.race([server.stop(), new Promise(r => setTimeout(r, 8000))]); } catch {}
process.exit(pass === results.length ? 0 : 1);
