-- Atomic transaction corrections with a reliable change record.
-- Owner "ATOMIC CORRECTION HISTORY" GO (2026-11-28) to PREPARE; revised per owner "ATOMIC CORRECTION
-- MIGRATION DIRECTION" (2026-11-28): owner correction sources, automatic rule identity + reason, replay
-- protection, signed tamper checkpoints, history kept on rollback. Tag HQ.
--
-- STATUS: prepared locally for OWNER REVIEW. NOT applied to any shared, staging or production
-- database. Do not run without the owner's explicit migration approval.
-- Tested only on a disposable local PostgreSQL 17 with a Supabase-like role setup and synthetic
-- data (evidence: TAG_ATOMIC_CORRECTION_TEST_EVIDENCE.md).
--
-- GUARANTEE (application roles: anon, authenticated, service_role)
--   Every committed change to a transaction's correction fields has exactly one change record, written
--   in the SAME database transaction by a trigger. If either the change or the record fails, both are
--   rolled back. No application path (server functions, browser, agent tools) can change those fields
--   without a record, and no record can exist for a change that did not commit. Attribution (who /
--   which confirmation / which rule) is SERVER-ASSERTED: the database trusts the service role's context.
-- LIMITS (stated, not hidden): the table OWNER (database administrator) can disable triggers, and
--   TRUNCATE bypasses row triggers; transaction_history_health() reports any disabled or missing
--   trigger. Deletions of transactions are not recorded.
-- TAMPER EVIDENCE: the hash chain detects edits to existing records; signed checkpoints detect a
--   rewrite of existing records while the checkpoints are intact. Against a database owner who
--   deletes history AND checkpoints together, only an EXTERNAL anchor (the latest signed head kept
--   outside the database, append-only) detects it — the server keeps one (see the integration plan).
--
-- CORRECTION FIELDS (recorded when changed):
--   category, subcategory, category_source, subcategory_source, type and direction (income/expense),
--   merchant_name, merchant, amount. A field that does not exist on the table is simply never recorded.
--
-- WHAT THIS ADDS
--   1. public.transaction_change_history — append-only (UPDATE always blocked; DELETE only through the
--      account-deletion purge), hash-chained per customer, customer-readable (own rows only).
--   2. Trigger transaction_change_history_record (AFTER UPDATE on public.transactions): writes the record
--      with previous and new values of the changed fields, who/what made it (change_kind, db role,
--      customer id) and the confirmation identity when the change came through 3./4.
--      Trigger transaction_owner_immutable (BEFORE UPDATE): a transaction can never move to another
--      customer, and a browser session can only change its own customer's rows.
--   3. public.apply_transaction_correction(...) — the server's way to change transactions: ownership
--      (row locks), stale-proposal protection (row-set fingerprint + exact per-row snapshot), protected
--      customer choices refused for Tag kinds, confirmation identity required for Tag-confirmed
--      changes; all rows or none.
--   4. public.revert_transaction_correction(...) — signed undo of one confirmed Tag change: only if every
--      row is still exactly as that change left it; each undo record points to the record it reverses;
--      a record can be undone at most once.
--   4b. public.split_transaction(...) — the customer's split: the original's new amount/category and
--      every new split row, with their records, in one transaction; the parts must add up to the
--      original to the cent.
--   5. public.verify_transaction_change_history(customer) — read-only chain check.
--   5b. public.record_history_checkpoint / history_checkpoint_status — signed checkpoints (the server
--      signs chain heads with a key the database never holds) + replay ledger
--      transaction_correction_confirmations (each confirmation applies once).
--   6. public.purge_transaction_change_history(customer) — account deletion only.
--
-- CORRECTION SOURCES (change_kind), as the owner listed them:
--   customer_correction     the customer's manual correction (drawer edit, split)
--   tag_approved_proposal   Tag's proposal the customer explicitly approved (signed)
--   automatic_categorization  an automatic categorizer; ALWAYS records the rule identity and reason
--   category_merge          a category merge the customer approved (signed)
--   direction_correction    income/expense (direction) correction
--   undo                    a signed undo; APPENDS a new event pointing at the original, never erases it
-- and, for paths that do not (yet) say who they are — recorded honestly, never with an invented reason:
--   direct_client (browser session) · server_unattributed (server path without context) · system (owner)
--
-- NOT CHANGED: no existing row of any table is rewritten; nothing is backfilled (historical changes get
-- no records and no invented reasons); tag_activity_log is untouched (stays the activity feed).
--
-- ROLLBACK: sql/migrations/20261128_tag_atomic_corrections.ROLLBACK.sql — removes triggers and
-- functions and KEEPS the history, checkpoint and confirmation tables (owner: keep the history).

begin;
set local lock_timeout = '5s';
set local statement_timeout = '120s';

