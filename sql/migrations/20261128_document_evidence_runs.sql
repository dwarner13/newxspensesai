-- document_evidence_runs: the AUTHORITATIVE reading-run record per document (owner GO to PREPARE, 2026-11-28;
-- NOT to be run against live Supabase without a separate owner GO). Plan: SHARED_IMPORT_APPROVAL_PLAN.md 8.14.
--
-- Why: user_documents.extracted_data (which holds the OCR worker's document seal) may be browser-writable until
-- least privilege lands. A complete, consistent OLDER evidence set (document seal + import evidence + import
-- seal, all genuine) could be put back. The OCR worker now also records the run it sealed HERE, where the
-- browser can neither read nor write; the import gate accepts a document seal only when its run id and
-- signature hash equal this record. An older set then fails, because the authoritative run has moved on.
--
-- Access: RLS on with NO policies, and ALL privileges revoked from anon / authenticated / public, so a later
-- permissive policy cannot open it. Only the service role (server functions) reads and writes, with exactly
-- SELECT / INSERT / UPDATE / DELETE.
-- Contents: identifiers and hashes only. No statement text, amounts or personal information.
-- Lifetime: one row per document, removed with the document (ON DELETE CASCADE). It outlives the 72-hour
-- original on purpose: a pending import's evidence still needs it after the file is gone.
-- Compatibility: no backfill. Documents read before this table existed have no row, so their imports are held
-- 'evidence_unverified' and offer Re-read (within 72 h) or Upload again. Nothing is ever auto-trusted.
-- Deploy order: apply this migration BEFORE the code that reads it (without the table every import holds).
-- Re-runnable. Rollback: 20261128_document_evidence_runs.ROLLBACK.sql.

begin;

create table if not exists public.document_evidence_runs (
  document_id       uuid primary key references public.user_documents(id) on delete cascade,
  user_id           uuid not null,
  run_id            text not null check (char_length(run_id) between 1 and 200),
  doc_seal_sig_hash text not null check (doc_seal_sig_hash ~ '^[0-9a-f]{64}$'),
  recorded_at       timestamptz not null default now()
);

comment on table public.document_evidence_runs is
  'Server-only authoritative OCR reading run per document (identifiers + hashes only). No client access. Plan 8.14.';

create index if not exists document_evidence_runs_user_id_idx on public.document_evidence_runs (user_id);

alter table public.document_evidence_runs enable row level security;
-- No policies on purpose: with RLS on, every client role is denied.
do $$
declare p record;
begin
  for p in select policyname from pg_policies where schemaname = 'public' and tablename = 'document_evidence_runs' loop
    execute format('drop policy %I on public.document_evidence_runs', p.policyname);
  end loop;
end $$;

revoke all on table public.document_evidence_runs from public;
revoke all on table public.document_evidence_runs from anon;
revoke all on table public.document_evidence_runs from authenticated;
-- Supabase default privileges grant ALL at create; reset service_role to exactly s / i / u / d
-- (no TRUNCATE / TRIGGER / REFERENCES), as Prime HQ's PG17 run found.
revoke all on table public.document_evidence_runs from service_role;
grant select, insert, update, delete on table public.document_evidence_runs to service_role;

commit;
