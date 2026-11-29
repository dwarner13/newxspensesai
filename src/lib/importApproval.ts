/**
 * Browser client for the shared import approval (owner GO "SHARED IMPORT APPROVAL", confirmed
 * directly to UI/UX 2026-11-28; plan §8.3 / §8.8 / §8.12).
 *
 * - import-readiness: the server's current evaluation of a statement (owner-scoped), and the list
 *   of statements waiting for approval after a reload.
 * - approve-statement: the customer's ONE approval of exactly the evaluation the card showed.
 * - commit-import: commits only a customer-approved statement; the server re-checks everything.
 * - tag-categorize-committed: the card's follow-up while Tag hasn't finished (at most 5 calls).
 *
 * The browser never decides readiness, never retries an approval on its own and never sends rows:
 * every result below is the server's.
 */
import type { HoldSentence } from '@/shared/importHoldSentences';

export type ReadinessState = 'ready' | 'limited' | 'held';
export type ReadinessVerification = 'independent' | 'same_source' | 'limited' | 'failed' | null;

export interface StagedTotals {
  deposits: { amount: number; cents: number; count?: number };
  withdrawals: { amount: number; cents: number; count?: number };
  netCashFlow?: { amount: number; cents: number };
  labels?: { deposits?: string; withdrawals?: string; netCashFlow?: string };
  count?: number;
  complete: boolean;
}

export interface ImportReadiness {
  state: ReadinessState;
  verification: ReadinessVerification;
  reason: string;
  evidence: {
    pages: { read: number | null; total: number | null };
    stagedRowCount: number;
    printedTotalsComparison: string | null;
    decidedBy: string | null;
    method: string | null;
    periodCheck: string | null;
    currency: { code: string | null; basis: string | null };
    held: { code: string; details: unknown } | null;
    stagedTotals: unknown;
    /** E4 (Attachments HQ d51d44cd): one-to-one transaction matching against an independent reading. */
    transactionMatch?: { rows: number; matched: number; current: 'pass' | 'fail' | 'unavailable' } | null;
    /** What the statement's dates are, statement-wide, from the sealed E4 record (Attachments HQ). */
    dateBasis?: 'transaction' | 'posted' | 'unknown' | null;
    /** E5 (Attachments HQ 08bc09c6): Byte's suggestions from the statement text; description masked. */
    rereadSuggestions?: RereadSuggestion[] | null;
    /** Section 9 (Attachments HQ baac89a1), from the sealed evidence; header and description text masked. */
    spreadsheet?: SpreadsheetDetail | null;
  };
  rowsFingerprint: string;
  evaluationId: string;
  version: string;
  /**
   * Server-decided (Attachments HQ b577981a; owner 2026-11-28: same-source approval is controlled
   * testing only). The card offers Approve ONLY when this is true; missing counts as false.
   */
  approvable?: boolean;
  /** A code, rendered only through the shared holdSentence function. */
  notApprovableReason?: string | null;
  /** P4: 'limited' statement or 'customer_attested' spreadsheet; null otherwise. */
  limitedApproval?: 'limited' | 'customer_attested' | null;
  /** P4: the confirmations approve-statement requires, exactly (e.g. transactions_reviewed). */
  requiredConfirmations?: string[];
}

export type TagStatus = 'finished' | 'pending' | 'incomplete' | 'failed' | 'timeout' | 'not_started';
export interface PostCommit { tag?: { status: TagStatus; updated?: number | null; total?: number | null } | null }

/** The server's hold sentence and action (src/shared/importHoldSentences, Attachments HQ a7fc2bbf). */
export type { HoldSentence, HoldAction } from '@/shared/importHoldSentences';

