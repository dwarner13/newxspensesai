/**
 * The shared statement approval card (owner GO "SHARED IMPORT APPROVAL", confirmed directly to UI/UX
 * 2026-11-28; approved Byte Chat V2 mockup; plan §4 / §8.8 / §8.12).
 *
 * One card per statement, used by the Upload Centre, Byte's panel and Byte's full-screen workspace.
 * Everything it says comes from the server:
 * - state and verification from importReadiness (src/lib/importApproval);
 * - verification wording from the shared vocabulary (src/shared/verificationWording);
 * - the hold sentence and its action exactly as import-readiness serves them (`hold`, from Attachments
 *   HQ's src/shared/importHoldSentences); this card never words a hold or chooses its action;
 * - totals only when the server's staged totals are complete and every page was read.
 * Approval is one explicit customer action; the card never approves or retries an approval on its own.
 */
import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { formatMoney } from "@/components/finance/FinancialState";
import {
  applySuggestion, approveStatement, commitApproved, displayableSecondReading, displayableStagedTotals, getReadiness, rereadStatement, tagFinished, tagFollowUp,
  MAX_TAG_FOLLOW_UPS, type HoldSentence, type ImportReadiness, type PostCommit,
} from "@/lib/importApproval";
import {
  verificationHeadline, pagesReadLine, secondReadingLine, periodLine, transactionCheckLine, currencyLine, CONFIRMATION_LABELS, CONFIRMATIONS_NEEDING_DETAIL, spreadsheetConfirmationDetail,
  APPROVE_ACTION, LIMITED_VERIFICATION, VERIFICATION_FOOTER, CORRECTION_TEXT, REREAD_TEXT, dateBasisLine,
} from "@/shared/verificationWording";
// Checkbox wording for the server's required confirmations: the single source in verificationWording
// (Prime HQ). A code not listed there can't be confirmed, so the card offers no Approve (fails closed).
import { holdSentence, HOLD_ACTION_LABELS } from "@/shared/importHoldSentences";
import { CorrectionPanel } from "./CorrectionPanel";

/** The holds whose recovery is a re-read (plan 10.9); only these show the correction panel. */
const CORRECTION_HOLDS: readonly string[] = ["rows_not_found_in_statement_text", "rows_corrected_from_text"];

const TEAL = "#2dd4bf";
const T = { surface: "#0f1729", surface2: "#0b1424", border: "#1c2a45", text: "#e8ecf4", muted: "#c8d0e0", dim: "#8fa0bd", amber: "#fbbf24", red: "#f87171", in: "#34d399", out: "#f8a4a4" };

export const CARD_TEXT = {
  ready: "Ready for your approval",
  held: "Needs your review · not imported",
  imported: "Imported",
  approve: "Approve import",
  approving: "Adding…",
  reviewTransactions: "Review transactions",
  showDetails: "Show details",
  hideDetails: "Hide details",
  stale: "This statement changed since you opened it. Here is the updated result.",
  approveUnavailable: "Couldn't approve this statement right now. Try again.",
  commitFailed: "Approved, but it couldn't be added yet.",
  commitRetry: "Try adding it again",
  notApprovableYet: "Approving this statement isn't available yet. It stays here, and nothing is added.",
  tagStillCategorizing: "Tag is still categorizing; this continues next time you open the statement",
  rereading: "Byte is reading this statement again…",
  checking: "Checking this statement…",
  readinessUnavailable: "Couldn't load this statement's result right now. Open it again in a moment.",
  rereadUnavailable: "Couldn't start reading this statement again right now. Try again.",
  importedCount: (n: number) => `${n} transaction${n === 1 ? "" : "s"} added`,
} as const;

type Phase = "idle" | "approving" | "committing" | "commit_failed" | "imported" | "rereading";

/** Re-read polling: every 3 s, at most 40 reads (about 2 minutes), then the latest served state. */
const REREAD_POLL_MS = 3000;
const REREAD_POLL_MAX = 40;