-- ── 1. History table ─────────────────────────────────────────────────────────
create table if not exists public.transaction_change_history (
  id bigint generated always as identity primary key,
  user_id uuid not null,                  -- the customer who owns the transaction
  seq bigint not null,                    -- per-customer chain order
  transaction_id uuid not null,           -- no FK: the record outlives a deleted transaction
  change_kind text not null check (change_kind in (
    'customer_correction', 'tag_approved_proposal', 'automatic_categorization', 'category_merge',
    'direction_correction', 'undo', 'direct_client', 'server_unattributed', 'system'
  )),
  action text,                            -- e.g. bulk_move_category, save_merchant_rule, type_fix
  db_role text not null,                  -- database role that made the change
  actor_user_id uuid,                     -- signed-in customer for browser changes
  session_id text,                        -- confirmation identity: chat session of the proposal
  proposal_ref text,                      --   the proposal turn the customer confirmed
  confirm_ref text,                       --   the customer's confirming turn
  proposal_fingerprint text,              --   the proposal's signed fingerprint
  reverts_id bigint references public.transaction_change_history(id),
  rule_id text,                           -- automatic_categorization: the rule / memory / map that decided
  reason text,                            -- automatic_categorization: reason code (e.g. merchant_rule)
  previous_values jsonb not null,         -- only the fields that changed
  new_values jsonb not null,
  db_txid bigint not null default txid_current(),
  created_at timestamptz not null default now(),
  prev_hash text,
  hash text not null,
  unique (user_id, seq),
  check (change_kind <> 'automatic_categorization' or reason is not null)
);
create index if not exists tch_tx on public.transaction_change_history (user_id, transaction_id, seq);
create index if not exists tch_proposal on public.transaction_change_history (user_id, proposal_ref) where proposal_ref is not null;
create unique index if not exists tch_one_revert on public.transaction_change_history (reverts_id) where reverts_id is not null;

alter table public.transaction_change_history enable row level security;
revoke all on table public.transaction_change_history from public, anon, authenticated, service_role;
grant select on table public.transaction_change_history to authenticated, service_role;
drop policy if exists tch_owner_read on public.transaction_change_history;
create policy tch_owner_read on public.transaction_change_history
  for select to authenticated using (user_id = auth.uid());

-- Replay protection: each customer confirmation (confirm_ref) can be applied ONCE, ever. Server only.
create table if not exists public.transaction_correction_confirmations (
  user_id uuid not null,
  confirm_ref text not null,
  change_kind text not null,
  created_at timestamptz not null default now(),
  primary key (user_id, confirm_ref)
);
alter table public.transaction_correction_confirmations enable row level security;
revoke all on table public.transaction_correction_confirmations from public, anon, authenticated, service_role;
grant select, insert on table public.transaction_correction_confirmations to service_role;