export interface ReadinessItem {
  importId: string;
  status: string;
  readiness: ImportReadiness;
  approvedCurrent: boolean;
  postCommit?: PostCommit | null;
  /** Served per item: the hold's customer sentence and action, or null when not held. Never mapped here. */
  hold?: HoldSentence | null;
  originalWithinRetention?: boolean;
  /** Card title and subtitle, from the server (b577981a). */
  fileName?: string | null;
  institution?: string | null;
  accountLast4?: string | null;
  period?: { start: string | null; end: string | null } | null;
  uploadedAt?: string | null;
  /** Plan 10.9 (Attachments HQ 0239711e): the same decision reread-statement accepts. */
  reread?: { action: 'reread' | 'retry' | 'upload_again' | 'none'; allowed: boolean; reason: string | null } | null;
  rereadsRemaining?: number | null;
}

export type RereadSuggestion = {
  id: string;
  kind: 'amount' | 'missing_row';
  statementValue: number;
  byteValue: number | null;
  row: { date: string | null; description: string; amount: number | null };
  decision: 'accept' | 'keep' | null;
};

const FN = '/.netlify/functions';
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

async function body(res: Response): Promise<Record<string, unknown>> {
  try { const b = await res.json(); return b && typeof b === 'object' ? b as Record<string, unknown> : {}; } catch { return {}; }
}

/** The served staged totals, only when every staged row was counted AND every page was read. */
export function displayableStagedTotals(r: ImportReadiness | null | undefined): StagedTotals | null {
  if (!r) return null;
  const t = r.evidence.stagedTotals as StagedTotals | null | undefined;
  const p = r.evidence.pages;
  const pagesComplete = p && p.read != null && p.total != null && p.total > 0 && p.read === p.total;
  if (!t || t.complete !== true || !pagesComplete) return null;
  if (!t.deposits || !t.withdrawals || typeof t.deposits.amount !== 'number' || typeof t.withdrawals.amount !== 'number') return null;
  return t;
}

export type ReadResult =
  | { kind: 'ok'; item: ReadinessItem }
  | { kind: 'not_found' }
  | { kind: 'unavailable' };

export async function getReadiness(importId: string, token: string): Promise<ReadResult> {
  try {
    const res = await fetch(`${FN}/import-readiness?importId=${encodeURIComponent(importId)}`, { headers: auth(token) });
    const b = await body(res);
    if (res.status === 404) return { kind: 'not_found' };
    if (!res.ok || !b.item) return { kind: 'unavailable' };
    return { kind: 'ok', item: b.item as ReadinessItem };
  } catch { return { kind: 'unavailable' }; }
}

export type ListResult = { kind: 'ok'; items: ReadinessItem[] } | { kind: 'unavailable' };

/** The caller's statements that aren't committed yet (newest first), each with its evaluation. */
export async function listWaiting(token: string): Promise<ListResult> {
  try {
    const res = await fetch(`${FN}/import-readiness`, { headers: auth(token) });
    const b = await body(res);
    if (!res.ok || !Array.isArray(b.items)) return { kind: 'unavailable' };
    // Items that couldn't be evaluated carry an error; they are not shown as approvable.
    return { kind: 'ok', items: (b.items as Array<ReadinessItem & { error?: string }>).filter(i => !i.error && i.readiness) };
  } catch { return { kind: 'unavailable' }; }
}

export type ApproveResult =
  | { kind: 'approved'; readiness?: ImportReadiness }
  | { kind: 'already_committed' }
  | { kind: 'stale'; readiness?: ImportReadiness }
  | { kind: 'not_approvable'; readiness?: ImportReadiness }
  /** P4: the server needs exactly these confirmations. */
  | { kind: 'confirmations_required'; confirms: string[] }
  | { kind: 'unavailable'; retryable: boolean }
  | { kind: 'error'; code: string };

