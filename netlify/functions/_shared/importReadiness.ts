/**
 * Import readiness: ONE evaluation shared by the approval card and the commit (SERVER-ONLY).
 * Owner GO "SHARED IMPORT APPROVAL" (2026-11-28), design §8 of SHARED_IMPORT_APPROVAL_PLAN.md.
 *
 * The page-coverage hold and the reconciliation gate's decision live here, moved unchanged from
 * commit-import, so the card's evaluation and the commit cannot disagree.
 */
import { decideReconciliation, type ReconciliationBasis } from './accountReconciliation.js';
import { checkRowsWithinPeriod, describePeriodCheck, type PrintedPeriod } from './statementPeriodCheck.js';
import { currencyHold, type StatementCurrency } from './statementCurrency.js';
import { pagesNotReadSentence } from '../../../src/shared/importHoldSentences';
import { readFlag } from '../../../src/shared/env-flags';
import { rowMatchKey, transactionMatchHolds, unmatchedCurrentRows, type MatchableRow } from './transactionMatch.js';
import { cardText } from './spreadsheetRules.js';
import { createHash, createHmac, timingSafeEqual } from 'crypto';

const round2 = (n: number) => Math.round(n * 100) / 100;

export type PageCoverageHold = {
  reason: string;
  pagesRead: number;
  pagesTotal: number;
  message: string;
};

/**
 * Hold when the OCR pass recorded that it did not read every page of the statement
 * (extracted_data.pageCoverage.incomplete: page cap, early stop or failed pages; AR-1c §C6 'partial',
 * extraction confidence 'partial_pages'). Returns null when complete or when no coverage was
 * recorded: the main path reads every page, and the totals gate still applies to it.
 */
export function pageCoverageHold(extractedData: unknown): PageCoverageHold | null {
  const cov = (extractedData as { pageCoverage?: Record<string, unknown> } | null | undefined)?.pageCoverage;
  if (!cov || cov.incomplete !== true) return null;
  const pagesRead = Number(cov.pagesRead) || 0;
  const pagesTotal = Number(cov.pagesTotal) || 0;
  const reason = String(cov.reason || 'incomplete');
  // Only real options: while coverage is incomplete every commit of this import is refused, and no path
  // merges separately uploaded pages, so the customer's action is a fresh upload of the whole statement.
  // (Importing what was read, with the missing pages acknowledged, would be an owner decision.)
  // One wording for the card, Byte and commit-import (src/shared/importHoldSentences).
  const message = pagesNotReadSentence({ pagesRead, pagesTotal, reason });
  return { reason, pagesRead, pagesTotal, message };
}

export type ReconciliationGateResult = {
  gated: boolean;
  reason: string;
  /** independent | same_source | limited | failed (absent on other early holds). */
  verification?: 'independent' | 'same_source' | 'limited' | 'failed';
  /** What the decision used (recorded with the verification state; never changes the decision). */
  evidence?: { decidedBy: string; method: string | null; totalsComparison: string | null; periodCheck?: string };
  details?: {
    bank_total_deducted: number;
    bank_total_added: number;
    row_total_deducted: number;
    row_total_added: number;
    delta_deducted: number;
    delta_added: number;
    tolerance: number;
    source: string;
    /** Batch 2: 'totals' or 'balance_identity'. */
    method?: string;
  };
};

/**
 * The reconciliation gate's decision (pure). Moved unchanged from commit-import's runReconciliationGate
 * (owner GO 'SHARED IMPORT APPROVAL', design §8.1) so the approval card's evaluation and the commit run
 * the SAME code. commit-import keeps a thin wrapper that reads statement_breakdown_json and calls this.
 */
export function reconciliationGateDecision(
  sbd: unknown,
  transactionsToInsert: Array<{ amount?: number | string | null }>,
  importId: string,
): ReconciliationGateResult {
  const TOLERANCE = 0.05;

  const stmtTotals =
    sbd && typeof sbd === 'object' ? (sbd as Record<string, unknown>).statementTotals : null;

  if (!stmtTotals || typeof stmtTotals !== 'object') {
    // Check for user-attested balances stored as a sibling key
    const attested = sbd && typeof sbd === 'object' ? (sbd as Record<string, unknown>).attestedBalances : null;
    if (attested && typeof attested === 'object') {
      const ab = attested as Record<string, unknown>;
      const opening = Number(ab.openingBalance);
      const closing = Number(ab.closingBalance);
      if (Number.isFinite(opening) && Number.isFinite(closing)) {
        // Derive expected totals from rows + attested balances using identity:
        //   opening - totalDeducted + totalAdded = closing
        // We have rows, so compute row sums here (same logic as the normal gate path below)
        let rowDed = 0;
        let rowAdd = 0;
        for (const tx of transactionsToInsert) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- moved unchanged from commit-import
          const amt = Number((tx as any)?.amount);
          if (!Number.isFinite(amt)) continue;
          if (amt < 0) rowDed += Math.abs(amt);
          else if (amt > 0) rowAdd += amt;
        }
        rowDed = round2(rowDed);
        rowAdd = round2(rowAdd);
        const expectedClosing = round2(opening - rowDed + rowAdd);
        const discrepancy = Math.abs(expectedClosing - closing);
        const reconciled = discrepancy <= TOLERANCE;
        console.log('[CommitImport][Gate] Attested-balance reconciliation', {
          importId, opening, closing, rowDed, rowAdd,
          expectedClosing, discrepancy, reconciled,
          attestedBy: ab.attestedBy, attestedAt: ab.attestedAt,
        });
        return {
          gated: !reconciled,
          reason: reconciled ? 'attested_reconciled' : 'attested_discrepancy',
          details: {
            bank_total_deducted: rowDed,
            bank_total_added: rowAdd,
            row_total_deducted: rowDed,
            row_total_added: rowAdd,
            delta_deducted: round2(discrepancy),
            delta_added: 0,
            tolerance: TOLERANCE,
            source: `user_attested:${String(ab.attestedBy || 'unknown')}`,
          },
        };
      }
    }
    console.warn('[CommitImport][Gate] HELD — no statementTotals and no attested balances', { importId });
    return { gated: true, reason: 'no_statement_totals', verification: 'limited' };
  }

  const totalsObj = stmtTotals as Record<string, unknown>;
  // Batch 1 (owner 2026-11-28): a total that is not printed is null (normalize records only figures
  // found in the statement's own text), never 0.
  const absent = (v: unknown) => v === null || v === undefined;
  const dRaw = totalsObj.totalDeducted;
  const aRaw = totalsObj.totalAdded;
  if ((!absent(dRaw) && !Number.isFinite(Number(dRaw))) || (!absent(aRaw) && !Number.isFinite(Number(aRaw)))) {
    console.warn('[CommitImport][Gate] statementTotals present but values non-finite, blocking commit (data problem)', { importId });
    return {
      gated: true,
      reason: 'invalid_statement_totals',
      details: {
        bank_total_deducted: 0,
        bank_total_added: 0,
        row_total_deducted: 0,
        row_total_added: 0,
        delta_deducted: 0,
        delta_added: 0,
        tolerance: TOLERANCE,
        source: 'invalid_statement_totals',
      },
    };
  }
  const bankDeducted = absent(dRaw) ? null : Number(dRaw);
  const bankAdded = absent(aRaw) ? null : Number(aRaw);

  let rowDeducted = 0;
  let rowAdded = 0;
  for (const tx of transactionsToInsert) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- moved unchanged from commit-import
    const amt = Number((tx as any)?.amount);
    if (!Number.isFinite(amt)) continue;
    if (amt < 0) rowDeducted += Math.abs(amt);
    else if (amt > 0) rowAdded += amt;
  }
  rowDeducted = round2(rowDeducted);
  rowAdded = round2(rowAdded);
  const source = String(totalsObj.source || 'unknown');

  // Batch 2 (owner 2026-11-28): account-specific reconciliation (_shared/accountReconciliation.ts).
  // Claude's totals are oriented by the statement's own arithmetic for owed accounts (card / line of
  // credit); statements that print only opening and closing balances are checked with the balance
  // identity, using label-anchored balances only. Orientation applies only to Claude's own totals.
  const rawBasis = (sbd as Record<string, unknown>)?.reconciliationBasis as ReconciliationBasis | undefined;
  const basis: ReconciliationBasis | null = rawBasis && typeof rawBasis === 'object'
    ? { ...rawBasis, totalsOrientation: source === 'claude_vision' ? rawBasis.totalsOrientation : 'as_named' }
    : null;
  // Step 4 (owner GO 2026-11-28): when totals read from the statement's OWN text (a channel different
  // from the rows: printedTotalsSources.ocr_text, e.g. the universal reader) exist, they decide. A match
  // is 'independent'; a mismatch holds, even if the same-source totals agree (AR-1c §C5: independent
  // disagreement holds). Their orientation comes from the labels, so no swap is ever applied.
  const check = (sbd as Record<string, unknown>)?.printedTotalsCheck as { rowsSource?: string } | undefined;
  const indSrc = ((sbd as Record<string, unknown>)?.printedTotalsSources as Record<string, Record<string, unknown> | undefined> | undefined)?.ocr_text;
  const indD = indSrc && typeof indSrc.totalDeducted === 'number' && Number.isFinite(indSrc.totalDeducted) ? indSrc.totalDeducted : null;
  const indA = indSrc && typeof indSrc.totalAdded === 'number' && Number.isFinite(indSrc.totalAdded) ? indSrc.totalAdded : null;
  const useIndependent = Boolean(check?.rowsSource && check.rowsSource !== 'ocr_text' && indD !== null && indA !== null);
  const chosenSource = useIndependent ? String(indSrc?.source || 'ocr_text') : source;
  const decision = useIndependent
    ? decideReconciliation({ totalDeducted: indD, totalAdded: indA }, basis ? { ...basis, totalsOrientation: 'as_named' } : null, rowDeducted, rowAdded)
    : decideReconciliation({ totalDeducted: bankDeducted, totalAdded: bankAdded }, basis, rowDeducted, rowAdded);
  if (decision.state === 'limited') {
    console.warn('[CommitImport][Gate] HELD — no printed totals or anchored balances to check against (limited verification)', { importId });
    return { gated: true, reason: 'no_statement_totals', verification: 'limited' };
  }
  const expected = decision.expected && 'out' in decision.expected ? decision.expected : null;
  const deltaDeducted = expected ? Math.abs(rowDeducted - expected.out) : 0;
  const deltaAdded = expected ? Math.abs(rowAdded - expected.in) : 0;

  console.log('[CommitImport][Gate] Reconciliation check', {
    importId,
    method: decision.method,
    accountClass: basis?.accountClass ?? null,
    orientation: basis?.totalsOrientation ?? null,
    bank: { deducted: bankDeducted, added: bankAdded, source, decidedBy: chosenSource },
    row: { deducted: rowDeducted, added: rowAdded },
    tolerance: TOLERANCE,
  });

  // Step 6 (E4), first check: every row inside the statement's printed period (read from its own text
  // by normalize). Totals cannot see a wrong date (adversarial A4). Unavailable → recorded, no effect.
  const periodCheck = checkRowsWithinPeriod(
    (sbd as Record<string, unknown>)?.printedPeriodFromText as PrintedPeriod | undefined,
    transactionsToInsert.map((tx) => (tx as { date?: unknown })?.date),
    { owedAccount: basis?.accountClass === 'owed' },
  );
  const outsidePeriod = decision.state === 'reconciled' && periodCheck.status === 'rows_outside_period';
  const failed = decision.state === 'failed' || outsidePeriod;
  // Recorded separately from the gate decision (owner: keep extraction accuracy, independent
  // verification and import readiness apart). 'independent' only when the printed totals came from a
  // different channel than the rows (AR-1c §C5); totals read by the same reader as the rows are
  // 'same_source', never called independent.
  const totalsChannel = chosenSource === 'claude_vision' ? 'claude_vision' : 'ocr_text';
  const verification = failed
    ? 'failed'
    : check?.rowsSource && check.rowsSource !== totalsChannel ? 'independent' : 'same_source';

  return {
    gated: failed,
    reason: outsidePeriod ? 'rows_outside_period' : failed ? 'reconciliation_failed' : 'reconciled',
    verification,
    // Prime HQ P5 note on Step 4: when Claude's totals and the independent reading disagree but the rows
    // match the independent one, Claude misread its totals, not its rows. That is recorded, not held.
    evidence: {
      decidedBy: chosenSource,
      method: decision.method,
      totalsComparison: ((sbd as Record<string, unknown>)?.printedTotalsCheck as { comparison?: string } | undefined)?.comparison ?? null,
      // Owner: distinguish a printed period from the estimated 45-day window; 'unavailable' is never a pass.
      periodCheck: describePeriodCheck(periodCheck),
    },
    details: {
      bank_total_deducted: expected ? expected.out : (bankDeducted ?? 0),
      bank_total_added: expected ? expected.in : (bankAdded ?? 0),
      row_total_deducted: rowDeducted,
      row_total_added: rowAdded,
      delta_deducted: round2(deltaDeducted),
      delta_added: round2(deltaAdded),
      tolerance: TOLERANCE,
      source,
      method: decision.method ?? undefined,
    },
  };
}


