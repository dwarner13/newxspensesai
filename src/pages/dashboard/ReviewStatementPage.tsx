/**
 * ReviewStatementPage — /dashboard/review?import_id=...
 *
 * Split-pane review surface for held (parsed_unreconciled) statements.
 * Left: inline PDF viewer. Right: staging rows + edit card + Custodian explanation.
 * Amount edits POST to tx-update-amount which re-runs the reconciliation gate.
 * When gate passes (reconciled: true), the Import button unlocks.
 */

import { approveStatement, commitApproved, getReadiness } from '@/lib/importApproval';
import { useState, useEffect, useCallback, useMemo } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { getSupabase } from '@/lib/supabase';
import { usePendingTransactions } from '@/hooks/usePendingTransactions';
import { StatementPdfViewer } from '@/components/transactions/StatementPdfViewer';
import { TransactionInsightDrawer } from '@/components/transactions/TransactionInsightDrawer';
import type { PendingTransaction } from '@/types/transactions';

const T = {
  bg: '#0b1220', surface: '#111a2e', border: '#1e2d4a',
  text: '#f0f4ff', muted: '#dde4f0', dim: '#b8c4d8',
  accent: '#c8a64e', green: '#34d399', cyan: '#22d3ee',
  red: '#f87171', amber: '#fbbf24',
};

// ── Helpers ──

