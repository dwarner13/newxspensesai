-- Tag correction history: orphan-record check (owner "CORRECTION HISTORY INTEGRITY", 2026-11-28).
--
-- READ-ONLY. SELECT statements only; changes nothing. Run in the Supabase SQL editor (owner-run).
-- Output is KEYS AND COUNTS ONLY: no amounts, no merchants, no descriptions, no customer text.
--
-- What it checks (the no-migration, history-first scheme in tag_activity_log):
--   Every LIVE change record ('<action>.row', not '….void') claims a change happened. For each
--   transaction, the LATEST live record must match the transaction's current category/subcategory.
--   A mismatch is a possible ORPHAN: a record of a change that did not happen (a crash between the
--   record and the update, or a failed void). Target: 0.
--
-- Known false positives (reported separately, not orphans):
--   * changes made before history-first (2026-11-27) were not recorded; set :since to the date the
--     history-first build was deployed so older rows are excluded;
--   * a transaction deleted afterwards ("record_without_transaction").
--
-- Replace '2026-11-27' below with the deployment date of the history-first build.

-- 1. Counts per record kind (the headline number is possible_orphans; target 0).
with live as (
  select id, user_id, transaction_id, change_source, new_category, new_subcategory, created_at
    from public.tag_activity_log
   where change_source like '%.row'
     and transaction_id is not null
     and created_at >= timestamptz '2026-11-27'
),
latest as (
  select distinct on (user_id, transaction_id) *
    from live
   order by user_id, transaction_id, created_at desc, id desc
)
select l.change_source,
       count(*)                                                                                     as latest_live_records,
       count(*) filter (where t.id is null)                                                         as record_without_transaction,
       count(*) filter (where t.id is not null
                          and (t.category is distinct from l.new_category
                               or (l.new_subcategory is not null and t.subcategory is distinct from l.new_subcategory))) as possible_orphans
  from latest l
  left join public.transactions t on t.id = l.transaction_id and t.user_id = l.user_id
 group by l.change_source
 order by l.change_source;

-- 2. Keys of the possible orphans (ids only; at most 200) — for Tag HQ to investigate.
with live as (
  select id, user_id, transaction_id, change_source, new_category, new_subcategory, created_at
    from public.tag_activity_log
   where change_source like '%.row'
     and transaction_id is not null
     and created_at >= timestamptz '2026-11-27'
),
latest as (
  select distinct on (user_id, transaction_id) *
    from live
   order by user_id, transaction_id, created_at desc, id desc
)
select l.id as history_record_id, l.transaction_id, l.change_source, l.created_at
  from latest l
  join public.transactions t on t.id = l.transaction_id and t.user_id = l.user_id
 where t.category is distinct from l.new_category
    or (l.new_subcategory is not null and t.subcategory is distinct from l.new_subcategory)
 order by l.created_at desc
 limit 200;

-- 3. Voided records (changes that were refused/not applied and correctly marked) — for context.
select change_source, count(*) as voided_records
  from public.tag_activity_log
 where change_source like '%.void'
   and created_at >= timestamptz '2026-11-27'
 group by change_source
 order by change_source;