// ─────────────────────────────────────────────────────────────────────────────────────────────────────
// Evaluation shared by the approval card (approve-statement, import-readiness, sync) and commit-import.
// ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** Bumped whenever the evaluation rules change: a deploy that changes them invalidates pending approvals. */
export const READINESS_VERSION = 'import-readiness/v1';

export type StagedRow = { id: string; data_json?: Record<string, unknown> | null };

/** The amount and date the commit gate sees for a staged row (same derivation as commit-import's transform). */
export function gateRowOf(row: StagedRow): { amount: number; date: string } {
  const tx = (row?.data_json || {}) as Record<string, unknown>;
  const amount = Number(tx.amount) || 0;
  const rawDate = String(tx.date || tx.posted_at || tx.occurred_at || new Date().toISOString().split('T')[0]);
  return { amount, date: rawDate.split('T')[0] };
}

const stable = (v: unknown): string => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable(o[k])}`).join(',')}}`;
};
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Fingerprint of the staged rows the customer approves (id, date, amount, direction, description), order-free. */
export function rowsFingerprint(rows: readonly StagedRow[]): string {
  const items = rows.map((r) => {
    const tx = (r?.data_json || {}) as Record<string, unknown>;
    const g = gateRowOf(r);
    return [String(r.id), g.date, g.amount, Math.sign(g.amount), String(tx.description ?? tx.merchant ?? '')];
  });
  items.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return sha256(stable(items));
}

export type ReadinessState = 'ready' | 'limited' | 'held';
export type ImportReadiness = {
  state: ReadinessState;
  verification: 'independent' | 'same_source' | 'limited' | 'customer_attested' | 'failed' | null;
  /** The hold code ('pages_not_read', 'currency_not_supported', 'reconciliation_failed', 'no_statement_totals', 'rows_outside_period', …) or 'reconciled'. */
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
    /** Deposits / Withdrawals preview; the card hides it unless complete (and pages complete). */
    stagedTotals: unknown;
    /** For a statement without printed totals: the section 3 evidence (E1-E4) and whether it suffices. */
    limitedEvidence?: LimitedEvidence | null;
    /**
     * Spreadsheets (UI/UX): what each confirmation confirms, from the SEALED evidence: the matched headings per
     * role, the direction (and any convention the server applied), the excluded rows that look like totals.
     */
    spreadsheet?: {
      mapping: { method: string; columns: Array<{ role: string; header: string }> } | null;
      direction: { method: string; convention?: string };
      excludedTotals: Array<{ sheet: string; row: number; date: string | null; amount: number | null; description: string }>;
      /** 3 of the customer's staged rows AFTER any convention, beside the direction line (masked description). */
      examples: Array<{ date: string | null; description: string; amount: number; direction: 'in' | 'out' }>;
      counts: unknown;
    } | null;
    /**
     * E5 Tier A suggestions for the correction panel (UI/UX), from the SEALED E4 record and the SIGNED decision
     * record only; descriptions masked like the spreadsheet detail. Accept / Keep sends only the id.
     */
    rereadSuggestions?: Array<{
      id: string; kind: 'amount' | 'missing_row'; statementValue: number; byteValue: number | null;
      row: { date: string | null; description: string; amount: number | null }; decision: 'accept' | 'keep' | null;
    }> | null;
    /** E4 for the card line "N of M transactions matched to a separate reading" (counts only), or null. */
    transactionMatch?: { rows: number; matched: number; current: 'pass' | 'fail' | 'unavailable' | 'missing' } | null;
    /** The printed date the rows were checked against, from the SEALED E4 record only (null when not sealed). */
    dateBasis?: 'transaction' | 'posted' | 'unknown' | null;
  };
  rowsFingerprint: string;
  evaluationId: string;
  version: string;
  /**
   * P4 (plan 9.7 / 9.9): which approval this evaluation allows when its state is 'limited', or null.
   *   'limited'            a statement whose alternative evidence meets the owner's 3 sufficiency rule
   *                        (E3 + E1 independent + E2/E4). Not produced until those checks exist (held).
   *   'customer_attested'  a spreadsheet whose structural checks passed (section 9), confirmed by the customer.
   */
  limitedApproval: 'limited' | 'customer_attested' | null;
  /** What the customer must confirm to approve (a sorted SET, inside the evaluationId). Empty when none. */
  requiredConfirmations: string[];
  /**
   * Whether approve-statement would accept this evaluation (the SAME approvalKindFor decision it uses), and when
   * not, the code the card renders through holdSentence: 'same_source_test_only', 'limited_evidence_insufficient'
   * or the hold's own code. The card shows Approve only when approvable === true.
   */
  approvable: boolean;
  notApprovableReason: string | null;
};

/**
 * Owner section 3 / AR-1c C8 sufficiency for a statement WITHOUT printed totals (joint review 9.9, binding):
 * approvable 'limited' ONLY when ALL hold, otherwise HELD:
 *   E3  complete page coverage;
 *   E1  the opening/closing balance identity holds within $0.05, from balances identified by their LABEL and read
 *       by a channel OTHER than the rows (the universal text reader on the statement's own text while the rows
 *       came from Claude Vision). Claude's own balances never count;
 *   E2  running-balance continuity where the layout prints running balances, otherwise
 *   E4  one-to-one transaction matches from another channel (Step 6).
 * Pages, currency, period and seal are preconditions, not evidence. E2 / E4 are not built yet, so today no
 * statement is sufficient: they stay held. 'transactions_reviewed' is required IN ADDITION, never instead.
 */