-- Signed checkpoints (tamper evidence beyond the hash chain). The server signs a customer's chain head
-- with a secret the database never sees (HMAC-SHA256, key in the server's environment) and stores it
-- here; anyone who rewrites history and recomputes the chain still cannot produce a valid signature.
create table if not exists public.transaction_change_history_checkpoints (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  seq bigint not null,
  hash text not null,
  signature text not null,
  key_id text not null,
  created_at timestamptz not null default now()
);
create index if not exists tchk_user on public.transaction_change_history_checkpoints (user_id, seq);
alter table public.transaction_change_history_checkpoints enable row level security;
revoke all on table public.transaction_change_history_checkpoints from public, anon, authenticated, service_role;
grant select on table public.transaction_change_history_checkpoints to service_role;

-- Append-only for every role. DELETE only inside purge_transaction_change_history (account deletion).
create or replace function public.tch_block_mutation()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'DELETE' and current_setting('xai.tch_purge_user', true) = old.user_id::text then
    return old;
  end if;
  raise exception 'transaction_change_history is append-only' using errcode = 'P0001';
end $$;
drop trigger if exists tch_append_only on public.transaction_change_history;
create trigger tch_append_only before update or delete on public.transaction_change_history
  for each row execute function public.tch_block_mutation();
drop trigger if exists tch_no_truncate on public.transaction_change_history;
create trigger tch_no_truncate before truncate on public.transaction_change_history
  for each statement execute function public.tch_block_mutation();
drop trigger if exists tchk_append_only on public.transaction_change_history_checkpoints;
create trigger tchk_append_only before update or delete on public.transaction_change_history_checkpoints
  for each row execute function public.tch_block_mutation();
drop trigger if exists tchk_no_truncate on public.transaction_change_history_checkpoints;
create trigger tchk_no_truncate before truncate on public.transaction_change_history_checkpoints
  for each statement execute function public.tch_block_mutation();
drop trigger if exists tcc_append_only on public.transaction_correction_confirmations;
create trigger tcc_append_only before update or delete on public.transaction_correction_confirmations
  for each row execute function public.tch_block_mutation();
drop trigger if exists tcc_no_truncate on public.transaction_correction_confirmations;
create trigger tcc_no_truncate before truncate on public.transaction_correction_confirmations
  for each statement execute function public.tch_block_mutation();

-- ── Chain helpers ────────────────────────────────────────────────────────────
create or replace function public.tch_record_hash(
  p_user uuid, p_seq bigint, p_tx uuid, p_kind text, p_action text, p_role text, p_actor uuid,
  p_session text, p_proposal text, p_confirm text, p_fp text, p_reverts bigint,
  p_rule text, p_reason text, p_prev jsonb, p_new jsonb, p_prev_hash text
) returns text language sql immutable set search_path = public, pg_temp as $$
  -- jsonb array: every field is delimited unambiguously (no value can imitate a separator); nulls stay nulls.
  select encode(sha256(convert_to(jsonb_build_array(
    p_user, p_seq, p_tx, p_kind, p_action, p_role, p_actor,
    p_session, p_proposal, p_confirm, p_fp,
    p_reverts, p_rule, p_reason,
    p_prev, p_new, p_prev_hash)::text, 'UTF8')), 'hex')
$$;

-- Same as tagProposals.scopeFingerprint: sha256 of the ids sorted bytewise, joined with ',', 16 hex.
create or replace function public.tch_fingerprint(p_ids uuid[]) returns text
language sql immutable set search_path = public, pg_temp as $$
  select case when coalesce(cardinality(p_ids), 0) = 0 then 'none'
    else left(encode(sha256(convert_to(array_to_string(array(
      select x::text collate "C" from unnest(p_ids) x order by 1), ','), 'UTF8')), 'hex'), 16) end
$$;

-- Customer choices no Tag / automatic change may overwrite. Owned by the database: callers can ADD
-- sources (p_protected_sources), never remove these. Kept equal to src/shared/tag-status.ts
-- PROTECTED_SOURCES by a parity test.
create or replace function public.tch_protected_sources() returns text[]
language sql immutable as $$
  select array['user_edit', 'user_split', 'user_type_fix', 'tag_confirmed', 'tag_rule', 'tag_chat', 'user_correction', 'user_chat', 'user_undo', 'manual', 'manual_edit', 'user_confirmed']
$$;

create or replace function public.tch_correction_fields() returns text[]
language sql immutable as $$
  select array['category', 'subcategory', 'category_source', 'subcategory_source', 'type', 'direction', 'merchant_name', 'merchant', 'amount']
$$;
create or replace function public.tch_writable_fields() returns text[]
language sql immutable as $$
  select array['category', 'subcategory', 'category_source', 'subcategory_source', 'type', 'direction', 'merchant_name', 'merchant']
$$;

-- Append one record to the customer's chain. Internal: callable only from the triggers below (they run
-- as the table owner); no role, including service_role, may call it directly.
create or replace function public.tch_append_record(
  p_user uuid, p_tx uuid, p_kind text, p_role text, p_actor uuid, p_ctx jsonb, p_reverts bigint, p_prev jsonb, p_new jsonb
) returns void language plpgsql set search_path = public, pg_temp as $$
declare v_seq bigint; v_prev_hash text; v_hash text;
begin
  perform pg_advisory_xact_lock(hashtextextended('tch:' || p_user::text, 0));
  select h.seq, h.hash into v_seq, v_prev_hash from public.transaction_change_history h
   where h.user_id = p_user order by h.seq desc limit 1;
  v_seq := coalesce(v_seq, 0) + 1;
  v_hash := public.tch_record_hash(p_user, v_seq, p_tx, p_kind, p_ctx ->> 'action', p_role, p_actor,
    p_ctx ->> 'session_id', p_ctx ->> 'proposal_ref', p_ctx ->> 'confirm_ref', p_ctx ->> 'proposal_fingerprint',
    p_reverts, p_ctx ->> 'rule_id', p_ctx ->> 'reason', p_prev, p_new, v_prev_hash);
  insert into public.transaction_change_history (user_id, seq, transaction_id, change_kind, action, db_role, actor_user_id,
    session_id, proposal_ref, confirm_ref, proposal_fingerprint, reverts_id, rule_id, reason, previous_values, new_values, prev_hash, hash)
  values (p_user, v_seq, p_tx, p_kind, p_ctx ->> 'action', p_role, p_actor,
    p_ctx ->> 'session_id', p_ctx ->> 'proposal_ref', p_ctx ->> 'confirm_ref', p_ctx ->> 'proposal_fingerprint',
    p_reverts, p_ctx ->> 'rule_id', p_ctx ->> 'reason', p_prev, p_new, v_prev_hash, v_hash);
end $$;

-- ── 2. Triggers on transactions ──────────────────────────────────────────────
create or replace function public.tch_owner_immutable()
returns trigger language plpgsql set search_path = public, pg_temp as $$
declare v_role text := coalesce(nullif(current_setting('role', true), ''), 'none');
begin
  if new.user_id is distinct from old.user_id then
    raise exception 'ownership_change_forbidden' using errcode = 'P0001';
  end if;
  if v_role in ('anon', 'authenticated') and (auth.uid() is null or auth.uid() <> old.user_id) then
    raise exception 'not_owned' using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists transaction_owner_immutable on public.transactions;
create trigger transaction_owner_immutable before update on public.transactions
  for each row execute function public.tch_owner_immutable();

-- SECURITY DEFINER: the record is written even though no client role may insert history.
-- The context set by apply/revert is trusted only for the server roles; a browser session's change is
-- always 'direct_client', whatever it sets.
create or replace function public.tch_record_change()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  o jsonb := to_jsonb(old); n jsonb := to_jsonb(new);
  v_prev jsonb; v_new jsonb;
  v_role text := coalesce(nullif(current_setting('role', true), ''), 'none');
  v_ctx jsonb; v_kind text; v_reverts bigint; v_actor uuid;
begin
  select coalesce(jsonb_object_agg(k, o -> k), '{}'), coalesce(jsonb_object_agg(k, n -> k), '{}')
    into v_prev, v_new
    from unnest(public.tch_correction_fields()) k
   where o ? k and (o -> k) is distinct from (n -> k);
  if v_prev = '{}'::jsonb then return null; end if;

  if v_role in ('anon', 'authenticated') then
    v_kind := 'direct_client'; v_ctx := null; v_actor := auth.uid();
  else
    begin v_ctx := nullif(current_setting('xai.tch_ctx', true), '')::jsonb; exception when others then v_ctx := null; end;
    if v_ctx is not null then
      -- per-row rule identity and reason (automatic categorization), set by apply for this row only
      begin v_ctx := v_ctx || coalesce(nullif(current_setting('xai.tch_row_why', true), '')::jsonb, '{}'::jsonb);
      exception when others then null; end;
    end if;
    v_kind := coalesce(v_ctx ->> 'kind', case when v_role = 'none' or v_role = 'postgres' then 'system' else 'server_unattributed' end);
    if v_kind = 'undo' then v_reverts := nullif(current_setting('xai.tch_reverts', true), '')::bigint; end if;
  end if;

  perform public.tch_append_record(new.user_id, new.id, v_kind, v_role, v_actor, v_ctx, v_reverts, v_prev, v_new);
  return null;
