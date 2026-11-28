-- Preflight for 20261128_tag_atomic_corrections.sql (Architecture HQ R4 + permissions).
-- READ-ONLY: catalog queries only; reads no customer rows. Run on the target database (the isolated
-- copy first) BEFORE applying the migration, and send the output to Tag HQ / Architecture HQ.

-- 1. The live dedupe key definition (R4): which columns, unique, partial?
select c.conname as constraint_name, pg_get_constraintdef(c.oid) as definition
  from pg_constraint c where c.conrelid = 'public.transactions'::regclass and c.conname = 'transactions_dedupe_key';
select i.relname as index_name, pg_get_indexdef(i.oid) as definition
  from pg_index x join pg_class i on i.oid = x.indexrelid
 where x.indrelid = 'public.transactions'::regclass and x.indisunique;

-- 2. Columns the migration records / writes, with nullability (hash NOT NULL matters for splits).
select column_name, data_type, is_nullable, column_default
  from information_schema.columns
 where table_schema = 'public' and table_name = 'transactions'
   and column_name in ('id', 'user_id', 'hash', 'category', 'subcategory', 'category_source', 'subcategory_source',
                       'type', 'direction', 'merchant_name', 'merchant', 'amount', 'updated_at', 'created_at')
 order by column_name;

-- 3. Existing triggers on transactions (name clashes / ordering with the new ones).
select tgname, tgenabled, pg_get_triggerdef(oid) from pg_trigger
 where tgrelid = 'public.transactions'::regclass and not tgisinternal order by tgname;

-- 4. Default privileges on new functions in public (the migration revokes explicitly; confirm the grantees).
select defaclrole::regrole, defaclobjtype, defaclacl from pg_default_acl
 where defaclnamespace = 'public'::regnamespace;

-- 5. Name clashes: none of the migration's objects may exist already.
select n.nspname, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relname in ('transaction_change_history', 'transaction_change_history_checkpoints', 'transaction_correction_confirmations');
select proname from pg_proc where pronamespace = 'public'::regnamespace and proname like any (array['tch\_%', 'apply_transaction_correction', 'revert_transaction_correction', 'split_transaction', 'verify_transaction_change_history', 'purge_transaction_change_history', 'record_history_checkpoint', 'history_checkpoint_status', 'transaction_history_health']);

-- 6. Isolation level the API runs at (must be read committed).
show default_transaction_isolation;
