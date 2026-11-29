/**
 * E5 correction panel (owner-approved Option 1, 2026-11-28): Byte's suggestions from the statement
 * text, one choice per transaction. Everything shown is served (evidence.rereadSuggestions); the card
 * sends each choice and re-reads readiness. No Accept-all.
 */
import type { CSSProperties } from "react";
import type { RereadSuggestion } from "@/lib/importApproval";
import { CORRECTION_TEXT } from "@/shared/verificationWording";

const T = { surface2: "#0b1424", border: "#1c2a45", text: "#e8ecf4", muted: "#c8d0e0", dim: "#8fa0bd" };

const btn = (disabled: boolean): CSSProperties => ({
  minHeight: 44, padding: "8px 12px", borderRadius: 10, border: `1px solid ${T.border}`, background: "transparent",
  color: disabled ? T.dim : T.text, fontSize: 14, cursor: disabled ? "default" : "pointer",
});

export interface CorrectionPanelProps {
  suggestions: RereadSuggestion[];
  money: (amount: number) => string;
  /** Set while a choice is being saved: every button is disabled until the server answers. */
  busy: boolean;
  onChoose: (suggestionId: string, decision: "accept" | "keep") => void;
}

/**
 * The lines of a suggestion, from served values only; null if it can't be worded. An ACCEPTED amount
 * can arrive without Byte's earlier value (the row now carries the statement's amount; Attachments
 * HQ): it is still shown, decided, without the "Byte read" line. An undecided one without it changed
 * underneath (stale), so it is hidden until the next served state.
 */
export function suggestionLines(s: RereadSuggestion, money: (n: number) => string): { title: string; sub: string | null } | null {
  if (s.kind === "amount") {
    if (typeof s.statementValue !== "number") return null;
    const title = CORRECTION_TEXT.amountTitle(money(s.statementValue));
    if (typeof s.byteValue === "number") return { title, sub: CORRECTION_TEXT.amountByte(money(s.byteValue)) };
    return s.decision === "accept" ? { title, sub: null } : null;
  }
  if (s.kind === "missing_row") {
    const amount = typeof s.row?.amount === "number" ? s.row.amount : s.statementValue;
    if (typeof amount !== "number") return null;
    return { title: CORRECTION_TEXT.missingTitle, sub: [s.row?.date, s.row?.description || null, money(amount)].filter(Boolean).join(" · ") };
  }
  return null;
}

export function CorrectionPanel({ suggestions, money, busy, onChoose }: CorrectionPanelProps) {
  const shown = suggestions.map(s => ({ s, lines: suggestionLines(s, money) })).filter(x => x.lines);
  if (shown.length === 0) return null;
  return (
    <section aria-label={CORRECTION_TEXT.heading(shown.length)} style={{ margin: "0 14px 12px", border: `1px solid ${T.border}`, borderRadius: 12, background: T.surface2 }}>
      <div style={{ padding: "10px 12px" }}>
        <div style={{ fontWeight: 600, fontSize: 14.5, color: T.text }}>{CORRECTION_TEXT.heading(shown.length)}</div>
        <div style={{ fontSize: 13, color: T.muted, marginTop: 2, lineHeight: 1.5 }}>{CORRECTION_TEXT.note}</div>
      </div>
      {shown.map(({ s, lines }) => (
        <div key={s.id} style={{ borderTop: `1px solid ${T.border}`, padding: "10px 12px" }}>
          <div style={{ fontSize: 14, color: T.text, overflowWrap: "anywhere" }}>{lines!.title}</div>
          {lines!.sub && <div style={{ fontSize: 13, color: T.dim, marginTop: 2, overflowWrap: "anywhere" }}>{lines!.sub}</div>}
          {s.decision ? (
            <div role="status" style={{ fontSize: 13, color: T.muted, marginTop: 6 }}>
              {s.decision === "accept" ? CORRECTION_TEXT.accepted : CORRECTION_TEXT.kept}
            </div>
          ) : (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
              <button type="button" disabled={busy} onClick={() => onChoose(s.id, "accept")} style={btn(busy)}>
                {s.kind === "missing_row" ? CORRECTION_TEXT.acceptMissing : CORRECTION_TEXT.acceptAmount}
              </button>
              <button type="button" disabled={busy} onClick={() => onChoose(s.id, "keep")} style={btn(busy)}>
                {s.kind === "missing_row" ? CORRECTION_TEXT.keepMissing : CORRECTION_TEXT.keepAmount}
              </button>
            </div>
          )}
        </div>
      ))}
    </section>
  );
}