export async function approveStatement(
  args: {
    importId: string; evaluationId: string; rowsFingerprint: string;
    acknowledgement?: { kind: 'limited_verification'; confirms: string[] };
  },
  token: string,
): Promise<ApproveResult> {
  try {
    const res = await fetch(`${FN}/approve-statement`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth(token) },
      body: JSON.stringify(args),
    });
    const b = await body(res);
    const readiness = b.readiness as ImportReadiness | undefined;
    if (res.ok && b.error === 'already_committed') return { kind: 'already_committed' };
    if (res.ok && b.approved === true) return { kind: 'approved', readiness };
    if (res.status === 409 && b.error === 'approval_stale') return { kind: 'stale', readiness };
    if (res.status === 409 && b.error === 'not_approvable') return { kind: 'not_approvable', readiness };
    if (res.status === 409 && b.error === 'confirmations_required') {
      const list = Array.isArray(b.confirms) ? b.confirms : Array.isArray(b.requiredConfirmations) ? b.requiredConfirmations : [];
      return { kind: 'confirmations_required', confirms: (list as unknown[]).map(String) };
    }
    if (res.status === 503) return { kind: 'unavailable', retryable: b.retryable === true };
    return { kind: 'error', code: String(b.error || res.status) };
  } catch { return { kind: 'unavailable', retryable: true }; }
}

export type CommitResult =
  | { kind: 'committed'; insertedCount: number | null; postCommit: PostCommit | null }
  | { kind: 'already_committed'; postCommit: PostCommit | null }
  | { kind: 'approval_required' }
  | { kind: 'stale'; readiness?: ImportReadiness }
  | { kind: 'held'; code: string; readiness?: ImportReadiness }
  | { kind: 'unavailable'; retryable: boolean }
  | { kind: 'error'; code: string };