export interface StatementApprovalCardProps {
  importId: string;
  title: string;
  subtitle?: string;
  readiness: ImportReadiness;
  /** import-readiness's `hold` for this statement (null when not held). Shown as served. */
  hold?: HoldSentence | null;
  /** The page's own upload, for the server's 'upload_again' action. */
  onUploadAgain?: () => void;
  /** import-readiness's originalWithinRetention, for the not-approvable reason sentence. */
  originalWithinRetention?: boolean;
  reviewHref?: string;
  currency?: string;
  defaultExpanded?: boolean;
  onImported?: (importId: string, insertedCount: number | null) => void;
  /** After import: true when Tag finished; false when it hadn't after the card's checks. */
  onTagSettled?: (importId: string, finished: boolean) => void;
  onReadinessChange?: (importId: string, readiness: ImportReadiness) => void;
  /** import-readiness's dateBasis: only 'posted' produces a line; anything else makes no claim. */
  dateBasis?: string | null;
  /** import-readiness's rereadsRemaining (plan 10.9), or null when not served. */
  rereadsRemaining?: number | null;
}

export function StatementApprovalCard({
  importId, title, subtitle, readiness: initial, hold: initialHold = null, onUploadAgain, originalWithinRetention = false, reviewHref, currency = "CAD",
  defaultExpanded = false, onImported, onTagSettled, onReadinessChange, rereadsRemaining: initialRemaining = null, dateBasis = null,
}: StatementApprovalCardProps) {
  const { session } = useAuth();
  const token: string | undefined = session?.access_token;
  const [readiness, setReadiness] = useState<ImportReadiness>(initial);
  const [hold, setHold] = useState<HoldSentence | null>(initialHold);
  const [uploadAgainOffered, setUploadAgainOffered] = useState(false);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [phase, setPhase] = useState<Phase>("idle");
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState<Record<string, boolean>>({});
  const [inserted, setInserted] = useState<number | null>(null);
  const [tagLine, setTagLine] = useState<string | null>(null);
  const tagRunRef = useRef(false);
  const [rereadsLeft, setRereadsLeft] = useState<number | null>(initialRemaining);
  const [choosing, setChoosing] = useState(false);

  useEffect(() => { setReadiness(initial); }, [initial]);
  useEffect(() => { setHold(initialHold); }, [initialHold]);
  useEffect(() => { setRereadsLeft(initialRemaining); }, [initialRemaining]);
  const update = (r: ImportReadiness | undefined) => { if (r) { setReadiness(r); onReadinessChange?.(importId, r); } };

  // A fresh server read: readiness AND its served hold sentence/action.
  const refresh = async (): Promise<string | null> => {
    if (!token) return null;
    const r = await getReadiness(importId, token);
    if (r.kind !== "ok") return null;
    update(r.item.readiness);
    setRereadsLeft(Number.isInteger(r.item.rereadsRemaining) ? (r.item.rereadsRemaining as number) : null);
    setHold(r.item.hold ?? null);
    return r.item.status;
  };

  const reread = async () => {
    if (!token || phase !== "idle") return;
    setNotice(null);
    setPhase("rereading");
    const r = await rereadStatement(importId, token);
    if ((r.kind === "started" || r.kind === "limit") && Number.isInteger(r.rereadsRemaining)) setRereadsLeft(r.rereadsRemaining as number);
    if (r.kind === "started" || r.kind === "in_progress") {
      setNotice(CARD_TEXT.rereading);
      for (let i = 0; i < REREAD_POLL_MAX; i++) {
        await new Promise(res => setTimeout(res, REREAD_POLL_MS));
        const status = await refresh();
        if (status && status !== "ocr_processing") break;
      }
      setNotice(null);
      setPhase("idle");
      return;
    }
    setPhase("idle");
    if (r.kind === "upload_again" || r.kind === "limit") { setNotice(r.message); setUploadAgainOffered(r.kind === "upload_again"); return; }
    if (r.kind === "not_needed") { await refresh(); return; }
    if (r.kind === "already_committed") { setPhase("imported"); onImported?.(importId, null); onTagSettled?.(importId, true); return; }
    setNotice(CARD_TEXT.rereadUnavailable);
  };

  // E5: one customer choice on one suggestion, then the served state (never assumed).
  const choose = async (suggestionId: string, decision: "accept" | "keep") => {
    if (!token || choosing || phase !== "idle") return;
    setChoosing(true);
    setNotice(null);
    const r = await applySuggestion({ importId, suggestionId, decision, evaluationId: readiness.evaluationId }, token);
    if (r.kind === "already_committed") { setChoosing(false); setPhase("imported"); onImported?.(importId, null); onTagSettled?.(importId, true); return; }
    if (r.kind === "unavailable" || r.kind === "error") setNotice(CORRECTION_TEXT.notSaved);
    await refresh();
    setChoosing(false);
  };

  const onHoldAction = () => {
    if (!hold) return;
    if (hold.action === "reread") { void reread(); return; }
    if (hold.action === "upload_again") { onUploadAgain?.(); return; }
    if (hold.action === "retry") { void refresh(); return; }
    if (hold.action === "review_again" && reviewHref) { window.location.assign(reviewHref); }
  };

  const followTag = async (pc: PostCommit | null) => {
    if (tagRunRef.current) return;
    tagRunRef.current = true;
    if (tagFinished(pc)) { onTagSettled?.(importId, true); return; }
    if (!token) { setTagLine(CARD_TEXT.tagStillCategorizing); onTagSettled?.(importId, false); return; }
    for (let i = 0; i < MAX_TAG_FOLLOW_UPS; i++) {
      if (await tagFollowUp(importId, token)) { setTagLine(null); onTagSettled?.(importId, true); return; }
    }
    setTagLine(CARD_TEXT.tagStillCategorizing);
    onTagSettled?.(importId, false);
  };

  const commit = async () => {
    if (!token) return;
    setPhase("committing");
    const c = await commitApproved(importId, token);
    if (c.kind === "committed" || c.kind === "already_committed") {
      setPhase("imported");
      const count = c.kind === "committed" ? c.insertedCount : null;
      setInserted(count);
      onImported?.(importId, count);
      void followTag(c.postCommit);
      return;
    }
    if (c.kind === "stale" || c.kind === "approval_required") {
      setPhase("idle");
      setNotice(CARD_TEXT.stale);
      await refresh();
      return;
    }
    if (c.kind === "held") {
      setPhase("idle");
      await refresh();
      return;
    }
    setPhase("commit_failed");
  };

  const approve = async () => {
    if (!token || phase !== "idle") return;
    setNotice(null);
    setPhase("approving");
    const a = await approveStatement({
      importId, evaluationId: readiness.evaluationId, rowsFingerprint: readiness.rowsFingerprint,
      // P4: exactly the server's required confirmations, each ticked by the customer.
      ...(limited ? { acknowledgement: { kind: "limited_verification" as const, confirms: required } } : {}),
    }, token);
    if (a.kind === "approved") { await commit(); return; }
    if (a.kind === "already_committed") { setPhase("imported"); onImported?.(importId, null); onTagSettled?.(importId, true); return; }
    setPhase("idle");
    if (a.kind === "stale") { setNotice(CARD_TEXT.stale); await refresh(); return; }
    if (a.kind === "not_approvable" || a.kind === "confirmations_required") { setConfirmed({}); await refresh(); return; }
    setNotice(CARD_TEXT.approveUnavailable);
  };

  // Owner (via Prime HQ, 2026-11-28): a FAILED transaction check is never a limited statement; it stays
  // held (no Approve). A limited card can only carry the UNAVAILABLE line.
  const e4Failed = readiness.evidence.transactionMatch?.current === "fail";
  const held = readiness.state === "held" || (readiness.state === "limited" && e4Failed);
  const limited = readiness.state === "limited" && !e4Failed;
  const imported = phase === "imported";
  const totals = displayableStagedTotals(readiness);
  const shownHold = held ? hold : null;
  // E5 (owner Option 1): the correction panel only for a re-read hold that carries a REAL served
  // recovery action (re-read, try again, or upload again where the page can), never a dead end.
  const suggestions = readiness.evidence.rereadSuggestions ?? [];
  const servedRecovery = !!shownHold && CORRECTION_HOLDS.includes(shownHold.code)
    && (shownHold.action === "reread" || shownHold.action === "retry" || (shownHold.action === "upload_again" && !!onUploadAgain));
  const showCorrections = servedRecovery && suggestions.length > 0 && !!token;
  // A limited statement's served sentence (import-readiness `hold` carries it, e.g.
  // transaction_check_unavailable: "The totals match your statement's printed totals, but Byte couldn't
  // check the individual transactions…"). It replaces the card's generic limited lines, which could
  // contradict it (Attachments HQ c2d97c8e).
  const limitedHold = limited ? hold : null;
  const headline = verificationHeadline({ state: readiness.state, verification: readiness.verification });
  // Owner 2026-11-28: a passed transaction check is shown on a ready statement; a failed or
  // unavailable check is explained honestly whenever the statement isn't ready to approve.
  const readyToApprove = readiness.state === "ready" && readiness.approvable === true;
  const evidenceLines = [
    pagesReadLine(readiness.evidence.pages),
    readyToApprove
      ? secondReadingLine(displayableSecondReading(readiness))
      : transactionCheckLine(readiness.evidence.transactionMatch ?? null),
    periodLine(readiness.evidence.periodCheck),
    currencyLine(readiness.evidence.currency),
    dateBasisLine(dateBasis),
  ].filter((l): l is string => !!l);
  const stateText = imported ? CARD_TEXT.imported : held ? CARD_TEXT.held : CARD_TEXT.ready;
  const stateColor = imported ? TEAL : held ? T.amber : TEAL;
  // The server decides approvability (Attachments HQ b577981a; same-source is controlled testing
  // only, owner 2026-11-28). Approve ONLY when approvable === true; missing counts as false.
  const serverAllows = readiness.approvable === true;
  const notApprovable = !held && !imported && !serverAllows && readiness.notApprovableReason
    ? holdSentence(readiness.notApprovableReason, null, { originalWithinRetention })
    : null;
  const required = readiness.requiredConfirmations ?? [];
  // Checkbox wording: the shared confirmation labels, plus the limited-verification acknowledgement
  // from the shared verification vocabulary (owner 2026-11-28, agreed with Prime HQ).
  // A confirmation about something the customer must see (spreadsheet columns, money in / out, rows
  // left out) is confirmable only when its served detail is shown beside the checkbox; otherwise no
  // Approve (fails closed).
  const detailFor = (code: string): string[] | null =>
    CONFIRMATIONS_NEEDING_DETAIL.includes(code)
      ? spreadsheetConfirmationDetail(code, readiness.evidence.spreadsheet ?? null, n => formatMoney(n, currency))
      : null;
  const labelFor = (code: string): string | undefined =>
    CONFIRMATIONS_NEEDING_DETAIL.includes(code) && !detailFor(code) ? undefined : CONFIRMATION_LABELS[code];
  const confirmable = required.every(c => labelFor(c));
  const allConfirmed = required.every(c => confirmed[c] === true);
  const canApprove = !held && !imported && serverAllows && (!limited || (required.length > 0 && confirmable && allConfirmed)) && (phase === "idle");

  return (
    <div data-testid="statement-approval-card" style={{ border: `1px solid ${T.border}`, borderRadius: 14, background: T.surface, overflow: "hidden", maxWidth: 480 }}>
      <button
        type="button"
        onClick={() => setExpanded(e => !e)}
        aria-expanded={expanded}
        style={{ all: "unset", display: "block", width: "100%", boxSizing: "border-box", padding: "12px 14px", cursor: "pointer" }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "baseline" }}>
          <span style={{ fontWeight: 700, fontSize: 15, color: T.text, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title}</span>
          {subtitle && <span style={{ fontSize: 12.5, color: T.dim, whiteSpace: "nowrap" }}>{subtitle}</span>}
        </div>
        <div role="status" style={{ fontSize: 14, fontWeight: 700, marginTop: 4, color: stateColor }}>{stateText}</div>
        {shownHold && <div style={{ fontSize: 13.5, color: T.muted, marginTop: 4, lineHeight: 1.5 }}>{shownHold.sentence}</div>}
        {held && !shownHold && e4Failed && (
          <div style={{ fontSize: 13.5, color: T.muted, marginTop: 4, lineHeight: 1.5 }}>{transactionCheckLine(readiness.evidence.transactionMatch)}</div>
        )}
        {limitedHold && <div style={{ fontSize: 13.5, color: T.amber, marginTop: 4, lineHeight: 1.5 }}>{limitedHold.sentence}</div>}
        {limited && !limitedHold && readiness.evidence.transactionMatch && readiness.evidence.transactionMatch.current !== "pass" && (
          <div style={{ fontSize: 13.5, color: T.amber, marginTop: 4, lineHeight: 1.5 }}>{transactionCheckLine(readiness.evidence.transactionMatch)}</div>
        )}
        {totals && (
          <div style={{ display: "flex", gap: 18, marginTop: 10, flexWrap: "wrap" }}>
            <Figure label={totals.labels?.deposits ?? "Deposits"} value={formatMoney(totals.deposits.amount, currency)} color={T.in} />
            <Figure label={totals.labels?.withdrawals ?? "Withdrawals"} value={formatMoney(totals.withdrawals.amount, currency)} color={T.out} />
            <Figure label="Transactions" value={String(readiness.evidence.stagedRowCount)} color={T.text} />
          </div>
        )}
        <div style={{ fontSize: 12.5, color: TEAL, marginTop: 8 }}>{expanded ? `${CARD_TEXT.hideDetails} ▴` : `${CARD_TEXT.showDetails} ▾`}</div>
      </button>

      {expanded && (
        <div style={{ borderTop: `1px solid ${T.border}`, padding: "12px 14px", fontSize: 13.5, color: T.muted, lineHeight: 1.55 }}>
          {!limitedHold && <div style={{ fontWeight: 600, color: T.text }}>{headline}</div>}
          {limited && !limitedHold && <div>{LIMITED_VERIFICATION.noPrintedTotals}</div>}
          {evidenceLines.map(l => <div key={l}>{l}</div>)}
          <div style={{ fontSize: 12, color: T.dim, marginTop: 8 }}>{VERIFICATION_FOOTER}</div>
        </div>
      )}

      {notice && <div role="alert" style={{ padding: "0 14px 10px", fontSize: 13, color: T.amber }}>{notice}</div>}

      {imported ? (
        <div style={{ padding: "0 14px 14px", fontSize: 13.5, color: T.muted }}>
          {inserted != null && <div>{CARD_TEXT.importedCount(inserted)}</div>}
          {tagLine && <div style={{ color: T.dim, marginTop: 4 }}>{tagLine}</div>}
        </div>
      ) : held ? (
        <>
        {showCorrections && (
          <CorrectionPanel suggestions={suggestions} money={n => formatMoney(n, currency)} busy={choosing || phase !== "idle"} onChoose={(id, d) => { void choose(id, d); }} />
        )}
        {showCorrections && shownHold?.action === "reread" && suggestions.some(s => s.decision === "accept") && (
          <div style={{ padding: "0 14px 8px", fontSize: 13, color: T.amber, lineHeight: 1.5 }}>{REREAD_TEXT.discardsCorrections}</div>
        )}
        {showCorrections && (shownHold?.action === "reread" || shownHold?.action === "retry") && rereadsLeft != null && (
          <div style={{ padding: "0 14px 8px", fontSize: 12.5, color: T.dim }}>{REREAD_TEXT.remaining(rereadsLeft)}</div>
        )}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", padding: "0 14px 14px" }}>
          {shownHold && shownHold.action !== "none" && shownHold.actionLabel && (
            shownHold.action !== "review_again" || reviewHref) && (shownHold.action !== "upload_again" || onUploadAgain) && (
            <button type="button" onClick={onHoldAction} disabled={phase !== "idle"} style={btn("ghost", phase !== "idle")}>{shownHold.actionLabel}</button>
          )}
          {uploadAgainOffered && onUploadAgain && shownHold?.action !== "upload_again" && (
            <button type="button" onClick={onUploadAgain} style={btn("ghost")}>{HOLD_ACTION_LABELS.upload_again}</button>
          )}
        </div>
        </>
      ) : (
        <div style={{ padding: "0 14px 14px" }}>
          {!serverAllows ? (
            <div role="status" style={{ fontSize: 13.5, color: T.amber, marginBottom: 8 }}>{notApprovable?.sentence ?? CARD_TEXT.notApprovableYet}</div>
          ) : limited ? (
            <>
              {!limitedHold && <div style={{ fontSize: 13.5, color: T.muted, marginBottom: 8 }}>{LIMITED_VERIFICATION.action}</div>}
              {required.filter(c => labelFor(c)).map(c => (
                <div key={c}>
                  {detailFor(c)?.map((line, i) => (
                    <div key={i} style={{ fontSize: 13, color: T.muted, lineHeight: 1.5, paddingLeft: 28, overflowWrap: "anywhere" }}>{line}</div>
                  ))}
                  <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 14, color: T.text, minHeight: 44 }}>
                    <input type="checkbox" checked={confirmed[c] === true} onChange={e => setConfirmed(prev => ({ ...prev, [c]: e.target.checked }))} style={{ width: 20, height: 20 }} />
                    {labelFor(c)}
                  </label>
                </div>
              ))}
            </>
          ) : (
            <div style={{ fontSize: 13.5, color: T.muted, marginBottom: 8 }}>{APPROVE_ACTION}</div>
          )}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {phase === "commit_failed" ? (
              <>
                <span role="alert" style={{ fontSize: 13, color: T.amber, alignSelf: "center" }}>{CARD_TEXT.commitFailed}</span>
                <button type="button" onClick={() => { void commit(); }} style={btn("primary")}>{CARD_TEXT.commitRetry}</button>
              </>
            ) : (
              <button type="button" onClick={() => { void approve(); }} disabled={!canApprove} style={btn("primary", !canApprove)}>
                {phase === "approving" || phase === "committing" ? CARD_TEXT.approving : CARD_TEXT.approve}
              </button>
            )}
            {reviewHref && <a href={reviewHref} style={{ ...btn("ghost"), textDecoration: "none" }}>{CARD_TEXT.reviewTransactions}</a>}
          </div>
        </div>
      )}
    </div>
  );
}

