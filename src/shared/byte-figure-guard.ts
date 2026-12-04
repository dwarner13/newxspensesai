/**
 * Byte intelligence Batch 1 (owner GO 2026-12-03): interim "no unsupported figures" guard for BYTE replies.
 *
 * Live finding: Byte answered "March spending" without calling any financial tool, and Byte replies are not
 * evidence-checked (the C-1 reply check runs for Prime only until the specialist evidence-check slice lands).
 * Until then, every money amount and every count a Byte reply states must be SUPPORTED BY THIS TURN'S TOOL RESULTS
 * (owner: "not merely that a tool ran"), using the existing financial-evidence registry admission in chat.ts:
 *  - money: equal to the cent to a figure admitted this turn as `engine` (account-level totals) or as a
 *    `single_value` statement record — or a figure the customer wrote in their own message;
 *  - counts ("12 transactions", "4 statements"): equal to a number returned this turn by an engine tool, a
 *    statement record, or a non-financial record tool (byte_import_status / statement_coverage);
 *  - derived figures (sums, differences, averages) are NOT in the evidence and are replaced (Byte does no
 *    arithmetic in Batch 1; the batch-3 evidence check may admit verified derivations);
 *  - statement scope (owner: printed statement totals must never be presented as overall account totals): a money
 *    figure supported ONLY by a statement record must sit in a sentence that names the statement (the word
 *    "statement" with a period, month or account) — otherwise that sentence is replaced.
 * An unsupported sentence is replaced by one limitation + offer (once per reply). Logs carry counts and reason
 * codes only, never figures or text. Byte only: Prime never passes through this function.
 * Strict subset of the later evidence check (which replaces it); it never adds figures.
 */

export type ByteFigureEvidence = {
  /** Figures admitted this turn as `engine` evidence (registry), in dollars. */
  engineFigures: number[];
  /** Figures admitted this turn as `single_value` statement records, in dollars. */
  recordFigures: number[];
  /** Numbers returned this turn by non-financial record tools (byte_import_status, statement_coverage). */
  recordCounts: number[];
  /** The customer's own message (figures they wrote may be repeated back). */
  userMessage: string;
};

export type ByteFigureGuardResult = {
  text: string;
  replacedSentences: number;
  reasons: { unsupportedMoney: number; unsupportedCount: number; unscopedStatementFigure: number };
};

export const BYTE_FIGURE_LIMITATION =
  "I can't confirm that figure from your records in this conversation. I can check your imported transactions for that period, or Prime can help with spending questions.";

// $1,234.56 · -$12 · CA$5 · CAD 1,176.20 · USD 9.99 · 1,176.20 CAD · 40 dollars
const MONEY_RX = /(?:-\s?)?(?:CA\$|C\$|\$|\b(?:CAD|USD)\s?)\s?\d[\d,]*(?:\.\d{1,2})?|\b\d[\d,]*(?:\.\d{1,2})?\s?(?:CAD|USD|dollars)\b/gi;
const COUNT_WORDS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50,
};
const COUNT_NOUNS = '(?:transactions?|rows?|entries|entry|statements?|imports?|files?|documents?|uploads?|pages?|accounts?|items?|charges?|payments?|deposits?|withdrawals?|purchases?|holds?|months?)';
const COUNT_RX = new RegExp(`\\b(\\d[\\d,]*|${Object.keys(COUNT_WORDS).join('|')})\\s+(?:(?:new|committed|imported|held|pending|completed|uncategori[sz]ed|categori[sz]ed|recorded|verified|matched|more|other|of\\s+(?:your|the)|total)\\s+){0,2}(${COUNT_NOUNS})\\b`, 'gi');
const STATEMENT_SCOPE_RX = /\bstatement\b[^.!?\n]*?(?:\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b|\b20\d{2}\b|\bperiod\b|••\s?\d{2,4}|\bending (?:in )?\d{2,4}\b|\bchequing|\bsavings|\bcard\b|\baccount\b)|(?:\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b|\bperiod\b)[^.!?\n]*?\bstatement\b/i;