export type LimitedEvidence = {
  e3: boolean;
  e1: 'pass' | 'fail' | 'unavailable';
  e2: 'pass' | 'fail' | 'unavailable';
  e4: 'pass' | 'fail' | 'unavailable';
  sufficient: boolean;
};
const E1_TOLERANCE = 0.05;
export function statementLimitedEvidence(input: { sbd: Record<string, unknown>; stagedRows: readonly StagedRow[]; coverageComplete: boolean; textIndependent?: boolean }): LimitedEvidence {
  const src = ((input.sbd.printedTotalsSources || {}) as Record<string, Record<string, unknown> | undefined>).ocr_text;
  const rowsSource = (input.sbd.printedTotalsCheck as { rowsSource?: unknown } | undefined)?.rowsSource;
  let e1: LimitedEvidence['e1'] = 'unavailable';
  const open = Number(src?.openingBalance);
  const close = Number(src?.closingBalance);
  // The text must itself be a non-model channel (Arch HQ): a model transcription is never independent.
  const independent = input.textIndependent === true && Boolean(src) && rowsSource === 'claude_vision' && src?.source !== 'claude_vision';
  if (independent && src?.openingBalance != null && src?.closingBalance != null && Number.isFinite(open) && Number.isFinite(close)) {
    let out = 0;
    let inn = 0;
    for (const r of input.stagedRows) {
      const a = gateRowOf(r).amount;
      if (a < 0) out += Math.abs(a); else if (a > 0) inn += a;
    }
    const owed = src?.accountClass === 'owed';
    const expected = owed ? open + out - inn : open - out + inn;
    e1 = Math.abs(round2(expected) - close) <= E1_TOLERANCE ? 'pass' : 'fail';
  }
  // E2 (running-balance reader) is not built → unavailable, never a pass. E4: the sealed one-to-one match,
  // re-checked against the CURRENT staged rows (an edited row loses its match).
  const e2 = 'unavailable' as LimitedEvidence['e2'];
  const e4raw = input.textIndependent === true
    ? transactionMatchHolds(input.sbd.transactionMatch, input.stagedRows.map((r) => (r?.data_json || {}) as MatchableRow))
    : 'unavailable';
  const e4: LimitedEvidence['e4'] = e4raw === 'missing' ? 'unavailable' : e4raw;
  const sufficient = input.coverageComplete && e1 === 'pass' && (e2 === 'pass' || e4 === 'pass');
  return { e3: input.coverageComplete, e1, e2, e4, sufficient };
}

/**
 * E5 decisions (AI Architecture HQ, required before the Q3 flag): the server's SIGNED record of each accepted /
 * kept suggestion { suggestionId, decision, beforeKey, afterKey }. The gate counts a row as a customer
 * correction from the statement text ONLY when its CURRENT key equals an accepted afterKey (as a multiset);
 * the correctedFrom marker in the staged row is a display label only (the browser may be able to write it).
 */
export type RereadDecision = { suggestionId: string; decision: 'accept' | 'keep'; beforeKey: string | null; afterKey: string | null; at: string };
export type RereadDecisionRecord = { entries: RereadDecision[]; sig: string };
const DECISIONS_CONTEXT = 'xspensesai/reread-decisions/v1';
function decisionsKey(): Buffer | null {
  const secret = process.env.INTERNAL_JOB_SIGNING_SECRET;
  if (!secret || secret.length < 32) return null;
  return createHmac('sha256', secret).update(DECISIONS_CONTEXT).digest();
}
const decisionsPayload = (importId: string, userId: string, entries: RereadDecision[]) => stable({ i: importId, u: userId, e: entries });
export function signRereadDecisions(importId: string, userId: string, entries: RereadDecision[]): RereadDecisionRecord | null {
  const key = decisionsKey();
  if (!key) return null;
  return { entries, sig: hmacHex(key, decisionsPayload(importId, userId, entries)) };
}
/** The entries of a VALID record for this import and customer; [] when missing, forged or edited. */
export function verifiedRereadDecisions(record: unknown, importId: string, userId: string): RereadDecision[] {
  const key = decisionsKey();
  const r = record as Partial<RereadDecisionRecord> | null | undefined;
  if (!key || !r || !Array.isArray(r.entries) || typeof r.sig !== 'string') return [];
  return eqHex(r.sig, hmacHex(key, decisionsPayload(importId, userId, r.entries as RereadDecision[]))) ? (r.entries as RereadDecision[]) : [];
}

/** A sorted set of confirmation codes (unique, strings only). */
export function confirmationSet(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((x): x is string => typeof x === 'string' && /^[a-z_]{1,64}$/.test(x)))].sort();
}
export function sameConfirmations(a: unknown, b: unknown): boolean {
  const x = confirmationSet(a);
  const y = confirmationSet(b);
  return Array.isArray(a) && Array.isArray(b) && x.length === (a as unknown[]).length && y.length === (b as unknown[]).length
    && x.length === y.length && x.every((v, i) => v === y[i]);
}

/**
 * Pure evaluation from the same inputs commit-import uses: the document's extracted_data (page coverage),
 * the import's statement_breakdown_json (currency + reconciliation evidence) and the staged rows.
 * 'limited' is its own state: approval refuses it until P4's evidence (§3) exists.
 */
