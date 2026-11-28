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
  const message =
    reason === 'pages_failed' || pagesRead >= pagesTotal
      ? `Only ${pagesRead} of ${pagesTotal} pages of this statement could be read, so it wasn't imported. You can upload a clearer copy of the full statement to try reading every page.`
      : pagesTotal === pagesRead + 1
        ? `Page ${pagesTotal} of this statement wasn't read, so it wasn't imported. You can upload the full statement again to try reading every page.`
        : `Pages ${pagesRead + 1}–${pagesTotal} of this statement weren't read, so it wasn't imported. You can upload the full statement again to try reading every page.`;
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
  verification: 'independent' | 'same_source' | 'limited' | 'failed' | null;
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
  };
  rowsFingerprint: string;
  evaluationId: string;
  version: string;
};

/**
 * Pure evaluation from the same inputs commit-import uses: the document's extracted_data (page coverage),
 * the import's statement_breakdown_json (currency + reconciliation evidence) and the staged rows.
 * 'limited' is its own state: approval refuses it until P4's evidence (§3) exists.
 */
export function evaluateReadinessFromInputs(input: { extractedData: unknown; sbd: unknown; stagedRows: readonly StagedRow[]; importId: string }): ImportReadiness {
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

  const coverage = pageCoverageHold(input.extractedData);
  const currency = coverage ? null : currencyHold(cur);
  if (coverage) {
    state = 'held'; reason = 'pages_not_read'; held = { code: 'pages_not_read', details: coverage };
  } else if (currency) {
    state = 'held'; reason = currency.reason; held = { code: currency.reason, details: { message: currency.message } };
  } else if (input.stagedRows.length === 0) {
    state = 'held'; reason = 'no_staged_rows'; held = { code: 'no_staged_rows', details: null };
  } else {
    const gate = reconciliationGateDecision(input.sbd, input.stagedRows.map(gateRowOf), input.importId);
    verification = gate.verification ?? null;
    reason = gate.reason;
    decidedBy = gate.evidence?.decidedBy ?? null;
    method = gate.evidence?.method ?? null;
    periodCheck = gate.evidence?.periodCheck ?? null;
    if (!gate.gated) state = 'ready';
    else if (gate.verification === 'limited') { state = 'limited'; held = { code: gate.reason, details: null }; }
    else { state = 'held'; held = { code: gate.reason, details: gate.details ?? null }; }
  }
  const evidence = { ...base, decidedBy, method, periodCheck, held };
  // The evaluation id covers the rules version, the rows and everything the decision read.
  const evaluationId = sha256(stable({
    v: READINESS_VERSION, fp, state, verification, reason,
    cov: cov ?? null, cur: cur ?? null,
    t: sbd.statementTotals ?? null, s: sbd.printedTotalsSources ?? null, c: sbd.printedTotalsCheck ?? null,
    b: sbd.reconciliationBasis ?? null, p: sbd.printedPeriodFromText ?? null, a: sbd.attestedBalances ?? null,
  }));
  return { state, verification, reason, evidence, rowsFingerprint: fp, evaluationId, version: READINESS_VERSION };
}

// ── Signed customer approval (design §8.3 / §8.10-2) ──────────────────────────────────────────────────

export type ApprovalKind = 'verified_independent' | 'verified_same_source' | 'limited';
export type CustomerApproval = {
  importId: string;
  userId: string;
  evaluationId: string;
  rowsFingerprint: string;
  kind: ApprovalKind;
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
  stable({ i: a.importId, u: a.userId, e: a.evaluationId, f: a.rowsFingerprint, k: a.kind, t: a.approvedAt, v: a.via });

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
  if (r.state === 'ready') return r.verification === 'independent' ? 'verified_independent' : 'verified_same_source';
  return null; // 'limited' is not approvable until P4's evidence (§3) exists; 'held' never.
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
  return { ok: true };
}

// ── Loading the inputs server-side (never rows posted by the browser) ─────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase service-role query builder
type Sb = { from: (table: string) => any };

export type ReadinessInputs = {
  importRow: { id: string; user_id: string; status: string | null; document_id: string | null; statement_breakdown_json: unknown };
  extractedData: unknown;
  stagedRows: StagedRow[];
};

/** Reads the import, its document's extracted_data and its staged rows for this user. Fails closed. */
export async function loadReadinessInputs(sb: Sb, importId: string, userId: string): Promise<{ ok: true; inputs: ReadinessInputs } | { ok: false; error: 'not_found' | 'read_failed' }> {
  const { data: imp, error: impErr } = await sb.from('imports')
    .select('id, user_id, status, document_id, statement_breakdown_json')
    .eq('id', importId).eq('user_id', userId).maybeSingle();
  if (impErr) return { ok: false, error: 'read_failed' };
  if (!imp) return { ok: false, error: 'not_found' };
  let extractedData: unknown = null;
  if (imp.document_id) {
    const { data: doc, error: docErr } = await sb.from('user_documents')
      .select('extracted_data').eq('id', String(imp.document_id)).eq('user_id', userId).maybeSingle();
    if (docErr) return { ok: false, error: 'read_failed' };
    extractedData = doc?.extracted_data ?? null;
  }
  const { data: rows, error: rowsErr } = await sb.from('transactions_staging')
    .select('id, data_json').eq('import_id', importId).eq('user_id', userId);
  if (rowsErr) return { ok: false, error: 'read_failed' };
  return { ok: true, inputs: { importRow: imp, extractedData, stagedRows: (rows || []) as StagedRow[] } };
}