end $$;
drop trigger if exists transaction_change_history_record on public.transactions;
create trigger transaction_change_history_record after update on public.transactions
  for each row execute function public.tch_record_change();

-- New rows created BY A CORRECTION (a split) are recorded too. Imports and other inserts carry no
-- correction context and are not corrections, so they are not recorded; browser inserts never are.
create or replace function public.tch_record_insert()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  n jsonb := to_jsonb(new); v_new jsonb; v_ctx jsonb;
  v_role text := coalesce(nullif(current_setting('role', true), ''), 'none');
begin
  if v_role in ('anon', 'authenticated') then return null; end if;
  begin v_ctx := nullif(current_setting('xai.tch_ctx', true), '')::jsonb; exception when others then v_ctx := null; end;
  if v_ctx is null or coalesce(v_ctx ->> 'split_of', '') = '' then return null; end if;
  select coalesce(jsonb_object_agg(k, n -> k), '{}') into v_new
    from unnest(public.tch_correction_fields()) k where n ? k and (n -> k) <> 'null'::jsonb;
  v_new := v_new || jsonb_build_object('split_of', v_ctx ->> 'split_of');
  perform public.tch_append_record(new.user_id, new.id, v_ctx ->> 'kind', v_role, null, v_ctx, null, '{}'::jsonb, v_new);
  return null;
end $$;
drop trigger if exists transaction_change_history_insert on public.transactions;
create trigger transaction_change_history_insert after insert on public.transactions
  for each row execute function public.tch_record_insert();

-- ── 3. Server correction: change + record, all or nothing ────────────────────
-- p_ctx: { kind: customer_correction | direction_correction | tag_approved_proposal | category_merge |
--          automatic_categorization, action, session_id, proposal_ref, confirm_ref, proposal_fingerprint }
--   tag_approved_proposal and category_merge REQUIRE session_id, proposal_ref, confirm_ref and
--   proposal_fingerprint. A confirm_ref, when given, can be applied ONCE ever (replayed_confirmation).
-- p_rows: [{ id, expected: {field: value, ...}, set: {field: value, ...}, why?: {reason, rule_id} }]
--   why is REQUIRED for automatic_categorization (reason: [a-z0-9_]{1,40}; rule_id: up to 120 chars)
--   and ignored for every other kind.
--   set: writable correction fields only; expected must cover every set field and category_source
--   (the row exactly as the proposal / drawer saw it).
-- p_expected_fingerprint: tch_fingerprint of the row ids the server validated against the signed
--   proposal (required for tag_approved_proposal, category_merge and automatic_categorization batches).
-- p_protected_sources: OPTIONAL extra sources to protect; always added to tch_protected_sources(), never
--   replacing it (an empty or null array cannot disable protection).
-- Errors (everything rolls back): invalid_request, missing_confirmation, missing_reason,
--   replayed_confirmation, stale_proposal, not_owned, stale_row, protected_row.
create or replace function public.apply_transaction_correction(
  p_user_id uuid, p_ctx jsonb, p_rows jsonb, p_expected_fingerprint text, p_protected_sources text[]
) returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare
  v_kind text := p_ctx ->> 'kind'; v_ids uuid[]; v_n int; v_locked int;
  r jsonb; cur jsonb; k text; v_sets text; v_first bigint; v_last bigint; v_why jsonb;
  v_signed boolean := (p_ctx ->> 'kind') in ('tag_approved_proposal', 'category_merge');
  v_tag boolean := (p_ctx ->> 'kind') in ('tag_approved_proposal', 'category_merge', 'automatic_categorization');