export function evaluateReadinessFromInputs(input: {
  extractedData: unknown; sbd: unknown; stagedRows: readonly StagedRow[]; importId: string; userId: string; documentId?: string | null;
  stagedFetch?: StagedFetch; stagedTotals?: unknown;
}): ImportReadiness {
  const sbd = (input.sbd && typeof input.sbd === 'object' ? input.sbd : {}) as Record<string, unknown>;
  const cov = (input.extractedData as { pageCoverage?: Record<string, unknown> } | null | undefined)?.pageCoverage;
  const cur = sbd.statementCurrency as StatementCurrency | undefined;
  const fp = rowsFingerprint(input.stagedRows);
  const base = {
    pages: { read: cov ? Number(cov.pagesRead) || null : null, total: cov ? Number(cov.pagesTotal) || null : null },
    stagedRowCount: input.stagedRows.length,
    currency: { code: (cur as { code?: string } | undefined)?.code ?? null, basis: (cur as { basis?: string } | undefined)?.basis ?? null },
    printedTotalsComparison: ((sbd.printedTotalsCheck as { comparison?: string } | undefined)?.comparison) ?? null,
  };
  let state: ReadinessState;
  let verification: ImportReadiness['verification'] = null;
  let reason: string;
  let held: ImportReadiness['evidence']['held'] = null;
  let decidedBy: string | null = null;
  let method: string | null = null;
  let periodCheck: string | null = null;

  // Owner decision 3 (option B): only server-signed evidence, bound to these rows and rules, is used.
  const seal = sealStatus({ importId: input.importId, userId: input.userId, documentId: input.documentId, sbd: input.sbd, extractedData: input.extractedData, stagedRows: input.stagedRows });
  const coverage = seal === 'ok' ? pageCoverageHold(input.extractedData) : null;
  // The signed text channel (Arch HQ): only non-model OCR / embedded text is independent evidence.
  const textIndependent = seal === 'ok' && independentTextChannel(input.documentId, input.userId, input.extractedData) !== null;
  const textChannel = (input.extractedData as { docSeal?: { textChannel?: unknown } } | null | undefined)?.docSeal?.textChannel ?? null;
  let e4Status: 'pass' | 'fail' | 'unavailable' | 'missing' | null = null;
  let unavailableLimited = false;
  let correctionsLimited = false;
  let spreadsheetAttested: string[] | null = null;
  const currency = seal !== 'ok' || coverage ? null : currencyHold(cur);
  const readIncomplete = input.stagedFetch ? !(input.stagedFetch.complete && !input.stagedFetch.truncated) : false;
  if (seal !== 'ok') {
    state = 'held'; reason = 'evidence_unverified'; held = { code: 'evidence_unverified', details: { seal } };
  } else if (readIncomplete) {
    // Prime HQ P5 note 3: never evaluate, approve or commit a truncated set of rows.
    state = 'held'; reason = 'read_incomplete'; held = { code: 'read_incomplete', details: input.stagedFetch ?? null };
  } else if (coverage) {
    state = 'held'; reason = 'pages_not_read'; held = { code: 'pages_not_read', details: coverage };
  } else if (!cov) {
    // Owner: missing page evidence never counts as verified page coverage, even when its absence is signed.
    state = 'held'; reason = 'page_coverage_unavailable'; held = { code: 'page_coverage_unavailable', details: null };
  } else if (currency) {
    state = 'held'; reason = currency.reason; held = { code: currency.reason, details: { message: currency.message } };
  } else if (input.stagedRows.length === 0) {
    state = 'held'; reason = 'no_staged_rows'; held = { code: 'no_staged_rows', details: null };
  } else if (sbd.spreadsheetEvidence && (sbd.spreadsheetEvidence as { kind?: unknown }).kind === 'spreadsheet') {
    // Section 9 / joint review 9.9: a spreadsheet is never verified. Its own structural rules decide; when they all
    // pass it is LIMITED, verification 'customer_attested', approvable only with the server's confirmations.
    const se = sbd.spreadsheetEvidence as { holds?: unknown; requiredConfirmations?: unknown; counts?: unknown };
    const holds = Array.isArray(se.holds) ? (se.holds as unknown[]).filter((x): x is string => typeof x === 'string') : ['spreadsheet_evidence_invalid'];
    verification = 'customer_attested';
    decidedBy = 'spreadsheet_rules';
    if (holds.length) {
      state = 'held'; reason = holds[0]; held = { code: holds[0], details: { holds, counts: se.counts ?? null } };
    } else {
      state = 'limited'; reason = 'customer_confirmation_required'; held = { code: 'customer_confirmation_required', details: { counts: se.counts ?? null } };
      spreadsheetAttested = confirmationSet(se.requiredConfirmations);
    }
  } else {
    const gate = reconciliationGateDecision(input.sbd, input.stagedRows.map(gateRowOf), input.importId);
    verification = gate.verification ?? null;
    reason = gate.reason;
    decidedBy = gate.evidence?.decidedBy ?? null;
    method = gate.evidence?.method ?? null;
    periodCheck = gate.evidence?.periodCheck ?? null;
    if (!gate.gated && gate.reason === 'attested_reconciled') {
      // Balances the CUSTOMER typed in (attestedBalances) are customer input, not verification evidence:
      // never 'ready' / approvable on their own (AI Architecture HQ seal review).
      state = 'limited'; held = { code: 'customer_attested_balances', details: null };
    } else if (!gate.gated) state = 'ready';
    else if (gate.verification === 'limited') { state = 'limited'; held = { code: gate.reason, details: null }; }
    else { state = 'held'; held = { code: gate.reason, details: gate.details ?? null }; }
    // Arch HQ: printed totals read from a MODEL transcription are not an independent reading.
    if (verification === 'independent' && !textIndependent) verification = 'same_source';
    // Owner decision (E4 AND E5): full verification requires E4. A failed match holds; unavailable independent
    // transaction evidence never counts as a pass (held as well).
    if (state === 'ready') {
      e4Status = textIndependent ? transactionMatchHolds(sbd.transactionMatch, input.stagedRows.map((r) => (r?.data_json || {}) as MatchableRow)) : 'unavailable';
      if (e4Status === 'fail') {
        // E5 (plan 10.7-10.8): rows the CUSTOMER corrected / added from the statement text have one reading only
        // (text_only). They are never 'matched'. When they are the only unmatched rows → held
        // rows_corrected_from_text (joint default), or LIMITED only if the owner turns the Q3 variant on.
        const current = input.stagedRows.map((r) => (r?.data_json || {}) as MatchableRow);
        const unmatchedIdx = unmatchedCurrentRows(sbd.transactionMatch, current);
        // Only the SIGNED decisions count (Arch): each unmatched row's CURRENT key must be an accepted afterKey.
        const pool = new Map<string, number>();
        for (const d of verifiedRereadDecisions(sbd.rereadDecisions, input.importId, input.userId)) {
          if (d.decision === 'accept' && d.afterKey) pool.set(d.afterKey, (pool.get(d.afterKey) || 0) + 1);
        }
        const onlyCorrections = unmatchedIdx.length > 0 && unmatchedIdx.every((i) => {
          const k = rowMatchKey(current[i]);
          const n = pool.get(k) || 0;
          if (n === 0) return false;
          pool.set(k, n - 1);
          return true;
        });
        if (onlyCorrections && readFlag('IMPORT_TEXT_CORRECTIONS_LIMITED') && verification === 'independent' && textIndependent && Boolean(cov) && !coverage) {
          state = 'limited'; reason = 'transactions_resolved_by_customer'; held = { code: 'transactions_resolved_by_customer', details: { corrected: unmatchedIdx.length } };
          correctionsLimited = true;
        } else if (onlyCorrections) {
          state = 'held'; held = { code: 'rows_corrected_from_text', details: { corrected: unmatchedIdx.length } };
        } else {
          state = 'held'; held = { code: 'rows_not_found_in_statement_text', details: null };
        }
      }
      else if (e4Status === 'missing') { state = 'held'; held = { code: 'transaction_check_not_recorded', details: null }; }
      else if (e4Status === 'unavailable') {
        // Owner decision "INDEPENDENT EVIDENCE": LIMITED (never ready / verified) ONLY with independently
        // reconciled printed totals (the signed non-model text channel), complete coverage, no known transaction
        // discrepancy (no E4 fail, no period hold) and every other safeguard passed — all of which a 'ready'
        // gate decision already means — plus two separate customer confirmations (below). Otherwise held.
        if (verification === 'independent' && textIndependent && Boolean(cov) && !coverage) {
          state = 'limited'; reason = 'transaction_check_unavailable'; held = { code: 'transaction_check_unavailable', details: null };
          unavailableLimited = true;
        } else { state = 'held'; held = { code: 'transaction_check_unavailable', details: null }; }
      }
    }
  }
  const evidence: ImportReadiness['evidence'] = { ...base, decidedBy, method, periodCheck, held, stagedTotals: input.stagedTotals ?? null };
  // The evaluation id covers the rules version, the rows and everything the decision read, AND the exact OCR
  // run (its document-seal signature): a re-read voids an earlier approval even when it reads the same rows.
  const docRunSig = (input.extractedData as { docSeal?: { sig?: unknown } } | null | undefined)?.docSeal?.sig;
  // P4 (joint review 9.9): 'limited' means approvable WITH the customer's acknowledgement, nothing else.
  // A statement without printed totals is 'limited' only with the section 3 / C8 evidence; otherwise held.
  // Customer-typed balances are never evidence: held. Spreadsheets (customer_attested) are added in section 9.
  // Owner (2026-11-28): same-source reconciliation is approvable ONLY in controlled testing (server flag, default
  // OFF). Off → held 'same_source_test_only': never ready, so approve-statement and commit-import both refuse.
  if (state === 'ready' && verification === 'same_source' && !readFlag('IMPORT_SAME_SOURCE_APPROVAL_TEST')) {
    state = 'held'; held = { code: 'same_source_test_only', details: null }; evidence.held = held;
  }
  let limitedApproval: ImportReadiness['limitedApproval'] = null;
  const requiredConfirmations: string[] = [];
  let limitedEvidence: LimitedEvidence | null = null;
  if (state === 'limited') {
    if (spreadsheetAttested) {
      limitedApproval = 'customer_attested';
      // transactions_reviewed is always required; never fewer than the rules asked for.
      requiredConfirmations.push(...new Set(['transactions_reviewed', ...spreadsheetAttested]));
    } else if (correctionsLimited) {
      limitedApproval = 'limited';
      requiredConfirmations.push('transactions_reviewed', 'corrections_confirmed');
      if ((cur as { basis?: string } | undefined)?.basis === 'assumed_default') requiredConfirmations.push('currency_confirmed');
    } else if (unavailableLimited) {
      limitedApproval = 'limited';
      requiredConfirmations.push('transactions_reviewed', 'limited_verification_confirmed');
      if ((cur as { basis?: string } | undefined)?.basis === 'assumed_default') requiredConfirmations.push('currency_confirmed');
    } else if (reason === 'no_statement_totals') {
      limitedEvidence = statementLimitedEvidence({ sbd, stagedRows: input.stagedRows, coverageComplete: Boolean(cov) && !coverage, textIndependent });
      if (limitedEvidence.sufficient) {
        limitedApproval = 'limited';
        requiredConfirmations.push('transactions_reviewed');
        if ((cur as { basis?: string } | undefined)?.basis === 'assumed_default') requiredConfirmations.push('currency_confirmed'); // Arch C3
      }
    }
    if (!limitedApproval) state = 'held';
  }
  evidence.limitedEvidence = limitedEvidence;
  {
    const sugs = ((sbd.transactionMatch as { suggestions?: unknown } | undefined)?.suggestions);
    if (seal === 'ok' && Array.isArray(sugs) && sugs.length) {
      const decided = new Map(verifiedRereadDecisions(sbd.rereadDecisions, input.importId, input.userId).map((d) => [d.suggestionId, d.decision]));
      const byKey = new Map(input.stagedRows.map((r) => [rowMatchKey((r?.data_json || {}) as MatchableRow), (r?.data_json || {}) as Record<string, unknown>]));
      evidence.rereadSuggestions = (sugs as Array<Record<string, unknown>>).map((x) => {
        const current = typeof x.rowKey === 'string' ? byKey.get(x.rowKey) : undefined;
        const missing = x.kind === 'missing_row';
        return {
          id: String(x.id), kind: missing ? 'missing_row' as const : 'amount' as const,
          statementValue: Number(x.amount), byteValue: missing ? null : (current ? Number(current.amount) : null),
          row: missing
            ? { date: typeof x.date === 'string' ? x.date : null, description: cardText(x.description), amount: Number(x.amount) }
            : { date: current && typeof current.date === 'string' ? current.date : (typeof x.date === 'string' ? x.date : null), description: cardText(current?.description ?? current?.merchant ?? x.description), amount: current ? Number(current.amount) : null },
          decision: (decided.get(String(x.id)) as 'accept' | 'keep' | undefined) ?? null,
        };
      });
    } else evidence.rereadSuggestions = null;
  }
  if (seal === 'ok' && sbd.spreadsheetEvidence && (sbd.spreadsheetEvidence as { kind?: unknown }).kind === 'spreadsheet') {
    const se = sbd.spreadsheetEvidence as {
      mapping?: { method?: string; headers?: Record<string, string> } | null; direction?: { method?: string; convention?: string };
      excluded?: Array<{ sheet?: string; row?: number; reason?: string; hasDateAmount?: boolean; date?: string | null; amount?: number | null; description?: string }>; counts?: unknown;
    };
    evidence.spreadsheet = {
      mapping: se.mapping ? { method: String(se.mapping.method ?? ''), columns: Object.entries(se.mapping.headers || {}).map(([role, header]) => ({ role, header: String(header) })) } : null,
      direction: { method: String(se.direction?.method ?? 'none'), ...(se.direction?.convention ? { convention: String(se.direction.convention) } : {}) },
      excludedTotals: (se.excluded || []).filter((e) => e.reason === 'summary_row' && e.hasDateAmount).map((e) => ({
        sheet: String(e.sheet ?? ''), row: Number(e.row) || 0, date: e.date ?? null, amount: typeof e.amount === 'number' ? e.amount : null, description: String(e.description ?? ''),
      })),
      counts: se.counts ?? null,
      examples: input.stagedRows.slice(0, 3).map((r) => {
        const dj = (r?.data_json || {}) as { date?: unknown; description?: unknown; merchant?: unknown; amount?: unknown };
        const amt = Number(dj.amount) || 0;
        return { date: typeof dj.date === 'string' ? dj.date : null, description: cardText(dj.description ?? dj.merchant), amount: Math.abs(amt), direction: amt < 0 ? 'out' as const : 'in' as const };
      }),
    };
  } else evidence.spreadsheet = null;
  {
    const tm = sbd.transactionMatch as { rows?: unknown; matched?: unknown } | undefined;
    evidence.transactionMatch = tm && seal === 'ok'
      ? { rows: Number(tm.rows) || 0, matched: Number(tm.matched) || 0, current: textIndependent ? transactionMatchHolds(tm, input.stagedRows.map((r) => (r?.data_json || {}) as MatchableRow)) : 'unavailable' as const }
      : null;
    // Owner "FINAL DATE CORRECTION": which printed date the rows carry, ONLY from the sealed E4 record (never from the
    // staged rows' display copy). 'posted' → the card and Byte say "Posting date"; 'unknown' → no claim.
    const basis = (sbd.transactionMatch as { dateBasis?: unknown } | undefined)?.dateBasis;
    evidence.dateBasis = seal === 'ok' && (basis === 'transaction' || basis === 'posted' || basis === 'unknown') ? basis : null;
  }
  const evaluationId = sha256(stable({
    v: READINESS_VERSION, fp, state, verification, reason, seal, tot: input.stagedTotals ?? null,
    la: limitedApproval, rc: confirmationSet(requiredConfirmations), le: limitedEvidence, e4: e4Status, tc: textChannel,
    // Arch HQ: a decision recorded after an approval voids it (only a VALID signed record counts).
    rd: verifiedRereadDecisions(sbd.rereadDecisions, input.importId, input.userId).length
      ? (sbd.rereadDecisions as { sig?: unknown }).sig ?? null : null,
    run: typeof docRunSig === 'string' ? docRunSig : null,
    cov: cov ?? null, cur: cur ?? null,
    t: sbd.statementTotals ?? null, s: sbd.printedTotalsSources ?? null, c: sbd.printedTotalsCheck ?? null,
    b: sbd.reconciliationBasis ?? null, p: sbd.printedPeriodFromText ?? null, a: sbd.attestedBalances ?? null,
  }));
  const result: ImportReadiness = {
    state, verification, reason, evidence, rowsFingerprint: fp, evaluationId, version: READINESS_VERSION,
    limitedApproval, requiredConfirmations: confirmationSet(requiredConfirmations), approvable: false, notApprovableReason: null,
  };
  result.approvable = approvalKindFor(result) !== null;
  result.notApprovableReason = result.approvable ? null
    : held?.code === 'same_source_test_only' ? 'same_source_test_only'
      : reason === 'no_statement_totals' ? 'limited_evidence_insufficient'
        : held?.code ?? reason ?? 'not_approvable';
  return result;
}