function Figure({ label, value, color }: { label: string; value: string; color: string }) {
  return (
    <div style={{ minWidth: 110 }}>
      <div style={{ fontSize: 11.5, letterSpacing: 0.6, textTransform: "uppercase", color: T.dim, fontWeight: 700 }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 800, color, letterSpacing: -0.3 }}>{value}</div>
    </div>
  );
}

function btn(kind: "primary" | "ghost", disabled = false): React.CSSProperties {
  return {
    fontSize: 14, fontWeight: 700, padding: "9px 14px", minHeight: 44, borderRadius: 10, cursor: disabled ? "not-allowed" : "pointer",
    border: `1px solid ${kind === "primary" ? TEAL : `${TEAL}66`}`,
    background: kind === "primary" ? (disabled ? `${TEAL}55` : TEAL) : "transparent",
    color: kind === "primary" ? "#04201c" : TEAL, fontFamily: "inherit", display: "inline-flex", alignItems: "center",
  };
}

/**
 * Loads one statement's current server evaluation (import-readiness) and shows its card. Used where
 * only the import id is known: after an upload, after a reload, and in Byte's conversation.
 */
export function ImportApprovalCard(props: Omit<StatementApprovalCardProps, "readiness" | "hold"> & { initialReadiness?: ImportReadiness | null }) {
  const { session } = useAuth();
  const token: string | undefined = session?.access_token;
  const [item, setItem] = useState<{ readiness: ImportReadiness; hold: HoldSentence | null; title: string | null; subtitle: string | null; retention: boolean; rereadsRemaining: number | null; dateBasis: string | null } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    if (!token) return;
    void getReadiness(props.importId, token).then(r => {
      if (cancelled) return;
      if (r.kind === "ok") setItem({
        readiness: r.item.readiness, hold: r.item.hold ?? null,
        title: r.item.fileName ?? null, subtitle: subtitleOf(r.item), retention: r.item.originalWithinRetention === true,
        rereadsRemaining: Number.isInteger(r.item.rereadsRemaining) ? (r.item.rereadsRemaining as number) : null,
        dateBasis: typeof r.item.dateBasis === "string" ? r.item.dateBasis : null,
      });
      else setFailed(true);
    });
    return () => { cancelled = true; };
  }, [props.importId, token]);
  if (item) {
    return (
      <StatementApprovalCard
        {...props}
        title={item.title || props.title}
        subtitle={props.subtitle ?? item.subtitle ?? undefined}
        readiness={item.readiness}
        hold={item.hold}
        originalWithinRetention={item.retention}
        rereadsRemaining={item.rereadsRemaining}
        dateBasis={item.dateBasis}
      />
    );
  }
  return (
    <div style={{ border: `1px solid ${T.border}`, borderRadius: 14, background: T.surface, padding: "12px 14px", maxWidth: 480 }}>
      <div style={{ fontWeight: 700, fontSize: 15, color: T.text }}>{props.title}</div>
      <div role="status" style={{ fontSize: 13.5, color: failed ? T.amber : T.dim, marginTop: 4 }}>
        {failed ? CARD_TEXT.readinessUnavailable : CARD_TEXT.checking}
      </div>
    </div>
  );
}

/** "RBC ••4821 · Sep 27 – Oct 26, 2026", from the server's fields only; null when none are served. */
export function subtitleOf(i: { institution?: string | null; accountLast4?: string | null; period?: { start: string | null; end: string | null } | null }): string | null {
  const who = [i.institution, i.accountLast4 ? `••${i.accountLast4}` : null].filter(Boolean).join(" ");
  const fmt = (d: string | null) => {
    if (!d || !/^\d{4}-\d{2}-\d{2}/.test(d)) return null;
    const [y, m, day] = d.slice(0, 10).split("-").map(Number);
    return `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].at(m - 1)} ${day}, ${y}`;
  };
  const s = fmt(i.period?.start ?? null), e = fmt(i.period?.end ?? null);
  const when = s && e ? `${s} – ${e}` : e ?? s;
  const parts = [who || null, when].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export default StatementApprovalCard;
