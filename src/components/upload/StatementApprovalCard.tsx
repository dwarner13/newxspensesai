/**
 * The shared statement approval card (owner GO "SHARED IMPORT APPROVAL", confirmed directly to UI/UX
 * 2026-11-28; approved Byte Chat V2 mockup; plan §4 / §8.8 / §8.12).
 *
 * One card per statement, used by the Upload Centre, Byte's panel and Byte's full-screen workspace.
 * Everything it says comes from the server:
 * - state and verification from importReadiness (src/lib/importApproval);
 * - verification wording from the shared vocabulary (src/shared/verificationWording);
 * - the hold sentence and the hold action from the server's code → sentence function, passed in by
 *   the caller (`holdSentence`); this card never words a hold itself;
 * - totals only when the server's staged totals are complete and every page was read.
 * Approval is one explicit customer action; the card never approves or retries an approval on its own.
 */
import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { formatMoney } from "@/components/finance/FinancialState";
import {
  approveStatement, commitApproved, displayableStagedTotals, getReadiness, tagFinished, tagFollowUp,
  MAX_TAG_FOLLOW_UPS, type ImportReadiness, type PostCommit,
} from "@/lib/importApproval";
import {
  verificationHeadline, pagesReadLine, secondReadingLine, periodLine, APPROVE_ACTION, LIMITED_VERIFICATION, VERIFICATION_FOOTER,
} from "@/shared/verificationWording";

const TEAL = "#2dd4bf";
const T = { surface: "#0f1729", surface2: "#0b1424", border: "#1c2a45", text: "#e8ecf4", muted: "#c8d0e0", dim: "#8fa0bd", amber: "#fbbf24", red: "#f87171", in: "#34d399", out: "#f8a4a4" };

/** The server's customer sentence and action for a hold (from Attachments HQ's shared function). */
export interface HoldPresentation { sentence: string; action?: { label: string; onClick: () => void } | null }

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
  tagStillCategorizing: "Tag is still categorizing; this continues next time you open the statement",
  importedCount: (n: number) => `${n} transaction${n === 1 ? "" : "s"} added`,
} as const;

type Phase = "idle" | "approving" | "committing" | "commit_failed" | "imported";

export interface StatementApprovalCardProps {
  importId: string;
  title: string;
  subtitle?: string;
  readiness: ImportReadiness;
  /** Required for held statements: the server's sentence (and action) for readiness.evidence.held. */
  holdSentence?: (held: NonNullable<ImportReadiness["evidence"]["held"]> | null, readiness: ImportReadiness) => HoldPresentation | null;
  reviewHref?: string;
  currency?: string;
  defaultExpanded?: boolean;
  onImported?: (importId: string) => void;
  onReadinessChange?: (importId: string, readiness: ImportReadiness) => void;
}

export function StatementApprovalCard({
  importId, title, subtitle, readiness: initial, holdSentence, reviewHref, currency = "CAD", defaultExpanded = false,
  onImported, onReadinessChange,
}: StatementApprovalCardProps) {
  const { session } = useAuth();
  const token: string | undefined = session?.access_token;
  const [readiness, setReadiness] = useState<ImportReadiness>(initial);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [phase, setPhase] = useState<Phase>("idle");
  const [notice, setNotice] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [inserted, setInserted] = useState<number | null>(null);
  const [tagLine, setTagLine] = useState<string | null>(null);
  const tagRunRef = useRef(false);

  useEffect(() => { setReadiness(initial); }, [initial]);
  const update = (r: ImportReadiness | undefined) => { if (r) { setReadiness(r); onReadinessChange?.(importId, r); } };

  const refresh = async () => {
    if (!token) return;
    const r = await getReadiness(importId, token);
    if (r.kind === "ok") update(r.item.readiness);
  };

  const followTag = async (pc: PostCommit | null) => {
    if (tagRunRef.current || tagFinished(pc) || !token) return;
    tagRunRef.current = true;
    for (let i = 0; i < MAX_TAG_FOLLOW_UPS; i++) {
      if (await tagFollowUp(importId, token)) { setTagLine(null); return; }
    }
    setTagLine(CARD_TEXT.tagStillCategorizing);
  };

  const commit = async () => {
    if (!token) return;
    setPhase("committing");
    const c = await commitApproved(importId, token);
    if (c.kind === "committed" || c.kind === "already_committed") {
      setPhase("imported");
      setInserted(c.kind === "committed" ? c.insertedCount : null);
      onImported?.(importId);
      void followTag(c.postCommit);
      return;
    }
    if (c.kind === "stale" || c.kind === "approval_required") {
      setPhase("idle");
      setNotice(CARD_TEXT.stale);
      if (c.kind === "stale" && c.readiness) update(c.readiness); else await refresh();
      return;
    }
    if (c.kind === "held") {
      setPhase("idle");
      if (c.readiness) update(c.readiness); else await refresh();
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
      ...(readiness.state === "limited" ? { acknowledgement: LIMITED_VERIFICATION.acknowledgementValue } : {}),
    }, token);
    if (a.kind === "approved") { await commit(); return; }
    if (a.kind === "already_committed") { setPhase("imported"); onImported?.(importId); return; }
    setPhase("idle");
    if (a.kind === "stale") { setNotice(CARD_TEXT.stale); if (a.readiness) update(a.readiness); else await refresh(); return; }
    if (a.kind === "not_approvable") { if (a.readiness) update(a.readiness); else await refresh(); return; }
    setNotice(CARD_TEXT.approveUnavailable);
  };

  const held = readiness.state === "held";
  const limited = readiness.state === "limited";
  const imported = phase === "imported";
  const totals = displayableStagedTotals(readiness);
  const hold = held ? holdSentence?.(readiness.evidence.held, readiness) ?? null : null;
  const headline = verificationHeadline({ state: readiness.state, verification: readiness.verification });
  const evidenceLines = [
    pagesReadLine(readiness.evidence.pages),
    secondReadingLine(readiness.evidence.secondReading ?? null),
    periodLine(readiness.evidence.periodCheck),
  ].filter((l): l is string => !!l);
  const stateText = imported ? CARD_TEXT.imported : held ? CARD_TEXT.held : CARD_TEXT.ready;
  const stateColor = imported ? TEAL : held ? T.amber : TEAL;
  const canApprove = !held && !imported && (!limited || acknowledged) && (phase === "idle");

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
        {hold && <div style={{ fontSize: 13.5, color: T.muted, marginTop: 4, lineHeight: 1.5 }}>{hold.sentence}</div>}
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
          <div style={{ fontWeight: 600, color: T.text }}>{headline}</div>
          {limited && <div>{LIMITED_VERIFICATION.noPrintedTotals}</div>}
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
        hold?.action ? (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", padding: "0 14px 14px" }}>
            <button type="button" onClick={hold.action.onClick} style={btn("ghost")}>{hold.action.label}</button>
          </div>
        ) : null
      ) : (
        <div style={{ padding: "0 14px 14px" }}>
          {limited ? (
            <>
              <div style={{ fontSize: 13.5, color: T.muted, marginBottom: 8 }}>{LIMITED_VERIFICATION.action}</div>
              <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 14, color: T.text, minHeight: 44 }}>
                <input type="checkbox" checked={acknowledged} onChange={e => setAcknowledged(e.target.checked)} style={{ width: 20, height: 20 }} />
                {LIMITED_VERIFICATION.acknowledgement}
              </label>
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

export default StatementApprovalCard;