// AI Architecture HQ C2: a figure the customer wrote supports a sentence ONLY when the sentence attributes it to
// them ("you mentioned $500", "the $500 you asked about"). "Yes, you spent $500" is an unverified figure stated as
// fact, so it is NOT supported by the customer's message.
const ATTRIBUTED_TO_CUSTOMER_RX = /\byou(?:'ve|\s+have)?\s+(?:mentioned|said|asked(?:\s+about)?|wrote|entered|typed|quoted|gave|suggested|estimated|guessed)\b|\b(?:you|you've)\s+(?:mentioned|asked about)\b|\byour\s+(?:question|message|estimate|figure|number)\b|\bthe\s+[^.!?\n]{0,40}?\s+you\s+(?:mentioned|said|asked about|wrote|entered|gave)\b/i;

const cents = (n: number) => Math.round(Math.abs(n) * 100);
const moneyIn = (s: string): number[] =>
  (s.match(MONEY_RX) ?? []).map((m) => Math.abs(Number(m.replace(/[^\d.]/g, '')))).filter((n) => Number.isFinite(n));
const countsIn = (s: string): number[] => {
  const out: number[] = [];
  const rx = new RegExp(COUNT_RX.source, COUNT_RX.flags); // fresh lastIndex per call
  for (let m = rx.exec(s); m !== null; m = rx.exec(s)) {
    const raw = m[1].toLowerCase();
    const n = raw in COUNT_WORDS ? COUNT_WORDS[raw] : Number(raw.replace(/,/g, ''));
    // "March 2026 statement" is a year, not a count: a year-like number before a SINGULAR noun is skipped.
    const singular = !/s$/i.test(m[2]); // every noun in COUNT_NOUNS is plural iff it ends in "s"
    if (/^\d{4}$/.test(raw) && n >= 1900 && n <= 2100 && singular) continue;
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
};

/** Split into sentences / lines, keeping separators so the reply's layout survives. */
function segments(text: string): string[] {
  return text.split(/(?<=[.!?])(\s+)|(\n+)/).filter((s) => s !== undefined && s !== '');
}

export function guardByteFigures(reply: string, ev: ByteFigureEvidence): ByteFigureGuardResult {
  const engine = new Set(ev.engineFigures.filter(Number.isFinite).map(cents));
  const record = new Set(ev.recordFigures.filter(Number.isFinite).map(cents));
  const user = new Set(moneyIn(ev.userMessage || '').map(cents));
  const countSupport = new Set<number>(
    [...ev.recordCounts, ...ev.engineFigures, ...ev.recordFigures]
      .filter((n) => Number.isFinite(n) && Number.isInteger(n) && n >= 0),
  );
  const userCounts = new Set(countsIn(ev.userMessage || ''));
  const reasons = { unsupportedMoney: 0, unsupportedCount: 0, unscopedStatementFigure: 0 };
  let replaced = 0;
  let limitationShown = false;

  const out = segments(reply).map((seg) => {
    if (/^\s+$/.test(seg)) return seg;
    let bad = false;
    const attributed = ATTRIBUTED_TO_CUSTOMER_RX.test(seg);
    for (const v of moneyIn(seg)) {
      const c = cents(v);
      if (engine.has(c) || (attributed && user.has(c))) continue;
      if (record.has(c)) {
        if (!STATEMENT_SCOPE_RX.test(seg)) { reasons.unscopedStatementFigure++; bad = true; }
        continue;
      }
      reasons.unsupportedMoney++; bad = true;
    }
    for (const n of countsIn(seg)) {
      if (countSupport.has(n) || (attributed && userCounts.has(n))) continue;
      reasons.unsupportedCount++; bad = true;
    }
    if (!bad) return seg;
    replaced++;
    if (limitationShown) return '';
    limitationShown = true;
    return BYTE_FIGURE_LIMITATION;
  });

  const text = replaced > 0 ? out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim() : reply;
  return { text, replacedSentences: replaced, reasons };
}