begin
  if p_user_id is null or v_kind is null
     or v_kind not in ('customer_correction', 'direction_correction', 'tag_approved_proposal', 'category_merge', 'automatic_categorization')
     or jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'invalid_request' using errcode = 'P0001';
  end if;
  if v_signed and (coalesce(p_ctx ->> 'session_id', '') = '' or coalesce(p_ctx ->> 'proposal_ref', '') = ''
     or coalesce(p_ctx ->> 'confirm_ref', '') = '' or coalesce(p_ctx ->> 'proposal_fingerprint', '') = '') then
    raise exception 'missing_confirmation' using errcode = 'P0001';
  end if;
  v_n := jsonb_array_length(p_rows);
  if v_n = 0 or v_n > 5000 then raise exception 'invalid_request' using errcode = 'P0001'; end if;
  select array_agg((e ->> 'id')::uuid) into v_ids from jsonb_array_elements(p_rows) e;
  if (select count(distinct x) from unnest(v_ids) x) <> v_n then raise exception 'invalid_request' using errcode = 'P0001'; end if;
  if v_tag or p_expected_fingerprint is not null then
    if p_expected_fingerprint is null or public.tch_fingerprint(v_ids) <> p_expected_fingerprint then
      raise exception 'stale_proposal' using errcode = 'P0001';
    end if;
  end if;
  -- Replay protection: a confirmation is applied once, ever (also after an undo restored the rows).
  if coalesce(p_ctx ->> 'confirm_ref', '') <> '' then
    begin
      insert into public.transaction_correction_confirmations (user_id, confirm_ref, change_kind) values (p_user_id, p_ctx ->> 'confirm_ref', v_kind);
    exception when unique_violation then
      raise exception 'replayed_confirmation' using errcode = 'P0001';
    end;
  end if;

  -- Ownership: lock this customer's rows (in id order: no deadlocks between concurrent batches).
  select count(*) into v_locked from (
    select 1 from public.transactions where id = any(v_ids) and user_id = p_user_id order by id for update) s;
  if v_locked <> v_n then raise exception 'not_owned' using errcode = 'P0001'; end if;

  perform set_config('xai.tch_ctx', jsonb_build_object(
    'kind', v_kind, 'action', p_ctx ->> 'action', 'session_id', p_ctx ->> 'session_id', 'proposal_ref', p_ctx ->> 'proposal_ref',
    'confirm_ref', p_ctx ->> 'confirm_ref', 'proposal_fingerprint', p_ctx ->> 'proposal_fingerprint')::text, true);

  for r in select * from jsonb_array_elements(p_rows) loop
    if jsonb_typeof(r -> 'set') is distinct from 'object' or jsonb_typeof(r -> 'expected') is distinct from 'object'
       or r -> 'set' = '{}'::jsonb or not (r -> 'expected') ? 'category_source' then
      raise exception 'invalid_request' using errcode = 'P0001';
    end if;
    select to_jsonb(t) into cur from public.transactions t where t.id = (r ->> 'id')::uuid and t.user_id = p_user_id;
    for k in select jsonb_object_keys(r -> 'set') loop
      if not (k = any(public.tch_writable_fields())) or not cur ? k or not (r -> 'expected') ? k then
        raise exception 'invalid_request' using errcode = 'P0001';
      end if;
    end loop;
    for k in select jsonb_object_keys(r -> 'expected') loop
      if not cur ? k then raise exception 'invalid_request' using errcode = 'P0001'; end if;
      if (cur ->> k) is distinct from (r -> 'expected' ->> k) then raise exception 'stale_row' using errcode = 'P0001'; end if;
    end loop;
    if v_tag and lower(coalesce(cur ->> 'category_source', '')) = any(public.tch_protected_sources() || coalesce(p_protected_sources, '{}')) then
      raise exception 'protected_row' using errcode = 'P0001';
    end if;
    v_why := null;
    if v_kind = 'automatic_categorization' then
      if jsonb_typeof(r -> 'why') is distinct from 'object' or coalesce(r -> 'why' ->> 'reason', '') !~ '^[a-z0-9_]{1,40}$'
         or length(coalesce(r -> 'why' ->> 'rule_id', '')) > 120 then
        raise exception 'missing_reason' using errcode = 'P0001';
      end if;
      v_why := jsonb_build_object('reason', r -> 'why' ->> 'reason', 'rule_id', nullif(r -> 'why' ->> 'rule_id', ''));
    end if;
    perform set_config('xai.tch_row_why', coalesce(v_why::text, ''), true);
    select string_agg(format('%I = ($1 ->> %L)', key, key), ', ') into v_sets from jsonb_object_keys(r -> 'set') key;
    execute format('update public.transactions set %s, updated_at = now() where id = $2 and user_id = $3', v_sets)
      using r -> 'set', (r ->> 'id')::uuid, p_user_id;
  end loop;

  perform set_config('xai.tch_ctx', '', true);
  perform set_config('xai.tch_row_why', '', true);
  select min(seq), max(seq) into v_first, v_last from public.transaction_change_history
   where user_id = p_user_id and db_txid = txid_current();
  return jsonb_build_object('applied', v_n, 'first_seq', v_first, 'last_seq', v_last);
end $$;