// ── Signed customer approval (design §8.3 / §8.10-2) ──────────────────────────────────────────────────

/** One name per meaning (Arch C2 / Prime P2): statement 'limited' is evidence-based; 'customer_attested' is a spreadsheet. */
export type ApprovalKind = 'verified_independent' | 'verified_same_source' | 'limited' | 'customer_attested';
export type CustomerApproval = {
  importId: string;
  userId: string;
  evaluationId: string;
  rowsFingerprint: string;
  kind: ApprovalKind;
  /** What the customer confirmed (a sorted set; inside the signature). Empty for a 'ready' statement. */
  confirms: string[];
  approvedAt: string;
  via: 'user_jwt';
  sig: string;
};

const APPROVAL_CONTEXT = 'xspensesai/import-approval/v1';
/**
 * Domain-separated key derived from the EXISTING internal signing secret (no new credential; Prime HQ
 * agreed). Never the raw secret, never the database key. A missing or short secret → null: nothing can be
 * signed, and commit refuses (fails closed). Rotating the secret invalidates pending approvals.
 */
function approvalKey(): Buffer | null {
  const secret = process.env.INTERNAL_JOB_SIGNING_SECRET;
  if (!secret || secret.length < 32) return null;
  return createHmac('sha256', secret).update(APPROVAL_CONTEXT).digest();
}

const approvalPayload = (a: Omit<CustomerApproval, 'sig'>) =>
  stable({ i: a.importId, u: a.userId, e: a.evaluationId, f: a.rowsFingerprint, k: a.kind, c: confirmationSet(a.confirms), t: a.approvedAt, v: a.via });

export function signApproval(a: Omit<CustomerApproval, 'sig'>): CustomerApproval | null {
  const key = approvalKey();
  if (!key) return null;
  return { ...a, sig: createHmac('sha256', key).update(approvalPayload(a)).digest('hex') };
}

