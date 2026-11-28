-- ROLLBACK for 20261128_tag_atomic_corrections.sql — run ONLY with owner approval, only if needed.
-- STATUS: prepared locally; tested on a disposable local PostgreSQL 17 only.
--
-- Step A (default): remove the triggers and functions; KEEP the history table (the customers' audit
-- trail). Transactions keep working exactly as before the migration; the application's history-first
-- path (tag_activity_log) is unaffected. Re-applying the migration later continues the same chains.
begin;
set local lock_timeout = '5s';
drop trigger if exists transaction_change_history_record on public.transactions;
drop trigger if exists transaction_owner_immutable on public.transactions;
drop trigger if exists transaction_change_history_insert on public.transactions;
drop function if exists public.apply_transaction_correction(uuid, jsonb, jsonb, text, text[]);
drop function if exists public.revert_transaction_correction(uuid, text, jsonb, text);
drop function if exists public.verify_transaction_change_history(uuid);
drop function if exists public.purge_transaction_change_history(uuid);
drop function if exists public.tch_record_change();
drop function if exists public.tch_record_insert();
drop function if exists public.split_transaction(uuid, uuid, jsonb, jsonb, jsonb);
drop function if exists public.tch_append_record(uuid, uuid, text, text, uuid, jsonb, bigint, jsonb, jsonb);
drop function if exists public.tch_owner_immutable();
commit;

-- Step B (SEPARATE owner decision, after exporting the table):
-- begin;
-- drop trigger if exists tch_append_only on public.transaction_change_history;
-- drop trigger if exists tch_no_truncate on public.transaction_change_history;
-- drop table if exists public.transaction_change_history;
-- drop function if exists public.tch_block_mutation();
-- drop function if exists public.tch_record_hash(uuid, bigint, uuid, text, text, text, uuid, text, text, text, text, bigint, jsonb, jsonb, text);
-- drop function if exists public.tch_fingerprint(uuid[]);
-- drop function if exists public.tch_correction_fields();
-- drop function if exists public.tch_writable_fields();
-- commit;