-- ── 4. Signed undo of one approved Tag proposal or category merge ────────────
-- The undo APPENDS new 'undo' events (each pointing at the record it reverses); the original records
-- are never changed or removed (the table is append-only).
-- p_original_proposal_ref: the proposal the customer confirmed (its records are undone).
-- p_ctx: the UNDO's own confirmation identity { session_id, proposal_ref, confirm_ref,
--   proposal_fingerprint } — the customer confirmed a signed undo proposal; all required.
-- p_expected_fingerprint: tch_fingerprint of the transaction ids the undo proposal covered.
-- Errors (nothing undone): invalid_request, missing_confirmation, nothing_to_undo, stale_proposal,
--   not_owned, stale_row, replayed_confirmation.
create or replace function public.revert_transaction_correction(
  p_user_id uuid, p_original_proposal_ref text, p_ctx jsonb, p_expected_fingerprint text
) returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare v_ids uuid[]; v_n int; v_locked int; h record; cur jsonb; k text; v_sets text; v_count int := 0;
begin
  if p_user_id is null or coalesce(p_original_proposal_ref, '') = '' then raise exception 'invalid_request' using errcode = 'P0001'; end if;
  if coalesce(p_ctx ->> 'session_id', '') = '' or coalesce(p_ctx ->> 'proposal_ref', '') = ''
     or coalesce(p_ctx ->> 'confirm_ref', '') = '' or coalesce(p_ctx ->> 'proposal_fingerprint', '') = '' then
    raise exception 'missing_confirmation' using errcode = 'P0001';
  end if;
  -- Lock order everywhere: transaction rows first, then the customer's chain lock (taken by the
  -- trigger). A concurrent second undo waits on the row locks, then finds the rows already restored
  -- ('stale_row'); the unique index tch_one_revert is the final guard.
  begin
    insert into public.transaction_correction_confirmations (user_id, confirm_ref, change_kind) values (p_user_id, p_ctx ->> 'confirm_ref', 'undo');
  exception when unique_violation then
    raise exception 'replayed_confirmation' using errcode = 'P0001';
  end;
  select array_agg(o.transaction_id) into v_ids from public.transaction_change_history o
   where o.user_id = p_user_id and o.proposal_ref = p_original_proposal_ref and o.change_kind in ('tag_approved_proposal', 'category_merge')
     and not exists (select 1 from public.transaction_change_history x where x.reverts_id = o.id);
  v_n := coalesce(cardinality(v_ids), 0);
  if v_n = 0 then raise exception 'nothing_to_undo' using errcode = 'P0001'; end if;
  if (select count(distinct x) from unnest(v_ids) x) <> v_n then raise exception 'invalid_request' using errcode = 'P0001'; end if;
  if p_expected_fingerprint is null or public.tch_fingerprint(v_ids) <> p_expected_fingerprint then
    raise exception 'stale_proposal' using errcode = 'P0001';
  end if;
  select count(*) into v_locked from (
    select 1 from public.transactions where id = any(v_ids) and user_id = p_user_id order by id for update) s;
  if v_locked <> v_n then raise exception 'not_owned' using errcode = 'P0001'; end if;

  perform set_config('xai.tch_ctx', jsonb_build_object('kind', 'undo', 'action', 'revert_tag_change',
    'session_id', p_ctx ->> 'session_id', 'proposal_ref', p_ctx ->> 'proposal_ref', 'confirm_ref', p_ctx ->> 'confirm_ref',
    'proposal_fingerprint', p_ctx ->> 'proposal_fingerprint')::text, true);
  for h in
    select o.* from public.transaction_change_history o
     where o.user_id = p_user_id and o.proposal_ref = p_original_proposal_ref and o.change_kind in ('tag_approved_proposal', 'category_merge')
       and not exists (select 1 from public.transaction_change_history x where x.reverts_id = o.id)
     order by o.seq
  loop
    select to_jsonb(t) into cur from public.transactions t where t.id = h.transaction_id and t.user_id = p_user_id;
    for k in select jsonb_object_keys(h.new_values) loop
      if (cur -> k) is distinct from (h.new_values -> k) then raise exception 'stale_row' using errcode = 'P0001'; end if;
    end loop;
    perform set_config('xai.tch_reverts', h.id::text, true);
    select string_agg(format('%I = ($1 ->> %L)', key, key), ', ') into v_sets from jsonb_object_keys(h.previous_values) key;
    execute format('update public.transactions set %s, updated_at = now() where id = $2 and user_id = $3', v_sets)
      using h.previous_values, h.transaction_id, p_user_id;
    v_count := v_count + 1;
  end loop;
  -- A concurrent undo committed first (seen after the row locks): never report a partial or empty
  -- undo as success.
  if v_count <> v_n then raise exception 'nothing_to_undo' using errcode = 'P0001'; end if;
  perform set_config('xai.tch_ctx', '', true);
  perform set_config('xai.tch_reverts', '', true);
  return jsonb_build_object('reverted', v_count);
end $$;

-- ── 4b. Atomic split ─────────────────────────────────────────────────────────
-- p_expected: the original as the drawer saw it; must include amount (compared as a number) and
--   category_source; any other keys are compared exactly.
-- p_splits: [{ amount (positive, at most 2 decimals), category, subcategory }], 2..50 parts. The first
--   part stays on the original row; the others become new rows that copy the original's merchant,
--   description, dates, type/direction, import and document. Parts must add up EXACTLY to the
--   original amount (no rounding tolerance: money is never created or lost).
-- p_ctx: { session_id, proposal_ref, confirm_ref } identifying the customer's confirmation (optional).
-- Errors (nothing changes): invalid_request, not_owned, stale_row, amount_mismatch.
create or replace function public.split_transaction(
  p_user_id uuid, p_original_id uuid, p_expected jsonb, p_splits jsonb, p_ctx jsonb
) returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare
  orig jsonb; v_n int; v_total numeric; v_sign numeric; sp jsonb; v_i int := 0; k text;
  v_obj jsonb; v_cols text; v_id uuid; v_created uuid[] := '{}';
  v_copy text[] := array['user_id', 'merchant_name', 'merchant', 'description', 'posted_at', 'date', 'transaction_date', 'txn_date', 'type', 'direction', 'import_id', 'document_id'];