export function approvalSignatureValid(a: unknown): a is CustomerApproval {
  const key = approvalKey();
  if (!key || !a || typeof a !== 'object') return false;
  const r = a as CustomerApproval;
  if (typeof r.sig !== 'string' || !/^[0-9a-f]{64}$/.test(r.sig) || r.via !== 'user_jwt') return false;
  const expected = createHmac('sha256', key).update(approvalPayload(r)).digest();
  const given = Buffer.from(r.sig, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function approvalKindFor(r: ImportReadiness): ApprovalKind | null {
  // Explicit (Arch nit): only the two known verifications; anything else is not approvable.
  if (r.state === 'ready') return r.verification === 'independent' ? 'verified_independent' : r.verification === 'same_source' ? 'verified_same_source' : null;
  // 'limited' only with the server's own decision of which limited approval applies; 'held' never.
  if (r.state === 'limited' && (r.limitedApproval === 'limited' || r.limitedApproval === 'customer_attested')) return r.limitedApproval;
  return null;
}

/**
 * Commit-time check (design §8.4 / §8.10-1): a valid signature for THIS user and import, made on the
 * CURRENT evaluation of the SAME rows, and the current state still approvable with the same kind.
 */
export function approvalCheck(approval: unknown, current: ImportReadiness, ctx: { importId: string; userId: string }):
  { ok: true } | { ok: false; code: 'approval_required' | 'approval_stale' | 'not_approvable' } {
  if (!approval) return { ok: false, code: 'approval_required' };
  if (!approvalSignatureValid(approval)) return { ok: false, code: 'approval_required' };
  const a = approval as CustomerApproval;
  if (a.importId !== ctx.importId || a.userId !== ctx.userId) return { ok: false, code: 'approval_required' };
  const kind = approvalKindFor(current);
  if (!kind) return { ok: false, code: 'not_approvable' };
  if (a.evaluationId !== current.evaluationId || a.rowsFingerprint !== current.rowsFingerprint || a.kind !== kind) {
    return { ok: false, code: 'approval_stale' };
  }
  // P4 (Arch C2): the confirmations signed into the approval must be EXACTLY the current required set.
  if (!sameConfirmations(Array.isArray(a.confirms) ? a.confirms : [], current.requiredConfirmations)) return { ok: false, code: 'approval_stale' };
  return { ok: true };
}

// ── Loading the inputs server-side (never rows posted by the browser) ─────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase service-role query builder
type Sb = { from: (table: string) => any };

export type StagedFetch = { complete: boolean; truncated: boolean; rowsFetched: number };
export type ReadinessInputs = {
  importRow: {
    id: string; user_id: string; status: string | null; document_id: string | null; statement_breakdown_json: unknown;
    filename?: string | null; issuer?: string | null; created_at?: string | null;
  };
  extractedData: unknown;
  /** The document's upload time (for the 72 h re-read window); optional for older callers. */
  documentCreatedAt?: string | null;
  /** The document's metadata (re-read attempts) and whether it is a chat document (plan 10.9 offer). */
  documentMetadata?: Record<string, unknown> | null;
  isChatDocument?: boolean;
  stagedRows: StagedRow[];
  /** Read completeness of the staged rows (paged; Prime HQ P5 note 3). */
  stagedFetch: StagedFetch;
  /** Deposits / Withdrawals preview (Prime HQ's stagedStatementTotals; same engine and labels as after commit). */
  stagedTotals: unknown;
};

/** Every staged row of an import, paged (no silent 1,000-row cap), in a total order. */
export async function readStagedRows(sb: Sb, importId: string, userId: string): Promise<{ ok: true; rows: StagedRow[]; fetch: StagedFetch } | { ok: false }> {
  const { pagedSelectAll } = await import('../../../src/shared/paged-select');
  const r = await pagedSelectAll<StagedRow & { parsed_at?: string }>(() =>
    sb.from('transactions_staging').select('id, user_id, import_id, data_json, hash, parsed_at')
      .eq('import_id', importId).eq('user_id', userId)
      .order('parsed_at', { ascending: true }).order('id', { ascending: true }));
  if (r.error) return { ok: false };
  return { ok: true, rows: r.rows, fetch: { complete: r.complete, truncated: r.truncated, rowsFetched: r.rowsFetched } };
}

/**
 * commit-import's income / expense rule for a staged row, MOVED UNCHANGED from its transform, so the
 * approval card's Deposits / Withdrawals preview classifies rows exactly as the commit will.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- staged data_json is loose JSON
export function commitIsIncome(tx: any): boolean {
  const merchant = String(tx.merchant || tx.vendor || tx.vendor_normalized || '').toUpperCase().trim();
  const description = String(tx.description || tx.memo || '').toUpperCase().trim();
  const INCOME_EXACT = /^(PAYMENT|CREDIT|REFUND|DEPOSIT|CASHBACK|REWARD|REBATE|REIMBURSEMENT)$/;
  const INCOME_CONTAINS = /\b(PAYMENT RECEIVED|PAYMENT THANK YOU|CREDIT ADJUSTMENT|REFUND|DEPOSIT|E-TRANSFER IN|PAYROLL)\b/;
  const isCreditCardStatement = tx.statementType === 'credit_card';
  return !isCreditCardStatement && (
          INCOME_EXACT.test(merchant) ||
          INCOME_CONTAINS.test(merchant) ||
          INCOME_CONTAINS.test(description)
        ) ||
          tx.type === 'income' ||
          tx.direction === 'in' ||
          tx.is_credit === true ||
          // Bank statements: normalize-transactions sets type='Credit' for any
          // row with rawAmount >= 0 (its line 1137). That IS the income signal
          // for bank rows. The !isCreditCardStatement guard above already
          // scopes this - credit-card statements label purchases as 'Credit',
          // which we correctly ignore in that branch.
          (tx.type === 'Credit' && !isCreditCardStatement);
}

/** Prime HQ's staged Deposits / Withdrawals for the card (loaded lazily: it pulls in the financial engine). */
export async function stagedTotalsFor(rows: readonly StagedRow[], fetch: StagedFetch): Promise<unknown> {
  const { stagedStatementTotals } = await import('./financial-summary-v2.js');
  const aggRows = rows.map((r) => {
    const tx = (r?.data_json || {}) as Record<string, unknown>;
    const g = gateRowOf(r);
    return {
      id: String(r.id), date: g.date, amount: tx.amount,
      type: commitIsIncome(tx) ? 'income' : 'expense', // exactly as commit-import will store it
      category: typeof tx.category === 'string' ? tx.category : null,
      category_source: typeof tx.category_source === 'string' ? tx.category_source : null,
    };
  });
  return stagedStatementTotals(aggRows, fetch);
}

/** Reads the import, its document's extracted_data and its staged rows for this user. Fails closed. */
export async function loadReadinessInputs(sb: Sb, importId: string, userId: string): Promise<{ ok: true; inputs: ReadinessInputs } | { ok: false; error: 'not_found' | 'read_failed' }> {
  const { data: imp, error: impErr } = await sb.from('imports')
    .select('id, user_id, status, document_id, statement_breakdown_json, filename, issuer, created_at')
    .eq('id', importId).eq('user_id', userId).maybeSingle();
  if (impErr) return { ok: false, error: 'read_failed' };
  if (!imp) return { ok: false, error: 'not_found' };
  let extractedData: unknown = null;
  let documentCreatedAt: string | null = null;
  let documentMetadata: Record<string, unknown> | null = null;
  let isChatDocument = false;
  if (imp.document_id) {
    const { data: doc, error: docErr } = await sb.from('user_documents')
      .select('*').eq('id', String(imp.document_id)).eq('user_id', userId).maybeSingle(); // purpose / metadata only when present (AR-SCHEMA)
    if (docErr) return { ok: false, error: 'read_failed' };
    extractedData = await loadDocumentEvidence(sb, String(imp.document_id), userId, doc?.extracted_data ?? null);
    documentCreatedAt = typeof doc?.created_at === 'string' ? doc.created_at : null;
    documentMetadata = doc?.metadata && typeof doc.metadata === 'object' ? (doc.metadata as Record<string, unknown>) : null;
    isChatDocument = (doc as { purpose?: unknown } | null)?.purpose === 'chat_document';
  }
  const staged = await readStagedRows(sb, importId, userId);
  if (!staged.ok) return { ok: false, error: 'read_failed' };
  const stagedTotals = await stagedTotalsFor(staged.rows, staged.fetch);
  return { ok: true, inputs: { importRow: imp, extractedData, documentCreatedAt, documentMetadata, isChatDocument, stagedRows: staged.rows, stagedFetch: staged.fetch, stagedTotals } };
}

// ── Server-signed verification evidence (owner decision 3, option B; design §8.11-2) ───────────────────
//
// The gate's evidence lives in imports.statement_breakdown_json (and page coverage in
// user_documents.extracted_data), which the browser may be able to UPDATE. So the SERVER WRITER (normalize,
// when it has finished writing the evidence and the staged rows) signs it:
//   evidenceSig: over { import, customer, evidence hash, rules version }  (the evidence is server-written)
//   sig:         over the same + the exact staged-row fingerprint + writer  (evidence ↔ these rows)
// Missing, invalid, modified or stale evidence → 'evidence_unverified' → held (never approvable, never
// committed). When the evidence itself is untouched (evidenceSig valid) but the rows changed (e.g. a
// customer's edit through tx-update-amount), a SERVER re-read may re-bind it to the new rows. The gate
// then re-checks those rows against the signed evidence as usual. Forged evidence can never be re-bound.
// The database least-privilege hardening remains a separate requirement (owner).

export const EVIDENCE_SBD_KEYS = [
  'statementTotals', 'printedTotalsSources', 'printedTotalsCheck', 'reconciliationBasis', 'printedPeriodFromText',
  'statementCurrency', 'totalsProvenance', 'calculatedTotals', 'attestedBalances', 'flatTextTotals', 'transactionMatch',
  'spreadsheetEvidence',
] as const;
const EVIDENCE_CONTEXT = 'xspensesai/import-evidence/v1';

/**
 * ONE document seal written by the OCR worker (the writer of the text and of the page coverage), Prime HQ P5:
 * normalize derives the printed totals, period and currency from the stored text (user_documents.ocr_text),
 * and the commit gate reads extracted_data.pageCoverage; the browser may be able to UPDATE both, and the
 * customer controls when normalize runs. The seal covers { document, customer, text hash, pageCoverage }
 * TOGETHER, with "no coverage recorded" signed as null: deleting or swapping the coverage, or editing the
 * text, breaks it. The text hash is stored with the seal, because normalize later clears ocr_text.
 * Stored as extracted_data.docSeal = { textHash, sig }.
 */
const DOCUMENT_SEAL_CONTEXT = 'xspensesai/document-seal/v1';
function documentSealKey(): Buffer | null {
  const secret = process.env.INTERNAL_JOB_SIGNING_SECRET;
  if (!secret || secret.length < 32) return null;
  return createHmac('sha256', secret).update(DOCUMENT_SEAL_CONTEXT).digest();
}
/**
 * runId: the OCR run that wrote this seal (OCR job id + a random value), so every run's seal is distinct.
 * The import's evidence seal PINS the document seal it was made over (evidenceHash covers docSeal.sig), so an
 * older genuine document seal put back later (REPLAY) no longer matches → evidence_modified (Prime HQ option a).
 * Residual, until least-privilege (or an unwritable run id): a fully consistent OLDER triple (document seal +
 * import evidence + import seal) reinstates an earlier genuine server state; the gate still re-checks the
 * current rows against it and the customer's approval binds the current evaluation.
 */
export type DocumentSeal = { textHash: string; runId: string | null; textChannel?: string | null; readingVersion?: string | null; sig: string };
// Owner GO "BYTE SPATIAL OCR VERIFICATION": the spatial reconstruction version is signed with the channel. It is in
// the payload ONLY when present, so every seal made before it verifies exactly as before.
const docSealPayload = (documentId: string, userId: string, textHash: string, pageCoverage: unknown, runId: string | null, textChannel: string | null, readingVersion: string | null = null) =>
  stable({ d: documentId, u: userId, h: textHash, c: pageCoverage ?? null, r: runId ?? null, t: textChannel ?? null, ...(readingVersion ? { v: readingVersion } : {}) });

/**
 * Arch HQ (E4 review, REQUIRED): the channel that PRODUCED the stored text. Only non-model OCR / embedded text is
 * independent of the AI row extractor (E1, E4, 'independent' totals). Any model transcription (the Claude PDF
 * fallback, OpenAI vision text, or text mixed from them) is never independent. Unknown → not independent.
 */
// ocrspace_ocr stays EXCLUDED (Arch HQ) until the owner confirms OCR.space is a current, disclosed processor.
// 'tesseract' REMOVED (owner GO "BYTE SPATIAL OCR VERIFICATION"): only the browser runs Tesseract today, and
// browser output is customer-supplied; it returns only with a server path and a pinned model.
// 'google_vision_rows' (spatially reconstructed rows, signed with its reconstruction version) is admitted ONLY by
// this activation commit, after the owner's acceptance of the measured run. Removing it again is the kill switch
// (its documents then read as same-source → held).
export const INDEPENDENT_TEXT_CHANNELS: ReadonlySet<string> = new Set(['google_vision_ocr', 'embedded_pdf_text', 'google_vision_rows']);
export const SPATIAL_ROWS_TEXT_CHANNEL = 'google_vision_rows';
/**
 * Arch HQ (activation review): the owner approves the MEASURED reconstruction only. A channel listed here is
 * independent only when the seal carries one of these signed reading versions; any other or missing version
 * (e.g. a future 'spatial-rows/v2' before its own measured run and decision) → not independent → same-source → held.
 */
export const ADMITTED_READING_VERSIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [SPATIAL_ROWS_TEXT_CHANNEL, new Set(['spatial-rows/v1'])],
]);
export function textChannelFor(provider: unknown, engineUsed?: unknown): string | null {
  const engines = Array.isArray(engineUsed) ? engineUsed.map(String) : [];
  if (engines.some((e) => /openai|claude|anthropic|gpt/i.test(e))) return 'openai_vision_text';
  switch (String(provider ?? '')) {
    case 'vision': return 'google_vision_ocr';
    case 'embedded_pdf_parse': return 'embedded_pdf_text';
    case 'ocrspace': return 'ocrspace_ocr';
    case 'openai_vision': return 'openai_vision_text';
    default: return null;
  }
}

/**
 * Design §4 (scan routing, owner GO 2026-12-01): plain Google text read from RENDERED PAGE IMAGES of a PDF (a scan:
 * the spatial reader's block-text fallback, the scanned / emergency page passes, the strict-structure plain text).
 * A NEW LABEL ONLY — not a provider — and deliberately ABSENT from INDEPENDENT_TEXT_CHANNELS: plain block text from a
 * scan can merge rows and was never measured as an independent scan channel, so such statements are held. Google
 * text from page images of a PDF is independent ONLY as 'google_vision_rows' with an admitted reading version.
 */
export const SCAN_TEXT_CHANNEL = 'google_vision_scan_text';

