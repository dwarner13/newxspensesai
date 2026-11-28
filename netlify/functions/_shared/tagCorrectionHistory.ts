/**
 * Authoritative correction history for one transaction (owner "TAG APPROVAL RECONCILIATION",
 * 2026-11-27: "Retrieve authoritative correction history"). ONE reader, used by the
 * tag-correction-history endpoint and available to Prime's consultation / tag_status.
 *
 * Sources (all written history-first, Integrity Part 2 §9 — a record exists only for a change that
 * was attempted with its record saved, and is voided when the change did not apply):
 *  - 'user_edit.row'                        the customer's own edit in the app (tx-update-category);
 *  - '<action>.row'                         a Tag proposal the customer confirmed (rule / bulk move /
 *                                           apply suggestions), one record per changed transaction;
 *  - 'recategorize_single_transaction'      a confirmed single-transaction change.
 * Voided records ('….void') are never returned. Complete, paged, owner-scoped read; an incomplete
 * read says so (complete:false) and is never presented as the whole history.
 *
 * Owner "ATOMIC CORRECTION MIGRATION DIRECTION" (2026-11-28): read-only retrieval for Prime and Tag
 * intelligence. When the atomic migration is applied, the authoritative source is
 * public.transaction_change_history (one record per change, written in the same database transaction);
 * until then — and only when that table does not exist — the legacy record-first log above is read,
 * and every result says which one it came from (origin). READ-ONLY: this module never writes.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { pagedSelectAll, type PagedQuery } from '../../../src/shared/paged-select';

export type CorrectionEntry = {
  at: string | null;
  /** Who made the change. 'automatic' = an automatic categorizer; 'unattributed' = a path that did not say (never guessed). */
  by: 'customer' | 'tag_confirmed_by_customer' | 'automatic' | 'unattributed';
  /** Owner correction source (atomic history only), e.g. customer_correction, tag_approved_proposal, automatic_categorization, category_merge, direction_correction, undo. */
  source?: string;
  /** Automatic categorization: the rule / memory / map that decided, and the reason code. Null when not recorded — never invented. */
  ruleId?: string | null;
  reason?: string | null;
  /** Every changed field, before and after (atomic history only). */
  changes?: Record<string, { from: unknown; to: unknown }>;
  /** An undo: the sequence number of the change it reverses (atomic history only). */
  reverts?: number | null;
  seq?: number;
  action: string;
  previousCategory: string | null;
  previousSubcategory: string | null;
  newCategory: string | null;
  newSubcategory: string | null;
  /** The confirmation the change belongs to (client message id of the proposal turn), when recorded. */
  receiptRef: string | null;
  /** A type (direction) change: income / expense before and after. */
  previousType?: string;
  newType?: string;
};

export type HistoryOrigin = 'atomic_history' | 'legacy_activity_log';
export type CorrectionHistory = { complete: boolean; entries: CorrectionEntry[]; origin?: HistoryOrigin };

/** PostgREST / Postgres "table does not exist" (the migration is not applied yet). */
export function isMissingTable(error: unknown): boolean {
  // pagedSelectAll passes the message string; a direct query passes the error object.
  if (typeof error === 'string') return /does not exist|could not find the table/i.test(error);
  const e = error as { code?: unknown; message?: unknown } | null;
  const code = String(e?.code ?? '');
  return code === 'PGRST205' || code === '42P01' || /does not exist|could not find the table/i.test(String(e?.message ?? ''));
}

type AtomicRaw = {
  id: number | string; seq: number | string; transaction_id: string; change_kind: string; action: string | null;
  proposal_ref: string | null; reverts_id: number | string | null; rule_id: string | null; reason: string | null;
  previous_values: Record<string, unknown> | null; new_values: Record<string, unknown> | null; created_at: string | null;
};
const ATOMIC_COLUMNS = 'id, seq, transaction_id, change_kind, action, proposal_ref, reverts_id, rule_id, reason, previous_values, new_values, created_at';
const BY_KIND: Record<string, CorrectionEntry['by']> = {
  customer_correction: 'customer', direction_correction: 'customer', direct_client: 'customer',
  tag_approved_proposal: 'tag_confirmed_by_customer', category_merge: 'tag_confirmed_by_customer', undo: 'tag_confirmed_by_customer',
  automatic_categorization: 'automatic', server_unattributed: 'unattributed', system: 'unattributed',
};

export function entryFromAtomic(r: AtomicRaw, seqById: Map<string, number>): CorrectionEntry {
  const prev = r.previous_values ?? {}; const next = r.new_values ?? {};
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const k of new Set([...Object.keys(prev), ...Object.keys(next)])) changes[k] = { from: prev[k] ?? null, to: next[k] ?? null };
  const str = (v: unknown) => (v === undefined || v === null ? null : String(v));
  const typeFrom = str(prev.type ?? prev.direction); const typeTo = str(next.type ?? next.direction);
  return {
    at: r.created_at ?? null,
    by: BY_KIND[r.change_kind] ?? 'unattributed',
    source: r.change_kind,
    action: r.action ?? r.change_kind,
    previousCategory: 'category' in changes ? str(prev.category) : null,
    previousSubcategory: 'subcategory' in changes ? str(prev.subcategory) : null,
    newCategory: 'category' in changes ? str(next.category) : null,
    newSubcategory: 'subcategory' in changes ? str(next.subcategory) : null,
    receiptRef: r.proposal_ref ?? null,
    ruleId: r.rule_id ?? null,
    reason: r.reason ?? null,
    changes,
    reverts: r.reverts_id === null || r.reverts_id === undefined ? null : (seqById.get(String(r.reverts_id)) ?? null),
    seq: Number(r.seq),
    ...(typeFrom !== null || typeTo !== null ? { previousType: typeFrom ?? undefined, newType: typeTo ?? undefined } : {}),
  };
}

