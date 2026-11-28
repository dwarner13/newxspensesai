-- ROLLBACK for 20261128_document_evidence_runs.sql (plan 8.14).
-- Order: roll back the CODE that reads the table first (or every import holds as 'evidence_unverified'),
-- then drop the table. Dropping it loses only identifiers and hashes; documents re-read afterwards get new
-- seals. While the code that requires it is live, never drop it. Re-runnable.

begin;
drop table if exists public.document_evidence_runs;
commit;