export async function commitApproved(importId: string, token: string): Promise<CommitResult> {
  try {
    const res = await fetch(`${FN}/commit-import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth(token) },
      body: JSON.stringify({ importId }),
    });
    const b = await body(res);
    const postCommit = (b.postCommit as PostCommit | undefined) ?? null;
    if (res.ok && b.error === 'already_committed') return { kind: 'already_committed', postCommit };
    if (res.ok && b.ok === true) return { kind: 'committed', insertedCount: typeof b.insertedCount === 'number' ? b.insertedCount : null, postCommit };
    if (res.status === 409 && b.error === 'approval_required') return { kind: 'approval_required' };
    if (res.status === 409 && (b.error === 'approval_stale' || b.error === 'not_approvable')) return { kind: 'stale', readiness: b.readiness as ImportReadiness | undefined };
    if (res.status === 422) return { kind: 'held', code: String(b.error || 'not_approvable'), readiness: b.readiness as ImportReadiness | undefined };
    if (res.status === 503) return { kind: 'unavailable', retryable: b.retryable === true };
    return { kind: 'error', code: String(b.error || res.status) };
  } catch { return { kind: 'unavailable', retryable: true }; }
}

export type RereadResult =
  | { kind: 'started'; rereadsRemaining?: number | null }
  /** The server's message: the original is gone or the daily limit is reached; upload again instead. */
  | { kind: 'upload_again'; message: string | null }
  | { kind: 'limit'; message: string | null; rereadsRemaining?: number | null }
  | { kind: 'in_progress' }
  | { kind: 'not_needed' }
  | { kind: 'already_committed' }
  | { kind: 'unavailable'; retryable: boolean }
  | { kind: 'error'; code: string };

/** Customer-initiated re-read of a held statement (reread-statement, Attachments HQ 040d3482). */
export async function rereadStatement(importId: string, token: string): Promise<RereadResult> {
  try {
    const res = await fetch(`${FN}/reread-statement`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth(token) },
      body: JSON.stringify({ importId }),
    });
    const b = await body(res);
    const message = typeof b.message === 'string' ? b.message : null;
    const rereadsRemaining = Number.isInteger(b.rereadsRemaining) ? (b.rereadsRemaining as number) : null;
    if (res.status === 202 || (res.ok && b.started === true)) return { kind: 'started', rereadsRemaining };
    if (res.status === 410) return { kind: 'upload_again', message };
    if (res.status === 429) return { kind: 'limit', message, rereadsRemaining };
    if (res.status === 409 && b.error === 'reread_in_progress') return { kind: 'in_progress' };
    if (res.status === 409 && b.error === 'reread_not_needed') return { kind: 'not_needed' };
    if (res.status === 409 && b.error === 'already_committed') return { kind: 'already_committed' };
    if (res.status === 503) return { kind: 'unavailable', retryable: b.retryable === true };
    return { kind: 'error', code: String(b.error || res.status) };
  } catch { return { kind: 'unavailable', retryable: true }; }
}

export type SuggestionResult =
  | { kind: 'applied'; readiness: ImportReadiness | null }
  /** The card showed an older evaluation, or the choice was already made: re-read and show what's served. */
  | { kind: 'stale'; readiness: ImportReadiness | null }
  | { kind: 'already_committed' }
  | { kind: 'unavailable'; retryable: boolean }
  | { kind: 'error'; code: string };

/**
 * E5: the customer's choice on ONE suggestion, sent only from an explicit tap. Only the suggestion id
 * goes to the server; it applies the value from the sealed evidence for the evaluation the card showed.
 */
export async function applySuggestion(
  args: { importId: string; suggestionId: string; decision: 'accept' | 'keep'; evaluationId: string },
  token: string,
): Promise<SuggestionResult> {
  try {
    const res = await fetch(`${FN}/apply-reread-suggestion`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth(token) },
      body: JSON.stringify(args),
    });
    const b = await body(res);
    const r = (b.readiness && typeof b.readiness === 'object' ? b.readiness : null) as ImportReadiness | null;
    if (res.ok && b.ok === true) return { kind: 'applied', readiness: r };
    if (res.status === 409 && b.error === 'already_committed') return { kind: 'already_committed' };
    if (res.status === 409) return { kind: 'stale', readiness: r };
    if (res.status === 503) return { kind: 'unavailable', retryable: b.retryable === true };
    return { kind: 'error', code: String(b.error || res.status) };
  } catch { return { kind: 'unavailable', retryable: true }; }
}

/**
 * The served E4 counts for the transaction-level line, only when the server's check passed and every
 * row matched (Attachments HQ: show nothing otherwise until the policy question is settled).
 */
export function displayableSecondReading(r: ImportReadiness | null | undefined): { matched: number; total: number } | null {
  const m = r?.evidence.transactionMatch;
  if (!m || m.current !== 'pass' || !Number.isInteger(m.rows) || m.rows <= 0 || m.matched !== m.rows) return null;
  return { matched: m.matched, total: m.rows };
}

export type SpreadsheetDetail = {
  mapping: { method: string; columns: Array<{ role: string; header: string }> } | null;
  direction: { method: string; convention?: string };
  excludedTotals: Array<{ sheet: string; row: number; date: string | null; amount: number | null; description: string }>;
  /** Optional, if served: example rows shown beside the money in / out line. */
  examples?: Array<{ date: string | null; description: string; amount: number | null; direction: 'in' | 'out' }>;
  counts: unknown;
};

/** Tag is done only when the server recorded 'finished'. */
export function tagFinished(pc: PostCommit | null | undefined): boolean {
  return pc?.tag?.status === 'finished';
}

/** Prime HQ §8.12: while Tag hasn't finished, the card asks Tag again, at most this many times. */
export const MAX_TAG_FOLLOW_UPS = 5;

/** One customer-JWT Tag pass for this import. Returns true only when Tag reports ok && complete. */
export async function tagFollowUp(importId: string, token: string): Promise<boolean> {
  try {
    const res = await fetch(`${FN}/tag-categorize-committed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth(token) },
      body: JSON.stringify({ importId }),
    });
    const b = await body(res);
    return res.ok && b.ok === true && b.complete === true;
  } catch { return false; }
}
