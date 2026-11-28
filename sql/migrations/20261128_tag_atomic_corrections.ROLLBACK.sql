-- ROLLBACK for 20261128_tag_atomic_corrections.sql — run ONLY with owner approval, only if needed.
-- STATUS: prepared locally; tested on a disposable local PostgreSQL 17 only.
--
-- Removes the triggers and functions; KEEPS the history (the customers' audit trail), its signed
-- checkpoints and the replay ledger. Transactions keep working exactly as before the migration; the application's history-first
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
drop function if exists public.record_history_checkpoint(uuid, bigint, text, text, text);
drop function if exists public.history_checkpoint_status(uuid);
drop function if exists public.transaction_history_health();
drop function if exists public.tch_record_change();
drop function if exists public.tch_record_insert();
drop function if exists public.split_transaction(uuid, uuid, jsonb, jsonb, jsonb);
drop function if exists public.tch_append_record(uuid, uuid, text, text, uuid, jsonb, bigint, jsonb, jsonb);
drop function if exists public.tch_owner_immutable();
commit;

-- The history, checkpoint and confirmation tables are KEPT (owner decision 2026-11-28: "KEEP the history
-- table on rollback"). There is deliberately no step here that drops them.