/** The channel for text read from rendered page images of a PDF: plain Google text → the scan label (never independent). */
export function pageImageTextChannelFor(provider: unknown, engineUsed?: unknown): string | null {
  const ch = textChannelFor(provider, engineUsed);
  return ch === 'google_vision_ocr' ? SCAN_TEXT_CHANNEL : ch;
}

/** Signed by the OCR worker when it stores the text and page coverage; null without the secret. */
export function signDocumentEvidence(
  documentId: string, userId: string, text: string, pageCoverage: unknown, runId: string | null = null, textChannel: string | null = null,
  readingVersion: string | null = null,
): DocumentSeal | null {
  const key = documentSealKey();
  if (!key) return null;
  const textHash = sha256(String(text ?? ''));
  return {
    textHash, runId: runId ?? null, textChannel: textChannel ?? null, ...(readingVersion ? { readingVersion } : {}),
    sig: hmacHex(key, docSealPayload(documentId, userId, textHash, pageCoverage, runId ?? null, textChannel ?? null, readingVersion)),
  };
}

// ── Authoritative reading run (plan 8.14; migration 20261128_document_evidence_runs) ───────────────────────
// The OCR worker records the run it sealed in public.document_evidence_runs (server-only: RLS on, no policies,
// all client privileges revoked). A document seal is valid only when its run id and signature hash equal that
// record, so a complete OLDER evidence set put back into the browser-writable columns no longer verifies.
// The record travels with the loaded extracted_data under a Symbol key: JSON (anything the browser writes)
// cannot carry it, so only a server read can attach it. No record (older documents, or the table missing) →
// the seal is not valid → 'evidence_unverified' → Re-read / Upload again. Never auto-trusted.
export type EvidenceRun = { document_id: string; user_id: string; run_id: string; doc_seal_sig_hash: string };
const AUTHORITATIVE_RUN = Symbol('xspensesai.authoritativeRun');
export const EVIDENCE_RUNS_TABLE = 'document_evidence_runs';

/** extracted_data with the server-read run record attached (a copy; the stored JSON is unchanged). */
export function withAuthoritativeRun<T>(extractedData: T, run: EvidenceRun | null): T {
  const base = (extractedData && typeof extractedData === 'object' ? { ...(extractedData as object) } : {}) as Record<string | symbol, unknown>;
  base[AUTHORITATIVE_RUN] = run;
  return base as T;
}

/** Server read of the document's authoritative run; null when absent or unreadable (fail closed). */
export async function loadAuthoritativeRun(sb: Sb, documentId: string | null | undefined, userId: string): Promise<EvidenceRun | null> {
  if (!documentId) return null;
  try {
    const { data, error } = await sb.from(EVIDENCE_RUNS_TABLE)
      .select('document_id, user_id, run_id, doc_seal_sig_hash').eq('document_id', String(documentId)).eq('user_id', userId).maybeSingle();
    if (error || !data) return null;
    return data as EvidenceRun;
  } catch {
    return null;
  }
}

/** extracted_data as loaded by a server function, with its authoritative run attached. */
export async function loadDocumentEvidence<T>(sb: Sb, documentId: string | null | undefined, userId: string, extractedData: T): Promise<T> {
  return withAuthoritativeRun(extractedData, await loadAuthoritativeRun(sb, documentId, userId));
}

/**
 * Compare-and-set of the authoritative run (Prime HQ + AI Architecture HQ, 2026-11-28): an authorized reading is
 * only ever replaced by a run that STARTED after it was recorded. Concurrent readings can never put an older
 * reading back over a newer one (a delayed retry, a recovery job or a second first read).
 *   1. readRunBaseline at the START of the run, BEFORE the paid read: the current run id, or none.
 *   2. recordAuthoritativeRun at record time: none → plain INSERT (a primary-key conflict = superseded; never an
 *      upsert); otherwise UPDATE … WHERE document_id AND user_id AND run_id = the baseline (0 rows = superseded).
 *   3. A superseded run writes NOTHING to the document (no seal, coverage or text) and dispatches no normalize.
 *   4. authoritativeRunIs right before the document write: the record must still be this run; otherwise the run
 *      stops as superseded. (A replacement in the instant after that check leaves record ≠ document → held.)
 */
export type RunBaseline = { ok: true; prevRunId: string | null } | { ok: false };
export async function readRunBaseline(sb: Sb, documentId: string, userId: string): Promise<RunBaseline> {
  try {
    const { data, error } = await sb.from(EVIDENCE_RUNS_TABLE).select('run_id').eq('document_id', documentId).eq('user_id', userId).maybeSingle();
    if (error) return { ok: false };
    return { ok: true, prevRunId: typeof data?.run_id === 'string' ? data.run_id : null };
  } catch {
    return { ok: false };
  }
}

export async function recordAuthoritativeRun(
  sb: Sb, documentId: string, userId: string, seal: DocumentSeal | null, baseline: RunBaseline,
): Promise<'recorded' | 'superseded' | 'no_seal' | 'baseline_unavailable' | 'write_failed'> {
  if (!seal || !seal.runId) return 'no_seal';
  if (!baseline.ok) return 'baseline_unavailable';
  const row = { document_id: documentId, user_id: userId, run_id: seal.runId, doc_seal_sig_hash: sha256(seal.sig), recorded_at: new Date().toISOString() };
  try {
    if (baseline.prevRunId === null) {
      const { error } = await sb.from(EVIDENCE_RUNS_TABLE).insert(row);
      if (!error) return 'recorded';
      return String((error as { code?: unknown }).code) === '23505' ? 'superseded' : 'write_failed';
    }
    const { data, error } = await sb.from(EVIDENCE_RUNS_TABLE)
      .update({ run_id: row.run_id, doc_seal_sig_hash: row.doc_seal_sig_hash, recorded_at: row.recorded_at })
      .eq('document_id', documentId).eq('user_id', userId).eq('run_id', baseline.prevRunId).select('document_id');
    if (error) return 'write_failed';
    return Array.isArray(data) && data.length === 1 ? 'recorded' : 'superseded';
  } catch {
    return 'write_failed';
  }
}

/** The record is still this run (checked right before the document write). */
export async function authoritativeRunIs(sb: Sb, documentId: string, userId: string, runId: string | null | undefined): Promise<boolean> {
  if (!runId) return false;
  const b = await readRunBaseline(sb, documentId, userId);
  return b.ok && b.prevRunId === runId;
}

function runMatches(documentId: string, userId: string, seal: Partial<DocumentSeal>, run: unknown): boolean {
  const r = run as EvidenceRun | null | undefined;
  if (!r || typeof seal.runId !== 'string' || !seal.runId || typeof seal.sig !== 'string') return false;
  return String(r.document_id) === documentId && String(r.user_id) === userId && r.run_id === seal.runId
    && eqHex(String(r.doc_seal_sig_hash || ''), sha256(seal.sig));
}

/**
 * The OCR worker's seal is valid for the CURRENT page coverage (absent counts as null) AND it is the
 * authoritative run recorded server-side for this document and customer.
 */
export function documentSealValid(documentId: string | null | undefined, userId: string, extractedData: unknown): boolean {
  const key = documentSealKey();
  const ed = (extractedData || {}) as { pageCoverage?: unknown; docSeal?: Partial<DocumentSeal> } & Record<symbol, unknown>;
  const seal = ed.docSeal;
  if (!key || !documentId || !seal || typeof seal.textHash !== 'string' || !/^[0-9a-f]{64}$/.test(seal.textHash)) return false;
  if (!eqHex(seal.sig, hmacHex(key, docSealPayload(String(documentId), userId, seal.textHash, ed.pageCoverage,
    typeof seal.runId === 'string' ? seal.runId : null, typeof seal.textChannel === 'string' ? seal.textChannel : null,
    typeof seal.readingVersion === 'string' ? seal.readingVersion : null)))) return false;
  return runMatches(String(documentId), userId, seal, ed[AUTHORITATIVE_RUN]);
}

/**
 * Owner (2026-11-28): "Missing page evidence must never count as successful page verification." The OCR
 * worker records REAL coverage on every path, not only the scanned-image path:
 *   - Claude Vision rows: every page was sent to the reader, up to its 100-page limit (beyond it the
 *     coverage is incomplete, never complete);
 *   - embedded PDF text: pages whose text layer has text, out of all pages (a scanned page inside a
 *     digital PDF counts as NOT read → 'pages_failed');
 *   - a single image read by OCR: 1 of 1 when text came back.
 * Anything else stays null and the statement is never 'ready' (page_coverage_unavailable).
 */
export function pathPageCoverage(input: {
  isPdf: boolean;
  pageCount: number | null;
  visionUsed: boolean;
  visionMaxPages: number;
  provider: string | null;
  pagesWithText: number | null;
  textLength: number;
}): Record<string, unknown> | null {
  const base = { truncated: false, earlyStopped: false, earlyStopReason: null };
  if (input.isPdf) {
    const total = input.pageCount;
    if (!total || total < 1) return null;
    if (input.visionUsed) {
      const read = Math.min(total, input.visionMaxPages);
      return { ...base, pagesTotal: total, pagesRead: read, truncated: read < total, incomplete: read < total, reason: read < total ? 'page_cap' : 'all_pages_read', reader: 'claude_vision' };
    }
    if (input.provider === 'embedded_pdf_parse' && input.pagesWithText !== null) {
      const read = Math.min(total, Math.max(0, input.pagesWithText));
      return { ...base, pagesTotal: total, pagesRead: read, incomplete: read < total, reason: read < total ? 'pages_failed' : 'all_pages_read', reader: 'embedded_text' };
    }
    return null;
  }
  if (input.textLength > 0) return { ...base, pagesTotal: 1, pagesRead: 1, incomplete: false, reason: 'all_pages_read', reader: 'image_ocr' };
  return null;
}

