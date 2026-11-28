-- Tag HQ: atomic transaction corrections with a reliable change record (owner "CORRECTION HISTORY
-- INTEGRITY", 2026-11-28).
--
-- STATUS: prepared locally for OWNER REVIEW. NOT applied to any shared, staging or production
-- database. Do not run without the owner's explicit migration GO.
--
-- Why: today (no migration) Tag writes the change record FIRST, then updates the transaction, then
-- VOIDS the record if the update did not apply. A crash or a failed void between those steps can still
-- leave a record of a change that never happened. Here the change and its record are ONE database
-- transaction: both happen, or neither does.
--
-- What this adds (all server-side; called only by Netlify functions with the service role):
--   1. public.transaction_change_history — append-only, hash-chained per customer (Integrity Part 3).
--   2. public.tag_apply_category_change(...) — locks the customer's rows, checks ownership, checks the
--      proposal is not stale (every row still exactly as the proposal saw it, and the row set matches
--      the signed fingerprint), refuses protected rows for automatic/Tag kinds, updates the rows and
--      appends the records — all or nothing.
--   2b. public.tag_apply_type_change(...) — the drawer's income/expense (DIRECTION) change + record, atomic.
--   3. public.tag_revert_change(...) — atomic undo of one confirmed change (by its receipt): only if
--      every row is still exactly as that change left it; appends 'tag_revert' records bound to the
--      originals; all or nothing.
--   4. public.tag_verify_change_history(user) — read-only chain check (first broken record, if any).
--
-- Rollback (only if needed; keeps the history by default — the records are the customer's audit trail):
--   begin;
--   drop function if exists public.tag_verify_change_history(uuid);
--   drop function if exists public.tag_revert_change(uuid, text, text, text);
--   drop function if exists public.tag_apply_type_change(uuid, uuid, text, text, text, text, text);
--   drop function if exists public.tag_apply_category_change(uuid, text, text, text, jsonb, text, text[]);
--   -- the application falls back to the current history-first path (tag_activity_log), unchanged.
--   -- Only with a separate owner decision (after exporting it):
--   --   drop trigger if exists transaction_change_history_append_only on public.transaction_change_history;
--   --   drop function if exists public.transaction_change_history_block_mutation();
--   --   drop table if exists public.transaction_change_history;
--   commit;

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ── 1. Append-only, hash-chained change history ──────────────────────────────
create table if not exists public.transaction_change_history (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  seq bigint not null,                              -- per-customer sequence (chain order)
  transaction_id uuid not null,
  change_kind text not null check (change_kind in ('customer_edit', 'customer_type_change', 'tag_confirmed', 'tag_revert')),
  action text not null,                             -- e.g. bulk_move_category, save_merchant_rule, customer_edit
  receipt_ref text,                                 -- the signed proposal turn (client message id)
  reverts_id bigint references public.transaction_change_history(id),
  previous_category text,
  previous_subcategory text,
  previous_source text,
  new_category text,
  new_subcategory text,
  new_source text,
  previous_type text,                               -- income / expense (type changes only)
  new_type text,
  created_at timestamptz not null default now(),
  prev_hash text,
  hash text not null,
  unique (user_id, seq)
);
create index if not exists transaction_change_history_tx on public.transaction_change_history (user_id, transaction_id, seq);
create index if not exists transaction_change_history_receipt on public.transaction_change_history (user_id, receipt_ref);
create unique index if not exists transaction_change_history_one_revert on public.transaction_change_history (reverts_id) where reverts_id is not null;

-- Customers may READ their own history; nobody writes it except the functions below (service role).
alter table public.transaction_change_history enable row level security;
revoke all on table public.transaction_change_history from public, anon, authenticated;
grant select on table public.transaction_change_history to authenticated;
drop policy if exists transaction_change_history_owner_read on public.transaction_change_history;
create policy transaction_change_history_owner_read on public.transaction_change_history
  for select to authenticated using (user_id = auth.uid());

-- Append-only, for every role (including the service role): no UPDATE or DELETE, ever.
create or replace function public.transaction_change_history_block_mutation()
returns trigger language plpgsql as $$
begin
  raise exception 'transaction_change_history is append-only' using errcode = 'P0001';
end $$;
drop trigger if exists transaction_change_history_append_only on public.transaction_change_history;
create trigger transaction_change_history_append_only
  before update or delete on public.transaction_change_history
  for each row execute function public.transaction_change_history_block_mutation();

-- Canonical text of one record for the chain (stable field order; nulls explicit).
create or replace function public.tch_record_text(
  p_user uuid, p_seq bigint, p_tx uuid, p_kind text, p_action text, p_receipt text, p_reverts bigint,
  p_pc text, p_ps text, p_psrc text, p_nc text, p_ns text, p_nsrc text, p_pt text, p_nt text, p_prev_hash text
) returns text language sql immutable as $$
  select concat_ws('|', p_user::text, p_seq::text, p_tx::text, p_kind, p_action, coalesce(p_receipt, '∅'), coalesce(p_reverts::text, '∅'),
    coalesce(p_pc, '∅'), coalesce(p_ps, '∅'), coalesce(p_psrc, '∅'), coalesce(p_nc, '∅'), coalesce(p_ns, '∅'), coalesce(p_nsrc, '∅'),
    coalesce(p_pt, '∅'), coalesce(p_nt, '∅'), coalesce(p_prev_hash, '∅'))
$$;

-- Append one record to the customer's chain. Caller holds the customer's advisory lock.
create or replace function public.tch_append(
  p_user uuid, p_tx uuid, p_kind text, p_action text, p_receipt text, p_reverts bigint,
  p_pc text, p_ps text, p_psrc text, p_nc text, p_ns text, p_nsrc text, p_pt text default null, p_nt text default null
) returns bigint language plpgsql set search_path = public, pg_temp as $$
declare v_seq bigint; v_prev text; v_hash text; v_id bigint;
begin
  select seq, hash into v_seq, v_prev from public.transaction_change_history where user_id = p_user order by seq desc limit 1;
  v_seq := coalesce(v_seq, 0) + 1;
  v_hash := encode(sha256(convert_to(public.tch_record_text(p_user, v_seq, p_tx, p_kind, p_action, p_receipt, p_reverts, p_pc, p_ps, p_psrc, p_nc, p_ns, p_nsrc, p_pt, p_nt, v_prev), 'UTF8')), 'hex');
  insert into public.transaction_change_history (user_id, seq, transaction_id, change_kind, action, receipt_ref, reverts_id,
    previous_category, previous_subcategory, previous_source, new_category, new_subcategory, new_source, previous_type, new_type, prev_hash, hash)
  values (p_user, v_seq, p_tx, p_kind, p_action, p_receipt, p_reverts, p_pc, p_ps, p_psrc, p_nc, p_ns, p_nsrc, p_pt, p_nt, v_prev, v_hash)
  returning id into v_id;
  return v_id;
end $$;

-- Fingerprint of a row-id set: identical to tagProposals.scopeFingerprint (sha256 of the sorted ids
-- joined with ',', first 16 hex chars).
create or replace function public.tch_fingerprint(p_ids uuid[]) returns text language sql immutable as $$
  select case when coalesce(array_length(p_ids, 1), 0) = 0 then 'none'
    else left(encode(sha256(convert_to(array_to_string(array(select x::text from unnest(p_ids) x order by 1), ','), 'UTF8')), 'hex'), 16) end
$$;

-- ── 2. Atomic category change + record ───────────────────────────────────────
-- p_rows: jsonb array of { id, expected_category, expected_subcategory, expected_source,
--                          new_category, new_subcategory, new_source }
--   expected_* = the row exactly as the signed proposal (or the drawer) saw it.
-- p_expected_fingerprint: the signed proposal's fingerprint (tch_fingerprint of the ids); pass NULL
--   for a single customer edit (its expected_* snapshot is the stale check).
-- p_protected_sources: sources an automatic / Tag change must never overwrite (PROTECTED_SOURCES);
--   ignored for change_kind 'customer_edit' (the customer may change their own choice).
-- Raises (whole call rolls back; nothing changes): invalid_request, stale_proposal, not_owned,
--   stale_row, protected_row.
create or replace function public.tag_apply_category_change(
  p_user_id uuid, p_action text, p_receipt_ref text, p_kind text, p_rows jsonb, p_expected_fingerprint text, p_protected_sources text[]
) returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare
  v_ids uuid[]; v_n int; v_locked int; r jsonb; t record; v_hist bigint; v_hist_ids bigint[] := '{}';
begin
  if p_user_id is null or p_kind not in ('customer_edit', 'tag_confirmed') or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'invalid_request' using errcode = 'P0001';
  end if;
  v_n := jsonb_array_length(p_rows);
  if v_n = 0 or v_n > 5000 then raise exception 'invalid_request' using errcode = 'P0001'; end if;
  select array_agg((e->>'id')::uuid) into v_ids from jsonb_array_elements(p_rows) e;
  if (select count(distinct x) from unnest(v_ids) x) <> v_n then raise exception 'invalid_request' using errcode = 'P0001'; end if;

  -- Stale proposal: the row set must be exactly the one the customer confirmed.
  if p_expected_fingerprint is not null and public.tch_fingerprint(v_ids) <> p_expected_fingerprint then
    raise exception 'stale_proposal' using errcode = 'P0001';
  end if;

  -- One customer at a time (chain order), then lock the rows. Ownership: every row is this customer's.
  perform pg_advisory_xact_lock(hashtextextended('tch:' || p_user_id::text, 0));
  select count(*) into v_locked from (select 1 from public.transactions where id = any(v_ids) and user_id = p_user_id for update) s;
  if v_locked <> v_n then raise exception 'not_owned' using errcode = 'P0001'; end if;

  for r in select * from jsonb_array_elements(p_rows) loop
    select id, category, subcategory, category_source into t from public.transactions where id = (r->>'id')::uuid and user_id = p_user_id;
    -- Stale row: exactly as the proposal saw it (category, subcategory, source).
    if t.category is distinct from (r->>'expected_category') or t.subcategory is distinct from (r->>'expected_subcategory')
       or t.category_source is distinct from (r->>'expected_source') then
      raise exception 'stale_row' using errcode = 'P0001';
    end if;
    -- A Tag change never overwrites a protected (customer / unverified-origin) row.
    if p_kind = 'tag_confirmed' and lower(coalesce(t.category_source, '')) = any(coalesce(p_protected_sources, '{}')) then
      raise exception 'protected_row' using errcode = 'P0001';
    end if;
    update public.transactions
       set category = r->>'new_category',
           subcategory = r->>'new_subcategory',
           category_source = r->>'new_source',
           updated_at = now()
     where id = t.id and user_id = p_user_id;
    v_hist := public.tch_append(p_user_id, t.id, p_kind, p_action, p_receipt_ref, null,
      t.category, t.subcategory, t.category_source, r->>'new_category', r->>'new_subcategory', r->>'new_source');
    v_hist_ids := v_hist_ids || v_hist;
  end loop;
  return jsonb_build_object('applied', v_n, 'history_ids', to_jsonb(v_hist_ids));
end $$;

-- ── 2b. Atomic type (direction) change + record ─────────────────────────────
-- The customer's income/expense change from the drawer. p_expected_type = the type the drawer showed
-- (stale check). When switching to income the category is set to p_set_category / p_set_source (today
-- 'Income' / 'user_type_fix'), exactly as tag-action fix_type does now.
-- Raises: invalid_request, not_owned, stale_row.
create or replace function public.tag_apply_type_change(
  p_user_id uuid, p_tx uuid, p_expected_type text, p_new_type text, p_set_category text, p_set_source text, p_receipt_ref text
) returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare t record; v_hist bigint;
begin
  if p_user_id is null or p_tx is null or p_new_type not in ('income', 'expense') then raise exception 'invalid_request' using errcode = 'P0001'; end if;
  perform pg_advisory_xact_lock(hashtextextended('tch:' || p_user_id::text, 0));
  select id, type, category, subcategory, category_source into t from public.transactions where id = p_tx and user_id = p_user_id for update;
  if not found then raise exception 'not_owned' using errcode = 'P0001'; end if;
  if lower(coalesce(t.type, 'expense')) is distinct from lower(coalesce(p_expected_type, 'expense')) then raise exception 'stale_row' using errcode = 'P0001'; end if;
  update public.transactions
     set type = p_new_type,
         category = coalesce(p_set_category, category),
         category_source = case when p_set_category is null then category_source else p_set_source end,
         updated_at = now()
   where id = t.id and user_id = p_user_id;
  v_hist := public.tch_append(p_user_id, t.id, 'customer_type_change', 'type_fix', p_receipt_ref, null,
    t.category, t.subcategory, t.category_source, coalesce(p_set_category, t.category), t.subcategory,
    case when p_set_category is null then t.category_source else p_set_source end, lower(coalesce(t.type, 'expense')), p_new_type);
  return jsonb_build_object('applied', 1, 'history_id', v_hist);
end $$;

-- ── 3. Atomic undo of one confirmed change ───────────────────────────────────
-- Undoes every record of the confirmed change p_receipt_ref (change_kind 'tag_confirmed', not yet
-- reverted). p_expected_fingerprint = the undo proposal's fingerprint over those transaction ids.
-- Every row must still be exactly as that change left it (new_category / new_subcategory / new_source);
-- otherwise nothing is undone ('stale_row'), and the customer is offered a fresh undo proposal.
-- Raises: invalid_request, nothing_to_undo, stale_proposal, not_owned, stale_row.
create or replace function public.tag_revert_change(
  p_user_id uuid, p_receipt_ref text, p_revert_receipt_ref text, p_expected_fingerprint text
) returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare v_ids uuid[]; v_n int; v_locked int; h record; t record; v_hist bigint; v_count int := 0;
begin
  if p_user_id is null or coalesce(p_receipt_ref, '') = '' then raise exception 'invalid_request' using errcode = 'P0001'; end if;
  perform pg_advisory_xact_lock(hashtextextended('tch:' || p_user_id::text, 0));
  select array_agg(transaction_id order by transaction_id) into v_ids
    from public.transaction_change_history o
   where o.user_id = p_user_id and o.receipt_ref = p_receipt_ref and o.change_kind = 'tag_confirmed'
     and not exists (select 1 from public.transaction_change_history r where r.reverts_id = o.id);
  v_n := coalesce(array_length(v_ids, 1), 0);
  if v_n = 0 then raise exception 'nothing_to_undo' using errcode = 'P0001'; end if;
  if p_expected_fingerprint is null or public.tch_fingerprint(v_ids) <> p_expected_fingerprint then
    raise exception 'stale_proposal' using errcode = 'P0001';
  end if;
  select count(*) into v_locked from (select 1 from public.transactions where id = any(v_ids) and user_id = p_user_id for update) s;
  if v_locked <> v_n then raise exception 'not_owned' using errcode = 'P0001'; end if;
  for h in
    select o.* from public.transaction_change_history o
     where o.user_id = p_user_id and o.receipt_ref = p_receipt_ref and o.change_kind = 'tag_confirmed'
       and not exists (select 1 from public.transaction_change_history r where r.reverts_id = o.id)
     order by o.seq
  loop
    select id, category, subcategory, category_source into t from public.transactions where id = h.transaction_id and user_id = p_user_id;
    if t.category is distinct from h.new_category or t.subcategory is distinct from h.new_subcategory or t.category_source is distinct from h.new_source then
      raise exception 'stale_row' using errcode = 'P0001';
    end if;
    update public.transactions
       set category = h.previous_category, subcategory = h.previous_subcategory, category_source = h.previous_source, updated_at = now()
     where id = t.id and user_id = p_user_id;
    v_hist := public.tch_append(p_user_id, t.id, 'tag_revert', 'revert_tag_change', p_revert_receipt_ref, h.id,
      h.new_category, h.new_subcategory, h.new_source, h.previous_category, h.previous_subcategory, h.previous_source);
    v_count := v_count + 1;
  end loop;
  return jsonb_build_object('reverted', v_count);
end $$;

-- ── 4. Read-only chain verification ──────────────────────────────────────────
create or replace function public.tag_verify_change_history(p_user_id uuid)
returns jsonb language plpgsql stable set search_path = public, pg_temp as $$
declare h record; v_prev text := null; v_expect text; v_n bigint := 0;
begin
  for h in select * from public.transaction_change_history where user_id = p_user_id order by seq loop
    v_expect := encode(sha256(convert_to(public.tch_record_text(h.user_id, h.seq, h.transaction_id, h.change_kind, h.action, h.receipt_ref, h.reverts_id,
      h.previous_category, h.previous_subcategory, h.previous_source, h.new_category, h.new_subcategory, h.new_source, h.previous_type, h.new_type, v_prev), 'UTF8')), 'hex');
    if h.prev_hash is distinct from v_prev or h.hash <> v_expect or h.seq <> v_n + 1 then
      return jsonb_build_object('ok', false, 'first_broken_seq', h.seq, 'records_checked', v_n);
    end if;
    v_prev := h.hash; v_n := v_n + 1;
  end loop;
  return jsonb_build_object('ok', true, 'records_checked', v_n);
end $$;

-- Service role only (Netlify functions). Client roles can never call the write functions.
revoke all on function public.tag_apply_category_change(uuid, text, text, text, jsonb, text, text[]) from public, anon, authenticated;
revoke all on function public.tag_revert_change(uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.tag_apply_type_change(uuid, uuid, text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.tag_verify_change_history(uuid) from public, anon, authenticated;
revoke all on function public.tch_append(uuid, uuid, text, text, text, bigint, text, text, text, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.tag_apply_category_change(uuid, text, text, text, jsonb, text, text[]) to service_role;
grant execute on function public.tag_revert_change(uuid, text, text, text) to service_role;
grant execute on function public.tag_apply_type_change(uuid, uuid, text, text, text, text, text) to service_role;
grant execute on function public.tag_verify_change_history(uuid) to service_role;

commit;