function round2(n: number): number {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

function formatAmount(n: number): string {
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '+';
  return `${sign}$${abs.toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// ── Custodian explanation prompt (inline, not from DB) ──

// COLLAB-1: the statement-review instructions are server-owned (netlify/functions/_shared/pageContextTemplates.ts).

// ── Main component ──

export default function ReviewStatementPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { userId, session } = useAuth();
  const importId = params.get('import_id') || '';

  // Staging rows
  const { pendingTransactions: rows, isLoading, refetch } = usePendingTransactions({ importId: importId || null });

  // PDF URL
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [pdfLabel, setPdfLabel] = useState('Statement');

  // Gate state
  const [bankTotals, setBankTotals] = useState<{ deducted: number; added: number } | null>(null);
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [committing, setCommitting] = useState(false);
  const [committed, setCommitted] = useState(false);
  // IMPORTED-1: the server's own result (never the on-screen row count) and honest outcomes.
  const [committedCount, setCommittedCount] = useState<number | null>(null);
  const [alreadyImported, setAlreadyImported] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);

  // Edit state
  const [editingRowId, setEditingRowId] = useState<string | null>(null);
  const [editAmount, setEditAmount] = useState('');
  const [saving, setSaving] = useState(false);

  // Custodian explanation
  const [explanation, setExplanation] = useState<string | null>(null);
  const [explaining, setExplaining] = useState(false);

  // Attested balances (held-state UI)
  const [attestOpening, setAttestOpening] = useState('');
  const [attestClosing, setAttestClosing] = useState('');
  const [attesting, setAttesting] = useState(false);
  const [attestError, setAttestError] = useState<string | null>(null);
  const [attestedOnce, setAttestedOnce] = useState(false);

  // Drawer
  const [selectedRow, setSelectedRow] = useState<PendingTransaction | null>(null);

  // Row list filter/expand
  const [rowFilter, setRowFilter] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [sortAsc, setSortAsc] = useState(true);

  // Responsive: wide (split) vs narrow (tabbed)
  const [isWide, setIsWide] = useState(typeof window !== 'undefined' ? window.innerWidth >= 900 : true);
  const [narrowTab, setNarrowTab] = useState<'statement' | 'transactions'>('transactions');
  useEffect(() => {
    const onResize = () => setIsWide(window.innerWidth >= 900);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // ── Resolve PDF signed URL (independent of usePendingTransactions) ──
  const [pdfLoading, setPdfLoading] = useState(true);
  useEffect(() => {
    if (!importId || !userId) return;
    setPdfLoading(true);
    const supabase = getSupabase();
    if (!supabase) { setPdfLoading(false); return; }
    (async () => {
      try {
        const { data: imp } = await supabase
          .from('imports')
          .select('file_url, document:user_documents!inner(storage_path, original_name)')
          .eq('id', importId)
          .eq('user_id', userId)
          .single();
        const doc = (imp as any)?.document;
        const storagePath = doc?.storage_path;
        const docName = doc?.original_name || 'Statement';
        setPdfLabel(docName.replace(/\.[^.]+$/, ''));
        if (storagePath) {
          const { data: signed } = await supabase.storage.from('docs').createSignedUrl(storagePath, 3600);
          if (signed?.signedUrl) setPdfUrl(signed.signedUrl);
        }
      } catch (err) {
        console.error('[ReviewStatementPage] PDF resolve failed:', err);
      } finally {
        setPdfLoading(false);
      }
    })();
  }, [importId, userId]);

  // ── Load bank totals from imports.statement_breakdown_json ──
  useEffect(() => {
    if (!importId || !userId) return;
    const supabase = getSupabase();
    if (!supabase) return;
    supabase.from('imports')
      .select('statement_breakdown_json, status')
      .eq('id', importId)
      .eq('user_id', userId)
      .maybeSingle()
      .then(({ data }) => {
        setImportStatus(data?.status ?? null);
        const sbd = data?.statement_breakdown_json;
        const totals = sbd && typeof sbd === 'object' ? (sbd as any).statementTotals : null;
        if (totals) {
          setBankTotals({
            deducted: Number(totals.totalDeducted) || 0,
            added: Number(totals.totalAdded) || 0,
          });
        }
        // Pre-fill attested balances if already stored (re-visit scenario)
        const ab = sbd && typeof sbd === 'object' ? (sbd as any).attestedBalances : null;
        if (ab && typeof ab === 'object') {
          if (Number.isFinite(Number(ab.openingBalance))) setAttestOpening(String(ab.openingBalance));
          if (Number.isFinite(Number(ab.closingBalance))) setAttestClosing(String(ab.closingBalance));
          setAttestedOnce(true);
        }
      });
  }, [importId, userId]);

  // ── Compute row sums (mirrors gate sign convention) ──
  const rowTotals = useMemo(() => {
    let deducted = 0;
    let added = 0;
    for (const r of rows) {
      const amt = Number(r.data_json?.amount);
      if (!Number.isFinite(amt)) continue;
      if (amt < 0) deducted += Math.abs(amt);
      else if (amt > 0) added += amt;
    }
    return { deducted: round2(deducted), added: round2(added) };
  }, [rows]);

  const delta = bankTotals ? {
    deducted: round2(Math.abs(rowTotals.deducted - bankTotals.deducted)),
    added: round2(Math.abs(rowTotals.added - bankTotals.added)),
  } : null;

  const isReconciled = delta ? delta.deducted <= 0.05 && delta.added <= 0.05 : false;

  // ── Save amount edit ──
  const handleSaveAmount = useCallback(async (rowId: string) => {
    if (!session?.access_token || !rowId) return;
    const newAmount = Number(editAmount);
    if (!Number.isFinite(newAmount)) return;
    setSaving(true);
    try {
      const res = await fetch('/.netlify/functions/tx-update-amount', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ id: rowId, amount: newAmount }),
      });
      const data = await res.json();
      if (data.ok) {
        setImportStatus(data.status);
        if (data.bankTotals) setBankTotals(data.bankTotals);
        setEditingRowId(null);
        setEditAmount('');
        await refetch();
      }
    } catch (err) {
      console.error('[ReviewStatementPage] save failed:', err);
    } finally {
      setSaving(false);
    }
  }, [editAmount, session, refetch]);

  // ── Submit attested balances (held-state) ──
  const handleAttestBalances = useCallback(async () => {
    if (!session?.access_token || !importId || attesting) return;
    const opening = Number(attestOpening);
    const closing = Number(attestClosing);
    if (!Number.isFinite(opening) || !Number.isFinite(closing)) {
      setAttestError('Enter valid numbers for both balances.');
      return;
    }
    setAttesting(true);
    setAttestError(null);
    try {
      const res = await fetch('/.netlify/functions/tx-update-amount', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          attestBalances: {
            openingBalance: opening,
            closingBalance: closing,
            importId,
          },
        }),
      });
      const data = await res.json();
      if (data.ok) {
        setImportStatus(data.status);
        setAttestedOnce(true);
        if (data.reconciled) {
          // Only set bankTotals on successful reconciliation — this flips isReconciled
          // to true and unmounts the held-state banner in favour of the discrepancy banner.
          setBankTotals({ deducted: data.rowTotals?.deducted ?? 0, added: data.rowTotals?.added ?? 0 });
        } else if (data.attestedBalances) {
          // Failed reconciliation — clear bankTotals so heldStateBanner stays mounted
          // and the error is visible inside it. Handles re-submit after a prior success.
          setBankTotals(null);
          setAttestError(
            `Doesn\u2019t reconcile. Expected closing: $${round2(opening - (data.rowTotals?.deducted ?? 0) + (data.rowTotals?.added ?? 0)).toFixed(2)}, ` +
            `you entered: $${closing.toFixed(2)} (\u0394 $${(data.delta?.deducted ?? 0).toFixed(2)}). Check the PDF and try again.`
          );
        }
      } else {
        setAttestError(data.error || 'Failed to submit balances.');
      }
    } catch (err: any) {
      setAttestError(err?.message || 'Network error.');
    } finally {
      setAttesting(false);
    }
  }, [session, importId, attestOpening, attestClosing, attesting]);

  // ── Commit (trigger commit-import) ──
  const handleCommit = useCallback(async () => {
    if (!session?.access_token || !importId || committing) return;
    setCommitting(true);
    setCommitError(null);
    try {
      // Shared import approval (owner GO 2026-11-28; plan §8.9 C5): after the customer's edits the server
      // re-evaluates; only a statement that is now ready is approved (the customer's click here is the
      // approval of exactly this evaluation), then committed. A statement that is still held shows the
      // server's hold sentence.
      const token = session.access_token as string;
      const read = await getReadiness(importId, token);
      if (read.kind !== 'ok') { setCommitError("Couldn't check this statement right now, so nothing was added. Please try again."); return; }
      const { readiness, hold } = read.item;
      if (readiness.state !== 'ready') {
        setCommitError(hold?.sentence ?? "This statement still needs your review, so nothing was added.");
        return;
      }
      const approval = await approveStatement({ importId, evaluationId: readiness.evaluationId, rowsFingerprint: readiness.rowsFingerprint }, token);
      if (approval.kind === 'already_committed') { setAlreadyImported(true); return; }
      if (approval.kind !== 'approved') {
        setCommitError(approval.kind === 'stale'
          ? "This statement changed since you opened it. Check it again, then add it."
          : "This statement couldn't be approved, so nothing was added. Please try again.");
        return;
      }
      const commit = await commitApproved(importId, token);
      if (commit.kind === 'already_committed') {
        // Committed earlier: nothing was imported again.
        setAlreadyImported(true);
      } else if (commit.kind === 'committed' && typeof commit.insertedCount === 'number') {
        setCommittedCount(commit.insertedCount);
        setCommitted(true);
        setTimeout(() => navigate(`/dashboard/transactions?import_id=${importId}`), 2000);
      } else {
        setCommitError("This statement couldn't be imported, so nothing was added. Please try again.");
      }
    } catch (err) {
      console.error('[ReviewStatementPage] commit failed:', err);
      setCommitError("Couldn't confirm whether the import finished \u2014 check your transactions before trying again.");
    } finally {
      setCommitting(false);
    }
  }, [session, importId, userId, committing, navigate]);

  // ── Ask Custodian for explanation ──
  const askCustodian = useCallback(async () => {
    if (!session?.access_token || explaining) return;
    setExplaining(true);
    try {
      const flaggedRows = rows.filter(r => r.data_json?.confidence_flags?.length).map(r => ({
        merchant: r.data_json?.merchant,
        amount: r.data_json?.amount,
        flags: r.data_json?.confidence_flags,
        date: r.data_json?.date,
      }));
      const context = JSON.stringify({
        bankTotals, rowTotals, delta,
        flaggedRows: flaggedRows.slice(0, 10),
        totalRows: rows.length,
      });
      const res = await fetch('/.netlify/functions/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          employeeSlug: 'custodian',
          messages: [{ role: 'user', content: `Review this held statement. Context: ${context}` }],
          pageContext: { kind: "statement_review" }, // COLLAB-1: server-owned review instructions
          stream: false,
        }),
      });
      const data = await res.json();
      setExplanation(data?.reply || data?.content || data?.message || 'No explanation available.');
    } catch {
      setExplanation('Could not reach Custodian. Try again.');
    } finally {
      setExplaining(false);
    }
  }, [session, explaining, rows, bankTotals, rowTotals, delta]);

  // ── No import_id ──
  if (!importId) {
    return (
      <div style={{ padding: 40, textAlign: 'center', color: T.dim }}>
        No import_id specified. Navigate here from the Upload page.
      </div>
    );
  }

  // ── Already imported (IMPORTED-1): a committed statement is never reviewed or committed again ──
  if (!committed && (alreadyImported || importStatus === 'committed')) {
    return (
      <div role="status" data-testid="statement-already-imported" style={{ padding: '60px 24px', textAlign: 'center', maxWidth: 520, margin: '0 auto' }}>
        <div style={{ fontSize: 20, fontWeight: 700, color: T.text, marginBottom: 8 }}>This statement is already imported</div>
        <div style={{ fontSize: 15, color: T.dim, lineHeight: 1.5, marginBottom: 20 }}>Its transactions are in your Transactions list. Nothing was imported again.</div>
        <button type="button" onClick={() => navigate(`/dashboard/transactions?import_id=${importId}`)}
          style={{ minHeight: 44, padding: '0 20px', borderRadius: 12, fontSize: 15, fontWeight: 700, background: 'rgba(52,211,153,0.15)', border: '1px solid rgba(52,211,153,0.4)', color: T.green, cursor: 'pointer' }}>
          View its transactions
        </button>
      </div>
    );
  }

  // ── Committed success state ──
  if (committed) {
    return (
      <div style={{ padding: 60, textAlign: 'center' }}>
        <div style={{ fontSize: 48, marginBottom: 16 }}>{'\u2705'}</div>
        <div style={{ fontSize: 20, fontWeight: 700, color: T.green, marginBottom: 8 }}>
          {committedCount === null ? 'Statement imported' : `Imported ${committedCount} transaction${committedCount !== 1 ? 's' : ''}`}
        </div>
        <div style={{ fontSize: 13, color: T.dim }}>Redirecting to transactions{'\u2026'}</div>
      </div>
    );
  }

  // ── Extracted sub-sections for reuse in both layouts ──

  const pdfPane = (
    <div style={{ width: '100%', height: '100%', overflow: 'hidden' }}>
      {pdfUrl ? (
        <StatementPdfViewer url={pdfUrl} label={pdfLabel} onClose={() => {}} inline />
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: T.dim, fontSize: 13, gap: 10 }}>
          {pdfLoading ? (
            <>
              <div style={{ width: 20, height: 20, border: '2px solid #22d3ee', borderTopColor: 'transparent', borderRadius: '50%', animation: 'spin 0.8s linear infinite' }} />
              <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
              Loading PDF{'\u2026'}
            </>
          ) : 'No PDF available for this statement'}
        </div>
      )}
    </div>
  );

  const discrepancyBanner = bankTotals && delta ? (
    <div style={{
      padding: isWide ? '16px 20px' : '12px 14px', borderRadius: 14, marginBottom: isWide ? 20 : 12,
      background: isReconciled ? `${T.green}08` : `${T.amber}08`,
      border: `1px solid ${isReconciled ? T.green : T.amber}22`,
    }}>
      <div style={{ fontSize: isWide ? 14 : 13, fontWeight: 700, color: isReconciled ? T.green : T.amber, marginBottom: 8 }}>
        {isReconciled ? '\u2705 Reconciled — ready to import' : '\u26A0 Statement held — totals don\u2019t match'}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: isWide ? '1fr 1fr 1fr' : '1fr 1fr', gap: isWide ? 12 : 8, fontSize: 11 }}>
        <div>
          <div style={{ color: T.dim, marginBottom: 3 }}>Bank printed</div>
          <div style={{ color: T.text }}>Ded: ${bankTotals.deducted.toLocaleString('en-CA', { minimumFractionDigits: 2 })}</div>
          <div style={{ color: T.text }}>Add: ${bankTotals.added.toLocaleString('en-CA', { minimumFractionDigits: 2 })}</div>
        </div>
        <div>
          <div style={{ color: T.dim, marginBottom: 3 }}>Staged</div>
          <div style={{ color: T.text }}>Ded: ${rowTotals.deducted.toLocaleString('en-CA', { minimumFractionDigits: 2 })}</div>
          <div style={{ color: T.text }}>Add: ${rowTotals.added.toLocaleString('en-CA', { minimumFractionDigits: 2 })}</div>
        </div>
        {isWide && (
          <div>
            <div style={{ color: T.dim, marginBottom: 3 }}>Delta</div>
            <div style={{ color: delta.deducted > 0.05 ? T.red : T.green }}>{'\u0394'} Ded: ${delta.deducted.toFixed(2)}</div>
            <div style={{ color: delta.added > 0.05 ? T.red : T.green }}>{'\u0394'} Add: ${delta.added.toFixed(2)}</div>
          </div>
        )}
      </div>
    </div>
  ) : null;

  // ── Held-state banner: bankTotals absent, user must attest balances ──
  const heldStateBanner = !bankTotals ? (
    <div style={{
      padding: isWide ? '16px 20px' : '14px 16px', borderRadius: 14, marginBottom: isWide ? 20 : 12,
      background: `${T.amber}08`, border: `1px solid ${T.amber}22`,
    }}>
      <div style={{ fontSize: isWide ? 14 : 13, fontWeight: 700, color: T.amber, marginBottom: 8 }}>
        {'\u26A0'} Statement held — printed totals could not be read
      </div>
      <div style={{ fontSize: 12, color: T.muted, lineHeight: 1.6, marginBottom: 14 }}>
        The parser could not extract the bank{'\u2019'}s printed totals from this statement, so the
        transactions have not been verified. To proceed, enter the <strong>Opening Balance</strong> and{' '}
        <strong>Closing Balance</strong> exactly as printed on your statement. The system will verify that
        the transactions add up correctly before unlocking the import.
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', flexDirection: isWide ? 'row' : 'column', gap: 10 }}>
          <div style={{ flex: 1 }}>
            <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: T.dim, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.08em' }}>
              Opening Balance
            </label>
            <input
              type="number"
              step="0.01"
              inputMode="decimal"
              value={attestOpening}
              onChange={e => { setAttestOpening(e.target.value); setAttestError(null); }}
              placeholder="e.g. 1234.56"
              style={{
                width: '100%', padding: '12px 14px', fontSize: 16, fontWeight: 600,
                background: T.bg, border: `1px solid ${T.border}`, borderRadius: 10,
                color: T.text, outline: 'none', fontVariantNumeric: 'tabular-nums',
                boxSizing: 'border-box',
              }}
            />
          </div>
          <div style={{ flex: 1 }}>
            <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: T.dim, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.08em' }}>
              Closing Balance
            </label>
            <input
              type="number"
              step="0.01"
              inputMode="decimal"
              value={attestClosing}
              onChange={e => { setAttestClosing(e.target.value); setAttestError(null); }}
              placeholder="e.g. 2345.67"
              style={{
                width: '100%', padding: '12px 14px', fontSize: 16, fontWeight: 600,
                background: T.bg, border: `1px solid ${T.border}`, borderRadius: 10,
                color: T.text, outline: 'none', fontVariantNumeric: 'tabular-nums',
                boxSizing: 'border-box',
              }}
            />
          </div>
        </div>
        {attestError && (
          <div style={{ fontSize: 12, color: T.red, lineHeight: 1.5 }}>{attestError}</div>
        )}
        <button
          onClick={handleAttestBalances}
          disabled={attesting || !attestOpening || !attestClosing}
          style={{
            padding: '12px 24px', borderRadius: 10, fontSize: 14, fontWeight: 700,
            background: (!attestOpening || !attestClosing) ? T.surface : `linear-gradient(135deg, ${T.accent}, #b8962f)`,
            border: (!attestOpening || !attestClosing) ? `1px solid ${T.border}` : 'none',
            color: (!attestOpening || !attestClosing) ? T.dim : '#0b1220',
            cursor: (!attestOpening || !attestClosing) ? 'not-allowed' : 'pointer',
            opacity: attesting ? 0.6 : 1,
            width: '100%',
          }}
        >
          {attesting ? 'Verifying\u2026' : attestedOnce ? 'Re-verify balances' : 'Verify balances'}
        </button>
      </div>
    </div>
  ) : null;

  // Shared card styling for contained-panel look
  const cardStyle = {
    background: T.surface,
    border: `1px solid ${T.border}`,
    borderRadius: 16,
    overflow: 'hidden' as const,
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden', background: T.bg, fontFamily: "'Plus Jakarta Sans', sans-serif" }}>

      {/* ── Narrow: pinned banner + tab toggle ── */}
      {!isWide && (
        <div style={{ flexShrink: 0, padding: '12px 16px 0', borderBottom: `1px solid ${T.border}` }}>
          {discrepancyBanner}
          {heldStateBanner}
          <div style={{ display: 'flex', gap: 0, marginBottom: -1 }}>
            {(['statement', 'transactions'] as const).map(tab => (
              <button
                key={tab}
                onClick={() => setNarrowTab(tab)}
                style={{
                  flex: 1, padding: '10px 0', fontSize: 12, fontWeight: 700,
                  textTransform: 'capitalize', cursor: 'pointer',
                  background: 'none', border: 'none',
                  color: narrowTab === tab ? T.accent : T.dim,
                  borderBottom: `2px solid ${narrowTab === tab ? T.accent : 'transparent'}`,
                  transition: 'all 0.15s',
                }}
              >
                {tab === 'statement' ? '\uD83D\uDCC4 Statement' : `\uD83D\uDCCB Transactions (${rows.length})`}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* ── Narrow: single pane (scrolls internally, viewport-bounded) ── */}
      {!isWide && narrowTab === 'statement' && (
        <div style={{ flex: 1, overflow: 'hidden', padding: 12, maxHeight: 'calc(100vh - 200px)' }}>
          <div style={{ ...cardStyle, height: '100%', overflow: 'hidden' }}>{pdfPane}</div>
        </div>
      )}

      {/* ── Wide: two contained cards, viewport-bounded independent scroll ── */}
      {isWide && (
        <div style={{ display: 'flex', gap: 12, padding: 12, height: 'calc(100vh - 140px)', overflow: 'hidden' }}>
          {/* Left card: PDF (scrolls internally via StatementPdfViewer) */}
          <div style={{ ...cardStyle, flex: '1 1 50%', minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            {pdfPane}
          </div>
          {/* Right card: review pane (scrolls internally) */}
          <div style={{ ...cardStyle, flex: '1 1 50%', minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            {/* Pinned header: banner + buttons + custodian */}
            <div style={{ flexShrink: 0, padding: '20px 24px 0' }}>
            {discrepancyBanner}
            {heldStateBanner}

        {commitError && (<div role="alert" data-testid="commit-error" style={{ marginBottom: 12, padding: '10px 14px', borderRadius: 10, background: 'rgba(251,191,36,0.08)', border: '1px solid rgba(251,191,36,0.35)', color: '#fde68a', fontSize: 14, lineHeight: 1.5 }}>{commitError}</div>)}
        {/* Import button */}
        <div style={{ display: 'flex', gap: 10, marginBottom: 20 }}>
          <button
            onClick={handleCommit}
            disabled={!isReconciled || committing}
            style={{
              padding: '10px 24px', borderRadius: 10, fontSize: 13, fontWeight: 700,
              background: isReconciled ? `linear-gradient(135deg, ${T.green}, #059669)` : T.surface,
              border: isReconciled ? 'none' : `1px solid ${T.border}`,
              color: isReconciled ? '#0b1220' : T.dim,
              cursor: isReconciled ? 'pointer' : 'not-allowed',
              opacity: committing ? 0.6 : 1,
            }}
          >
            {committing ? 'Importing\u2026' : isReconciled ? `\u2705 Import ${rows.length} transactions` : `\u26A0 Fix discrepancy to import`}
          </button>
          <button
            onClick={askCustodian}
            disabled={explaining}
            style={{
              padding: '10px 16px', borderRadius: 10, fontSize: 12, fontWeight: 600,
              background: T.surface, border: `1px solid ${T.border}`,
              color: T.cyan, cursor: 'pointer',
              opacity: explaining ? 0.6 : 1,
            }}
          >
            {explaining ? 'Thinking\u2026' : '\uD83D\uDD27 Ask Custodian'}
          </button>
          <button
            onClick={() => navigate('/dashboard/upload')}
            style={{
              padding: '10px 16px', borderRadius: 10, fontSize: 12, fontWeight: 500,
              background: 'none', border: `1px solid ${T.border}`,
              color: T.dim, cursor: 'pointer',
            }}
          >
            {'\u2190'} Back to Upload
          </button>
        </div>

        {/* Custodian explanation */}
        {explanation && (
          <div style={{
            padding: '16px 20px', borderRadius: 14, marginBottom: 20,
            background: `${T.cyan}06`, border: `1px solid ${T.cyan}18`,
          }}>
            <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.12em', color: T.cyan, marginBottom: 8 }}>
              Custodian {'\u00b7'} Review Assistant
            </div>
            <div style={{ fontSize: 13, color: T.muted, lineHeight: 1.7, whiteSpace: 'pre-wrap' }}>
              {explanation}
            </div>
          </div>
        )}
            </div>
            <div style={{ flex: 1, overflowY: 'auto', padding: '0 24px 20px' }}>

        {/* Staging rows — sorted: flagged first, then by date */}
        {(() => {
          // Sort: flagged rows first, then by date (ascending or descending)
          const sorted = [...rows].sort((a, b) => {
            const aFlags = (a.data_json as any)?.confidence_flags?.length || 0;
            const bFlags = (b.data_json as any)?.confidence_flags?.length || 0;
            if (aFlags && !bFlags) return -1;
            if (!aFlags && bFlags) return 1;
            const dateA = a.data_json?.date || '';
            const dateB = b.data_json?.date || '';
            return sortAsc ? (dateA > dateB ? 1 : -1) : (dateB > dateA ? 1 : -1);
          });
          // Filter by search
          const filterLower = rowFilter.trim().toLowerCase();
          const filtered = filterLower
            ? sorted.filter(r => {
                const dj = r.data_json || {} as any;
                const merchant = String(dj.merchant || dj.description || '').toLowerCase();
                const amtStr = String(dj.amount || '');
                return merchant.includes(filterLower) || amtStr.includes(filterLower);
              })
            : sorted;
          const flaggedCount = filtered.filter(r => (r.data_json as any)?.confidence_flags?.length).length;
          // Default: show flagged rows only (or first 15 if none flagged), unless expanded
          const defaultVisible = flaggedCount > 0
            ? filtered.filter(r => (r.data_json as any)?.confidence_flags?.length)
            : filtered.slice(0, 15);
          const visible = showAll || filterLower ? filtered : defaultVisible;
          const hiddenCount = filtered.length - visible.length;

          return (<>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: T.dim, textTransform: 'uppercase', letterSpacing: '0.1em' }}>
            {rows.length} staged {flaggedCount > 0 && <span style={{ color: T.amber }}>({flaggedCount} flagged)</span>}
          </div>
          <div style={{ flex: 1 }} />
          <button
            onClick={() => setSortAsc(v => !v)}
            style={{
              padding: '4px 10px', borderRadius: 8, fontSize: 11, fontWeight: 600,
              background: T.surface, border: `1px solid ${T.border}`,
              color: T.dim, cursor: 'pointer', whiteSpace: 'nowrap',
            }}
          >
            {sortAsc ? '\u2191 Oldest first' : '\u2193 Newest first'}
          </button>
          <input
            type="text"
            value={rowFilter}
            onChange={e => setRowFilter(e.target.value)}
            placeholder="Filter by merchant or amount\u2026"
            style={{
              width: 200, padding: '5px 10px', fontSize: 11,
              background: T.surface, border: `1px solid ${T.border}`,
              borderRadius: 8, color: T.text, outline: 'none',
            }}
          />
        </div>

        {isLoading ? (
          <div style={{ padding: 40, textAlign: 'center', color: T.dim }}>Loading rows{'\u2026'}</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            {visible.map((row: PendingTransaction) => {
              const dj = row.data_json || {} as any;
              const amt = Number(dj.amount) || 0;
              const flags = dj.confidence_flags as string[] | undefined;
              const isEditing = editingRowId === row.id;

              return (
                <div
                  key={row.id}
                  onClick={() => setSelectedRow(row)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedRow(row); } }}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 10,
                    padding: '8px 14px', borderRadius: 10,
                    background: flags?.length ? `${T.amber}06` : T.surface,
                    border: `1px solid ${flags?.length ? T.amber + '18' : T.border}`,
                    cursor: 'pointer',
                  }}
                >
                  {/* Date */}
                  <div style={{ width: 70, fontSize: 11, color: T.dim, flexShrink: 0 }}>
                    {dj.date || '\u2014'}
                  </div>

                  {/* Merchant */}
                  <div style={{ flex: 1, minWidth: 0, fontSize: 12, fontWeight: 600, color: T.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {dj.merchant || dj.description || 'Unknown'}
                    {flags?.length ? (
                      <span style={{ fontSize: 9, color: T.amber, marginLeft: 6, fontWeight: 400 }}>
                        {flags.join(', ')}
                      </span>
                    ) : null}
                  </div>

                  {/* Amount (editable) */}
                  {isEditing ? (
                    <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexShrink: 0 }}>
                      <input
                        type="number"
                        step="0.01"
                        value={editAmount}
                        onChange={e => setEditAmount(e.target.value)}
                        autoFocus
                        style={{
                          width: 100, padding: '4px 8px', fontSize: 12,
                          background: T.bg, border: `1px solid ${T.accent}`,
                          borderRadius: 6, color: T.text, outline: 'none',
                        }}
                        onKeyDown={e => { if (e.key === 'Enter') handleSaveAmount(row.id); if (e.key === 'Escape') { setEditingRowId(null); setEditAmount(''); } }}
                      />
                      <button
                        onClick={() => handleSaveAmount(row.id)}
                        disabled={saving}
                        style={{ padding: '4px 8px', borderRadius: 6, fontSize: 11, fontWeight: 600, background: T.accent, border: 'none', color: '#0b1220', cursor: 'pointer' }}
                      >
                        {saving ? '\u2026' : '\u2713'}
                      </button>
                      <button
                        onClick={() => { setEditingRowId(null); setEditAmount(''); }}
                        style={{ padding: '4px 8px', borderRadius: 6, fontSize: 11, background: 'none', border: `1px solid ${T.border}`, color: T.dim, cursor: 'pointer' }}
                      >
                        {'\u2717'}
                      </button>
                    </div>
                  ) : (
                    <button
                      onClick={(e) => { e.stopPropagation(); setEditingRowId(row.id); setEditAmount(String(amt)); }}
                      title="Click to edit amount"
                      style={{
                        fontSize: 12, fontWeight: 700, fontVariantNumeric: 'tabular-nums',
                        color: amt < 0 ? T.text : T.green,
                        background: 'none', border: 'none', cursor: 'pointer',
                        padding: '2px 6px', borderRadius: 4,
                        flexShrink: 0,
                      }}
                      onMouseEnter={e => { e.currentTarget.style.background = `${T.accent}15`; }}
                      onMouseLeave={e => { e.currentTarget.style.background = 'none'; }}
                    >
                      {formatAmount(amt)}
                    </button>
                  )}
                </div>
              );
            })}
            {hiddenCount > 0 && !showAll && (
              <button
                onClick={() => setShowAll(true)}
                style={{
                  marginTop: 8, padding: '8px 16px', borderRadius: 8,
                  fontSize: 11, fontWeight: 600, color: T.accent,
                  background: T.surface, border: `1px solid ${T.border}`,
                  cursor: 'pointer', width: '100%', textAlign: 'center',
                }}
              >
                Show all {filtered.length} transactions ({hiddenCount} more)
              </button>
            )}
            {showAll && filtered.length > 15 && (
              <button
                onClick={() => setShowAll(false)}
                style={{
                  marginTop: 8, padding: '6px 12px', borderRadius: 8,
                  fontSize: 11, color: T.dim,
                  background: 'none', border: `1px solid ${T.border}`,
                  cursor: 'pointer', width: '100%', textAlign: 'center',
                }}
              >
                Collapse to flagged only
              </button>
            )}
          </div>
        )}
          </>);
        })()}
            </div>
          </div>
        </div>
      )}

      {/* ── Narrow: transactions tab (scrolls internally, viewport-bounded) ── */}
      {!isWide && narrowTab === 'transactions' && (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', maxHeight: 'calc(100vh - 200px)' }}>
          {/* Pinned header: buttons + custodian */}
          <div style={{ flexShrink: 0, padding: '12px 16px 0' }}>
          {commitError && (<div role="alert" data-testid="commit-error" style={{ marginBottom: 12, padding: '10px 14px', borderRadius: 10, background: 'rgba(251,191,36,0.08)', border: '1px solid rgba(251,191,36,0.35)', color: '#fde68a', fontSize: 14, lineHeight: 1.5 }}>{commitError}</div>)}
          {/* Buttons */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 16 }}>
            <button
              onClick={handleCommit}
              disabled={!isReconciled || committing}
              style={{
                padding: '10px 20px', borderRadius: 10, fontSize: 13, fontWeight: 700,
                background: isReconciled ? `linear-gradient(135deg, ${T.green}, #059669)` : T.surface,
                border: isReconciled ? 'none' : `1px solid ${T.border}`,
                color: isReconciled ? '#0b1220' : T.dim,
                cursor: isReconciled ? 'pointer' : 'not-allowed',
                opacity: committing ? 0.6 : 1, flex: 1,
              }}
            >
              {committing ? 'Importing\u2026' : isReconciled ? `\u2705 Import ${rows.length} tx` : '\u26A0 Fix to import'}
            </button>
            <button
              onClick={askCustodian}
              disabled={explaining}
              style={{
                padding: '10px 14px', borderRadius: 10, fontSize: 12, fontWeight: 600,
                background: T.surface, border: `1px solid ${T.border}`,
                color: T.cyan, cursor: 'pointer', opacity: explaining ? 0.6 : 1,
              }}
            >
              {explaining ? '\u2026' : '\uD83D\uDD27'}
            </button>
          </div>
          {/* Custodian (narrow) */}
          {explanation && (
            <div style={{
              padding: '14px 16px', borderRadius: 14, marginBottom: 16,
              background: `${T.cyan}06`, border: `1px solid ${T.cyan}18`,
            }}>
              <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.12em', color: T.cyan, marginBottom: 6 }}>
                Custodian
              </div>
              <div style={{ fontSize: 12, color: T.muted, lineHeight: 1.7, whiteSpace: 'pre-wrap' }}>
                {explanation}
              </div>
            </div>
          )}
          </div>
          <div style={{ flex: 1, overflowY: 'auto', padding: '0 16px 12px' }}>
          {/* Rows (narrow) — reuse the same IIFE pattern */}
          {(() => {
            const sorted = [...rows].sort((a, b) => {
              const aF = (a.data_json as any)?.confidence_flags?.length || 0;
              const bF = (b.data_json as any)?.confidence_flags?.length || 0;
              if (aF && !bF) return -1;
              if (!aF && bF) return 1;
              const dateA = a.data_json?.date || '';
              const dateB = b.data_json?.date || '';
              return sortAsc ? (dateA > dateB ? 1 : -1) : (dateB > dateA ? 1 : -1);
            });
            const fl = rowFilter.trim().toLowerCase();
            const filtered = fl
              ? sorted.filter(r => { const d = r.data_json || {} as any; return String(d.merchant || d.description || '').toLowerCase().includes(fl) || String(d.amount || '').includes(fl); })
              : sorted;
            const fc = filtered.filter(r => (r.data_json as any)?.confidence_flags?.length).length;
            const dv = fc > 0 ? filtered.filter(r => (r.data_json as any)?.confidence_flags?.length) : filtered.slice(0, 15);
            const vis = showAll || fl ? filtered : dv;
            const hc = filtered.length - vis.length;
            return (<>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: T.dim }}>
                  {rows.length} rows {fc > 0 && <span style={{ color: T.amber }}>({fc} flagged)</span>}
                </div>
                <div style={{ flex: 1 }} />
                <button
                  onClick={() => setSortAsc(v => !v)}
                  style={{
                    padding: '3px 8px', borderRadius: 6, fontSize: 10, fontWeight: 600,
                    background: T.surface, border: `1px solid ${T.border}`,
                    color: T.dim, cursor: 'pointer', whiteSpace: 'nowrap',
                  }}
                >
                  {sortAsc ? '\u2191 Oldest' : '\u2193 Newest'}
                </button>
                <input type="text" value={rowFilter} onChange={e => setRowFilter(e.target.value)} placeholder="Filter\u2026"
                  style={{ width: 140, padding: '4px 8px', fontSize: 11, background: T.surface, border: `1px solid ${T.border}`, borderRadius: 8, color: T.text, outline: 'none' }} />
              </div>
              {vis.map((row: PendingTransaction) => {
                const dj = row.data_json || {} as any;
                const amt = Number(dj.amount) || 0;
                const flags = dj.confidence_flags as string[] | undefined;
                const isEd = editingRowId === row.id;
                return (
                  <div key={row.id} onClick={() => setSelectedRow(row)} role="button" tabIndex={0} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedRow(row); } }} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px', borderRadius: 8, marginBottom: 2, background: flags?.length ? `${T.amber}06` : T.surface, border: `1px solid ${flags?.length ? T.amber + '18' : T.border}`, cursor: 'pointer' }}>
                    <div style={{ width: 58, fontSize: 10, color: T.dim, flexShrink: 0 }}>{dj.date || '\u2014'}</div>
                    <div style={{ flex: 1, minWidth: 0, fontSize: 11, fontWeight: 600, color: T.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{dj.merchant || dj.description || '?'}</div>
                    {isEd ? (
                      <div style={{ display: 'flex', gap: 3, alignItems: 'center', flexShrink: 0 }}>
                        <input type="number" step="0.01" value={editAmount} onChange={e => setEditAmount(e.target.value)} autoFocus
                          style={{ width: 80, padding: '3px 6px', fontSize: 11, background: T.bg, border: `1px solid ${T.accent}`, borderRadius: 6, color: T.text, outline: 'none' }}
                          onKeyDown={e => { if (e.key === 'Enter') handleSaveAmount(row.id); if (e.key === 'Escape') { setEditingRowId(null); setEditAmount(''); } }} />
                        <button onClick={() => handleSaveAmount(row.id)} disabled={saving} style={{ padding: '3px 6px', borderRadius: 6, fontSize: 10, fontWeight: 600, background: T.accent, border: 'none', color: '#0b1220', cursor: 'pointer' }}>{saving ? '\u2026' : '\u2713'}</button>
                        <button onClick={() => { setEditingRowId(null); setEditAmount(''); }} style={{ padding: '3px 6px', borderRadius: 6, fontSize: 10, background: 'none', border: `1px solid ${T.border}`, color: T.dim, cursor: 'pointer' }}>{'\u2717'}</button>
                      </div>
                    ) : (
                      <button onClick={(e) => { e.stopPropagation(); setEditingRowId(row.id); setEditAmount(String(amt)); }} style={{ fontSize: 11, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: amt < 0 ? T.text : T.green, background: 'none', border: 'none', cursor: 'pointer', padding: '2px 4px', flexShrink: 0 }}>
                        {formatAmount(amt)}
                      </button>
                    )}
                  </div>
                );
              })}
              {hc > 0 && !showAll && (
                <button onClick={() => setShowAll(true)} style={{ marginTop: 6, padding: '7px 14px', borderRadius: 8, fontSize: 11, fontWeight: 600, color: T.accent, background: T.surface, border: `1px solid ${T.border}`, cursor: 'pointer', width: '100%', textAlign: 'center' }}>
                  Show all {filtered.length} ({hc} more)
                </button>
              )}
            </>);
          })()}
          </div>
        </div>
      )}
      <TransactionInsightDrawer
        open={!!selectedRow}
        row={selectedRow ? { kind: 'pending', transaction: selectedRow } : null}
        allCommittedTransactions={[]}
        onClose={() => setSelectedRow(null)}
        onPendingCategorySaved={async () => { await refetch(); setSelectedRow(null); }}
      />
    </div>
  );
}