begin
  if p_user_id is null or p_original_id is null or jsonb_typeof(p_splits) is distinct from 'array'
     or jsonb_typeof(p_expected) is distinct from 'object' or not p_expected ? 'amount' or not p_expected ? 'category_source' then
    raise exception 'invalid_request' using errcode = 'P0001';
  end if;
  v_n := jsonb_array_length(p_splits);
  if v_n < 2 or v_n > 50 then raise exception 'invalid_request' using errcode = 'P0001'; end if;
  for sp in select * from jsonb_array_elements(p_splits) loop
    if jsonb_typeof(sp -> 'amount') is distinct from 'number' or (sp ->> 'amount')::numeric <= 0
       or (sp ->> 'amount')::numeric <> round((sp ->> 'amount')::numeric, 2) or coalesce(sp ->> 'category', '') = '' then
      raise exception 'invalid_request' using errcode = 'P0001';
    end if;
  end loop;

  select to_jsonb(t) into orig from public.transactions t where t.id = p_original_id and t.user_id = p_user_id for update;
  if orig is null then raise exception 'not_owned' using errcode = 'P0001'; end if;
  for k in select jsonb_object_keys(p_expected) loop
    if not orig ? k then raise exception 'invalid_request' using errcode = 'P0001'; end if;
    if k = 'amount' then
      if (orig ->> 'amount')::numeric is distinct from (p_expected ->> 'amount')::numeric then raise exception 'stale_row' using errcode = 'P0001'; end if;
    elsif (orig ->> k) is distinct from (p_expected ->> k) then raise exception 'stale_row' using errcode = 'P0001'; end if;
  end loop;
  select sum((e ->> 'amount')::numeric) into v_total from jsonb_array_elements(p_splits) e;
  if v_total <> abs((orig ->> 'amount')::numeric) then raise exception 'amount_mismatch' using errcode = 'P0001'; end if;
  v_sign := case when (orig ->> 'amount')::numeric < 0 then -1 else 1 end;

  perform set_config('xai.tch_ctx', jsonb_build_object('kind', 'customer_correction', 'action', 'split_transaction',
    'session_id', p_ctx ->> 'session_id', 'proposal_ref', p_ctx ->> 'proposal_ref', 'confirm_ref', p_ctx ->> 'confirm_ref',
    'split_of', p_original_id::text)::text, true);
  for sp in select * from jsonb_array_elements(p_splits) loop
    v_i := v_i + 1;
    if v_i = 1 then
      update public.transactions
         set amount = v_sign * (sp ->> 'amount')::numeric, category = sp ->> 'category', subcategory = nullif(sp ->> 'subcategory', ''),
             category_source = 'user_split', updated_at = now()
       where id = p_original_id and user_id = p_user_id;
    else
      v_id := gen_random_uuid();
      select coalesce(jsonb_object_agg(key, value), '{}') into v_obj from jsonb_each(orig) where key = any(v_copy);
      v_obj := v_obj || jsonb_build_object('id', v_id, 'amount', v_sign * (sp ->> 'amount')::numeric, 'category', sp ->> 'category',
        'subcategory', nullif(sp ->> 'subcategory', ''), 'category_source', 'user_split', 'created_at', now(), 'updated_at', now());
      -- Dedupe key (transactions.hash, UNIQUE): each split row gets its own value derived from the original
      -- and its new id, so equal parts (e.g. 50/50) never collide with each other or the original.
      if orig ? 'hash' then
        v_obj := v_obj || jsonb_build_object('hash', encode(sha256(convert_to(coalesce(orig ->> 'hash', '') || ':split:' || v_id::text, 'UTF8')), 'hex'));
      end if;
      select string_agg(format('%I', key), ', ') into v_cols from jsonb_object_keys(v_obj) key;
      execute format('insert into public.transactions (%1$s) select %1$s from jsonb_populate_record(null::public.transactions, $1)', v_cols)
        using v_obj;
      v_created := v_created || v_id;
    end if;
  end loop;
  perform set_config('xai.tch_ctx', '', true);
  return jsonb_build_object('original', p_original_id, 'created', to_jsonb(v_created));
end $$;

-- ── 5. Read-only chain check ─────────────────────────────────────────────────
create or replace function public.verify_transaction_change_history(p_user_id uuid)
returns jsonb language plpgsql stable set search_path = public, pg_temp as $$
declare h record; v_prev text := null; v_n bigint := 0;
begin
  for h in select * from public.transaction_change_history where user_id = p_user_id order by seq loop
    if h.seq <> v_n + 1 or h.prev_hash is distinct from v_prev or h.hash <> public.tch_record_hash(
         h.user_id, h.seq, h.transaction_id, h.change_kind, h.action, h.db_role, h.actor_user_id, h.session_id, h.proposal_ref,
         h.confirm_ref, h.proposal_fingerprint, h.reverts_id, h.rule_id, h.reason, h.previous_values, h.new_values, v_prev) then
      return jsonb_build_object('ok', false, 'first_broken_seq', h.seq, 'records_checked', v_n);
    end if;
    v_prev := h.hash; v_n := v_n + 1;
  end loop;
  return jsonb_build_object('ok', true, 'records_checked', v_n);
end $$;

