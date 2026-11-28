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
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { pagedSelectAll, type PagedQuery } from '../../../src/shared/paged-select';

export type CorrectionEntry = {
  at: string | null;
  by: 'customer' | 'tag_confirmed_by_customer';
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

export type CorrectionHistory = { complete: boolean; entries: CorrectionEntry[] };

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