/** The SIGNED text channel when the document seal is valid and that channel is independent; otherwise null. */
export function independentTextChannel(documentId: string | null | undefined, userId: string, extractedData: unknown): string | null {
  if (!documentSealValid(documentId, userId, extractedData)) return null;
  const seal = (extractedData as { docSeal?: { textChannel?: unknown; readingVersion?: unknown } } | null | undefined)?.docSeal;
  const ch = seal?.textChannel;
  if (typeof ch !== 'string' || !INDEPENDENT_TEXT_CHANNELS.has(ch)) return null;
  const pinned = ADMITTED_READING_VERSIONS.get(ch);
  if (pinned && !(typeof seal?.readingVersion === 'string' && pinned.has(seal.readingVersion))) return null;
  return ch;
}

/** Page coverage (present OR absent) is trusted only under a valid OCR-worker seal. */
export function pageCoverageVerified(documentId: string | null | undefined, userId: string, extractedData: unknown): boolean {
  return documentSealValid(documentId, userId, extractedData);
}

/** The text normalize reads is the exact text the OCR worker sealed. */
export function documentTextVerified(documentId: string, userId: string, text: unknown, extractedData: unknown): boolean {
  if (typeof text !== 'string' || !text || !documentSealValid(documentId, userId, extractedData)) return false;
  return (extractedData as { docSeal: DocumentSeal }).docSeal.textHash === sha256(text);
}

/** The evidence subset of a statement_breakdown_json (absent keys as null), for comparisons. */
export function pickEvidence(sbd: unknown): Record<string, unknown> {
  const o = (sbd && typeof sbd === 'object' ? sbd : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of EVIDENCE_SBD_KEYS) out[k] = o[k] ?? null;
  return out;
}

export function evidenceHash(sbd: unknown, extractedData: unknown): string {
  const o = (sbd && typeof sbd === 'object' ? sbd : {}) as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const k of EVIDENCE_SBD_KEYS) picked[k] = o[k] ?? null;
  picked.pageCoverage = (extractedData as { pageCoverage?: unknown } | null | undefined)?.pageCoverage ?? null;
  // The pin: the import's evidence is bound to the exact document seal (run) it was derived from.
  picked.docSealSig = (extractedData as { docSeal?: { sig?: unknown } } | null | undefined)?.docSeal?.sig ?? null;
  return sha256(stable(picked));
}

function evidenceKey(): Buffer | null {
  const secret = process.env.INTERNAL_JOB_SIGNING_SECRET;
  if (!secret || secret.length < 32) return null;
  return createHmac('sha256', secret).update(EVIDENCE_CONTEXT).digest();
}

export type EvidenceSeal = {
  rulesVersion: string;
  evidenceHash: string;
  rowsFingerprint: string;
  writer: string;
  sealedAt: string;
  evidenceSig: string;
  sig: string;
};

const hmacHex = (key: Buffer, payload: string) => createHmac('sha256', key).update(payload).digest('hex');
const eqHex = (a: unknown, b: string) =>
  typeof a === 'string' && /^[0-9a-f]{64}$/.test(a) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const evPayload = (importId: string, userId: string, h: string, v: string) => stable({ i: importId, u: userId, h, v });
const bindPayload = (importId: string, userId: string, s: Omit<EvidenceSeal, 'sig' | 'evidenceSig'>) =>
  stable({ i: importId, u: userId, h: s.evidenceHash, f: s.rowsFingerprint, v: s.rulesVersion, w: s.writer, t: s.sealedAt });

export function sealEvidence(input: { importId: string; userId: string; sbd: unknown; extractedData: unknown; stagedRows: readonly StagedRow[]; writer: string }): EvidenceSeal | null {
  const key = evidenceKey();
  if (!key) return null;
  const base = {
    rulesVersion: READINESS_VERSION,
    evidenceHash: evidenceHash(input.sbd, input.extractedData),
    rowsFingerprint: rowsFingerprint(input.stagedRows),
    writer: input.writer,
    sealedAt: new Date().toISOString(),
  };
  return {
    ...base,
    evidenceSig: hmacHex(key, evPayload(input.importId, input.userId, base.evidenceHash, base.rulesVersion)),
    sig: hmacHex(key, bindPayload(input.importId, input.userId, base)),
  };
}

export type SealStatus = 'ok' | 'missing' | 'invalid' | 'evidence_modified' | 'rows_changed' | 'stale_rules';

/** Checks the seal on the CURRENT evidence and rows. Only 'ok' is verified evidence. */
export function sealStatus(input: { importId: string; userId: string; documentId?: string | null; sbd: unknown; extractedData: unknown; stagedRows: readonly StagedRow[] }): SealStatus {
  const key = evidenceKey();
  const seal = ((input.sbd && typeof input.sbd === 'object' ? input.sbd : {}) as Record<string, unknown>).evidenceSeal as EvidenceSeal | undefined;
  if (!seal || typeof seal !== 'object') return 'missing';
  if (!key) return 'invalid';
  if (!eqHex(seal.evidenceSig, hmacHex(key, evPayload(input.importId, input.userId, String(seal.evidenceHash), String(seal.rulesVersion))))) return 'invalid';
  if (!eqHex(seal.sig, hmacHex(key, bindPayload(input.importId, input.userId, seal)))) return 'invalid';
  if (seal.rulesVersion !== READINESS_VERSION) return 'stale_rules';
  if (seal.evidenceHash !== evidenceHash(input.sbd, input.extractedData)) return 'evidence_modified';
  if (!pageCoverageVerified(input.documentId, input.userId, input.extractedData)) return 'evidence_modified';
  if (seal.rowsFingerprint !== rowsFingerprint(input.stagedRows)) return 'rows_changed';
  return 'ok';
}

/**
 * Server re-read only: when the evidence is unchanged and validly signed but the rows changed, bind it to
 * the current rows. Returns the new seal, or null when the evidence itself cannot be trusted.
 */
export function rebindEvidenceSeal(input: { importId: string; userId: string; documentId?: string | null; sbd: unknown; extractedData: unknown; stagedRows: readonly StagedRow[] }): EvidenceSeal | null {
  if (sealStatus(input) !== 'rows_changed') return null;
  const prev = ((input.sbd as Record<string, unknown>).evidenceSeal as EvidenceSeal);
  return sealEvidence({ ...input, writer: `rebind:${String(prev.writer).replace(/^rebind:/, '')}` });
}

/** Seals the current evidence of an import (server writer). Fresh read; only evidenceSeal is written. */
/**
 * Seals the evidence of an import (server writer). AI Architecture HQ seal review: it signs only what the
 * WRITER wrote. `expected` is the writer's own in-memory record of the evidence fields it wrote; the
 * stored evidence must equal it exactly (anything else, e.g. a browser rewrite during processing, is NOT
 * signed: the statement stays held). Page coverage must carry the OCR worker's signature.
 */
export async function writeEvidenceSeal(
  sb: Sb, importId: string, userId: string, writer: string, expected?: Record<string, unknown>,
): Promise<'sealed' | 'no_secret' | 'read_failed' | 'write_failed' | 'evidence_mismatch' | 'coverage_unsigned'> {
  const loaded = await loadReadinessInputs(sb, importId, userId);
  if (!loaded.ok) return 'read_failed';
  if (expected) {
    const stored = pickEvidence(loaded.inputs.importRow.statement_breakdown_json);
    const want = { ...pickEvidence({}), ...expected };
    for (const k of EVIDENCE_SBD_KEYS) if (stable(stored[k]) !== stable(want[k] ?? null)) return 'evidence_mismatch';
  }
  if (!pageCoverageVerified(loaded.inputs.importRow.document_id, userId, loaded.inputs.extractedData)) return 'coverage_unsigned';
  const seal = sealEvidence({
    importId, userId, sbd: loaded.inputs.importRow.statement_breakdown_json, extractedData: loaded.inputs.extractedData,
    stagedRows: loaded.inputs.stagedRows, writer,
  });
  if (!seal) return 'no_secret';
  const { data: row, error } = await sb.from('imports').select('statement_breakdown_json').eq('id', importId).eq('user_id', userId).maybeSingle();
  if (error || !row) return 'read_failed';
  const sbd = (row.statement_breakdown_json && typeof row.statement_breakdown_json === 'object' ? row.statement_breakdown_json : {}) as Record<string, unknown>;
  // The seal covers the evidence as READ above; if the evidence changed in between, the seal simply won't match (held).
  const { error: writeErr } = await sb.from('imports').update({ statement_breakdown_json: { ...sbd, evidenceSeal: seal } }).eq('id', importId).eq('user_id', userId);
  return writeErr ? 'write_failed' : 'sealed';
}

/** A server re-read (import-readiness, sync): re-binds untouched evidence to edited rows, then re-loads. */
export async function refreshSealIfRowsChanged(sb: Sb, inputs: ReadinessInputs, importId: string, userId: string): Promise<ReadinessInputs> {
  const fresh = rebindEvidenceSeal({ importId, userId, documentId: inputs.importRow.document_id, sbd: inputs.importRow.statement_breakdown_json, extractedData: inputs.extractedData, stagedRows: inputs.stagedRows });
  if (!fresh) return inputs;
  const { data: row, error } = await sb.from('imports').select('statement_breakdown_json').eq('id', importId).eq('user_id', userId).maybeSingle();
  if (error || !row) return inputs;
  const sbd = { ...((row.statement_breakdown_json || {}) as Record<string, unknown>), evidenceSeal: fresh };
  await sb.from('imports').update({ statement_breakdown_json: sbd }).eq('id', importId).eq('user_id', userId);
  return { ...inputs, importRow: { ...inputs.importRow, statement_breakdown_json: sbd } };
}