-- ── 5b. Signed checkpoints ───────────────────────────────────────────────────
-- The server reads the head (latest seq + hash), signs "user_id|seq|hash" with its secret key, and
-- stores it. Refused unless that record still carries that hash. The database never holds the key.
create or replace function public.record_history_checkpoint(
  p_user_id uuid, p_seq bigint, p_hash text, p_signature text, p_key_id text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_hash text;
begin
  if p_user_id is null or p_seq is null or coalesce(p_signature, '') !~ '^[0-9a-f]{64}$' or coalesce(p_key_id, '') = '' then
    raise exception 'invalid_request' using errcode = 'P0001';
  end if;
  select hash into v_hash from public.transaction_change_history where user_id = p_user_id and seq = p_seq;
  if v_hash is null or v_hash <> p_hash then raise exception 'stale_checkpoint' using errcode = 'P0001'; end if;
  insert into public.transaction_change_history_checkpoints (user_id, seq, hash, signature, key_id)
  values (p_user_id, p_seq, p_hash, p_signature, p_key_id);
  return jsonb_build_object('ok', true, 'seq', p_seq);
end $$;

-- For each checkpoint: does the record at that seq still carry the signed hash? (The server checks
-- the signatures with its key; the database cannot.)
create or replace function public.history_checkpoint_status(p_user_id uuid)
returns table (seq bigint, signed_hash text, signature text, key_id text, current_hash text, hash_matches boolean, created_at timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  select c.seq, c.hash, c.signature, c.key_id, h.hash, (h.hash is not distinct from c.hash), c.created_at
    from public.transaction_change_history_checkpoints c
    left join public.transaction_change_history h on h.user_id = c.user_id and h.seq = c.seq
   where c.user_id = p_user_id
   order by c.seq
$$;

-- ── 5c. Health check (read-only): every guarding trigger exists and is enabled ─
create or replace function public.transaction_history_health()
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  with want(tbl, name) as (values
    ('transactions', 'transaction_change_history_record'), ('transactions', 'transaction_change_history_insert'),
    ('transactions', 'transaction_owner_immutable'),
    ('transaction_change_history', 'tch_append_only'), ('transaction_change_history', 'tch_no_truncate'),
    ('transaction_change_history_checkpoints', 'tchk_append_only'), ('transaction_change_history_checkpoints', 'tchk_no_truncate'),
    ('transaction_correction_confirmations', 'tcc_append_only'), ('transaction_correction_confirmations', 'tcc_no_truncate')),
  got as (
    select w.tbl, w.name, t.tgenabled
      from want w
      left join pg_class c on c.relname = w.tbl and c.relnamespace = 'public'::regnamespace
      left join pg_trigger t on t.tgrelid = c.oid and t.tgname = w.name and not t.tgisinternal)
  select jsonb_build_object(
    -- Only 'O' (origin, the default) and 'A' (always) fire in normal operation. 'R' (ENABLE REPLICA
    -- TRIGGER) fires only in replica mode, so the guarantee would silently stop: reported, never ok.
    -- A missing trigger (tgenabled NULL) must count as unhealthy: bool_and ignores NULLs, so coalesce
    -- each value to false, and the aggregate itself to false (never NULL).
    'ok', coalesce(bool_and(coalesce(tgenabled in ('O', 'A'), false)), false),
    'problems', coalesce(jsonb_agg(jsonb_build_object('table', tbl, 'trigger', name, 'state',
                           case when tgenabled is null then 'missing' when tgenabled = 'D' then 'disabled' when tgenabled = 'R' then 'replica_only' else 'unknown' end))
                         filter (where tgenabled is null or tgenabled not in ('O', 'A')), '[]'::jsonb))
  from got
$$;

-- ── 6. Account deletion only ─────────────────────────────────────────────────
create or replace function public.purge_transaction_change_history(p_user_id uuid)
returns bigint language plpgsql security definer set search_path = public, pg_temp as $$
declare v_n bigint;
begin
  if p_user_id is null then raise exception 'invalid_request' using errcode = 'P0001'; end if;
  perform set_config('xai.tch_purge_user', p_user_id::text, true);
  delete from public.transaction_change_history where user_id = p_user_id;
  get diagnostics v_n = row_count;
  delete from public.transaction_change_history_checkpoints where user_id = p_user_id;
  delete from public.transaction_correction_confirmations where user_id = p_user_id;
  perform set_config('xai.tch_purge_user', '', true);
  return v_n;
end $$;

-- ── Grants: server (service role) only ───────────────────────────────────────
revoke all on function public.apply_transaction_correction(uuid, jsonb, jsonb, text, text[]) from public, anon, authenticated;
revoke all on function public.revert_transaction_correction(uuid, text, jsonb, text) from public, anon, authenticated;
revoke all on function public.verify_transaction_change_history(uuid) from public, anon, authenticated;
revoke all on function public.purge_transaction_change_history(uuid) from public, anon, authenticated;
revoke all on function public.record_history_checkpoint(uuid, bigint, text, text, text) from public, anon, authenticated;
revoke all on function public.history_checkpoint_status(uuid) from public, anon, authenticated;
revoke all on function public.transaction_history_health() from public, anon, authenticated;
revoke all on function public.split_transaction(uuid, uuid, jsonb, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.tch_append_record(uuid, uuid, text, text, uuid, jsonb, bigint, jsonb, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.tch_record_insert() from public, anon, authenticated;
revoke all on function public.tch_record_change() from public, anon, authenticated;
revoke all on function public.tch_owner_immutable() from public, anon, authenticated;
revoke all on function public.tch_block_mutation() from public, anon, authenticated;
grant execute on function public.apply_transaction_correction(uuid, jsonb, jsonb, text, text[]) to service_role;
grant execute on function public.revert_transaction_correction(uuid, text, jsonb, text) to service_role;
grant execute on function public.split_transaction(uuid, uuid, jsonb, jsonb, jsonb) to service_role;
grant execute on function public.verify_transaction_change_history(uuid) to service_role;
grant execute on function public.purge_transaction_change_history(uuid) to service_role;
grant execute on function public.record_history_checkpoint(uuid, bigint, text, text, text) to service_role;
grant execute on function public.history_checkpoint_status(uuid) to service_role;
grant execute on function public.transaction_history_health() to service_role;

commit;