async function readAtomic(sb: SupabaseClient, userId: string, transactionId: string): Promise<CorrectionHistory | 'missing'> {
  const read = await pagedSelectAll<AtomicRaw>(() => sb.from('transaction_change_history')
    .select(ATOMIC_COLUMNS)
    .eq('user_id', userId)
    .eq('transaction_id', transactionId)
    .order('seq', { ascending: true }) as unknown as PagedQuery);
  if (read.error) return isMissingTable(read.error) ? 'missing' : { complete: false, entries: [], origin: 'atomic_history' };
  const seqById = new Map(read.rows.map(r => [String(r.id), Number(r.seq)]));
  return { complete: read.complete && !read.truncated, entries: read.rows.map(r => entryFromAtomic(r, seqById)), origin: 'atomic_history' };
}

const SINGLE = 'recategorize_single_transaction';

type Raw = {
  id: string; created_at: string | null; change_source: string | null; change_note: string | null;
  previous_category: string | null; previous_subcategory: string | null; new_category: string | null; new_subcategory: string | null;
};

export function entryFromRecord(r: Raw): CorrectionEntry | null {
  const src = String(r.change_source ?? '');
  if (!src || src.endsWith('.void')) return null;
  const isCustomer = src === 'user_edit.row' || src === 'type_fix.row';
  const isTagRow = src.endsWith('.row') && !isCustomer;
  if (!isCustomer && !isTagRow && src !== SINGLE) return null;
  const receipt = /receipt ([^)\s;]+)/.exec(String(r.change_note ?? ''));
  return {
    at: r.created_at ?? null,
    by: isCustomer ? 'customer' : 'tag_confirmed_by_customer',
    action: src === 'type_fix.row' ? 'type_fix' : isTagRow ? src.slice(0, -'.row'.length) : isCustomer ? 'customer_edit' : SINGLE,
    previousCategory: r.previous_category ?? null,
    previousSubcategory: r.previous_subcategory ?? null,
    newCategory: r.new_category ?? null,
    newSubcategory: r.new_subcategory ?? null,
    receiptRef: receipt && receipt[1] !== 'unknown' && receipt[1] !== 'none' ? receipt[1] : null,
    ...(() => { const m = /type=([a-z]+)->([a-z]+)/.exec(String(r.change_note ?? '')); return m ? { previousType: m[1], newType: m[2] } : {}; })(),
  };
}

export async function getTransactionCorrectionHistory(sb: SupabaseClient, userId: string, transactionId: string): Promise<CorrectionHistory> {
  const atomic = await readAtomic(sb, userId, transactionId);
  if (atomic !== 'missing') return atomic;
  const legacy = await readLegacy(sb, userId, transactionId);
  return { ...legacy, origin: 'legacy_activity_log' };
}

async function readLegacy(sb: SupabaseClient, userId: string, transactionId: string): Promise<CorrectionHistory> {
  const read = await pagedSelectAll<Raw>(() => sb.from('tag_activity_log')
    .select('id, created_at, change_source, change_note, previous_category, previous_subcategory, new_category, new_subcategory')
    .eq('user_id', userId)
    .eq('transaction_id', transactionId)
    .order('created_at', { ascending: true })
    .order('id', { ascending: true }) as unknown as PagedQuery);
  if (read.error) return { complete: false, entries: [] };
  const entries = read.rows.map(entryFromRecord).filter((e): e is CorrectionEntry => e !== null);
  return { complete: read.complete && !read.truncated, entries };
}

/**
 * The customer's most recent corrections across all transactions (newest first), for Prime and Tag
 * intelligence ("what did the customer correct, and how?"). Atomic history only: until the migration is
 * applied this returns { available: false } instead of guessing from the legacy log. Read-only.
 */
export async function getRecentCorrections(sb: SupabaseClient, userId: string, limit = 100):
  Promise<{ available: true; complete: boolean; entries: Array<CorrectionEntry & { transactionId: string }> } | { available: false }> {
  const n = Math.max(1, Math.min(500, Math.floor(limit)));
  const { data, error } = await sb.from('transaction_change_history').select(ATOMIC_COLUMNS)
    .eq('user_id', userId).order('seq', { ascending: false }).limit(n + 1);
  if (error) return isMissingTable(error) ? { available: false } : { available: true, complete: false, entries: [] };
  const rows = (data ?? []) as AtomicRaw[];
  const seqById = new Map(rows.map(r => [String(r.id), Number(r.seq)]));
  return {
    available: true,
    complete: rows.length <= n,
    entries: rows.slice(0, n).map(r => ({ ...entryFromAtomic(r, seqById), transactionId: String(r.transaction_id) })),
  };
}
