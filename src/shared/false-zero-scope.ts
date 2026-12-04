/**
 * P1 (owner GO 2026-12-03): scoped false-zero detection — ONE shared pure module (Prime grounding now; Byte batch 3's
 * specialist evidence check reuses it, never a copy).
 *
 * Root cause (30 Nov live test, proven from staging logs): the legacy detector scanned the WHOLE reply, so a compound
 * answer's TRUE non-money zero ("there are no uncategorized transactions", "no duplicates were found", "no statements
 * are held") flagged the entire reply, and with no retry plan the whole answer was discarded.
 *
 * Scope rule (narrows, never loosens; the full legacy corpus is still caught):
 *  - detection is per SENTENCE;
 *  - a sentence that matches a zero pattern is a money false-zero claim UNLESS it names an operational /
 *    categorisation subject (uncategorized, review, duplicates, held, imported, statements, …) AND names no money
 *    subject (spending, expenses, income, payments, deposits, …);
 *  - subject-less zeros ("There were none.", "You had nothing in that category.") count, because this check only runs
 *    for questions already classified as being about the customer's money (legacy grounding applies) — so a claim
 *    split across sentences ("Let me check your March spending. There were none.") is still caught;
 *  - the reply-level all-zero-amounts rule ("You spent $0.00") is unchanged.
 * Diagnostics are label-only: pattern indexes and sentence ordinals, never text.
 */

/** Zero / none / no-data patterns. Indexes 0–9 are the legacy patterns, unchanged and in order (log stability). */
export const FALSE_ZERO_PATTERNS: readonly RegExp[] = [
  /no recorded (expense|transaction|spending|charge|purchase|payment)/i,
  /no .*(expense|transaction|spending|charge|purchase|payment)s? (found|recorded|in|for|during)/i,
  /zero (expense|transaction|spending|charge|purchase|payment|income)/i,
  /none found/i,
  /no transactions (found|matching|recorded|in|for)/i,
  /didn'?t (find|have|see|record|show) any/i,
  /there (were|are|is) no/i,
  /you (didn'?t|haven'?t|don'?t) (have|spend|pay|buy)/i,
  /no .* were (found|recorded)/i,
  /i (couldn'?t|can'?t|didn'?t) find any/i,
  // P1 A1 (subject-less zeros, for claims split across sentences)
  /\bthere (were|was|are|is) (none|nothing)\b/i,
  /\byou (had|have|spent|paid) nothing\b/i,
  /\bnothing (was )?(found|recorded|spent|came in|went out)\b/i,
];

/** Money subjects: a sentence naming one of these is always a money claim. ("transactions" alone is neutral.) */
const MONEY_SUBJECT_RX = /\$|\b(spend|spending|spent|expenses?|income|earn(ed|ings)?|charges?|purchases?|payments?|paid|deposits?|withdrawals?|inflow|outflow|money|cash|refunds?|transfers?|costs?|bills?|fees?|salary|payroll|revenue)\b/i;

/**
 * Operational / categorisation STATUS subjects: a zero about these is not a money zero, provided the sentence names
 * no money subject ("No transactions need review.", "There are no uncategorized transactions.", "No duplicates").
 */
const OPERATIONAL_SUBJECT_RX = /\b(uncategori[sz]ed|categori[sz]ed|categori[sz]ation|need(s|ing)? (your )?review|to review|for review|in review|review (items?|queue)|flagged|duplicates?|held|on hold|holds?|pending (approval|review)|awaiting (approval|review)|rules?|corrections?|errors?|issues?|warnings?|failed|fail)\b/i;

/**
 * AI Architecture HQ R1: document-type CONTEXT words. They exclude a zero sentence only when it names NEITHER
 * transactions NOR money ("No statements are held.", "None of your uploads failed.") — never "No transactions were
 * found in your March statement.", which is exactly a transaction false zero the legacy detector caught.
 */
const CONTEXT_SUBJECT_RX = /\b(statements?|imports?|imported|documents?|uploads?|uploaded|files?|pages?)\b/i;
const TRANSACTION_RX = /\btransactions?\b/i;

type SentenceKind = 'money' | 'operational' | 'none';
/** What a sentence is about, for the R2 subject-less carry-over. */
function sentenceKind(s: string): SentenceKind {
  if (MONEY_SUBJECT_RX.test(s) || (TRANSACTION_RX.test(s) && !OPERATIONAL_SUBJECT_RX.test(s))) return 'money';
  if (OPERATIONAL_SUBJECT_RX.test(s) || CONTEXT_SUBJECT_RX.test(s)) return 'operational';
  return 'none';
}

/** True when a zero sentence is about an operational status rather than money. */
function isOperationalZero(seg: string, previous: SentenceKind): boolean {
  if (MONEY_SUBJECT_RX.test(seg)) return false;
  if (OPERATIONAL_SUBJECT_RX.test(seg)) return true;                                  // status zero
  if (CONTEXT_SUBJECT_RX.test(seg)) return !TRANSACTION_RX.test(seg);                 // R1: context only without transactions
  if (TRANSACTION_RX.test(seg)) return false;                                         // a transaction zero
  // R2: a subject-less zero ("There were none.") takes its subject from the previous sentence.
  return previous === 'operational';
}

const DOLLAR_AMOUNT_RX = /\$\s?(\d[\d,]*(?:\.\d+)?)/g;

/** Reply-level rule, unchanged from the legacy detector: at least one $ amount and every amount exactly zero. */
export function assertsOnlyZeroAmounts(response: string): boolean {
  const rx = new RegExp(DOLLAR_AMOUNT_RX.source, 'g');
  const amounts: number[] = [];
  for (let m = rx.exec(response); m !== null; m = rx.exec(response)) amounts.push(Number(m[1].replace(/,/g, '')));
  return amounts.length > 0 && amounts.every((a) => a === 0);
}

export type ZeroClaim = { sentence: number; pattern: number };

/** Sentences with their separators kept, so a removal preserves the reply's layout. */
export function splitSentences(text: string): string[] {
  return text.split(/(?<=[.!?])(\s+)|(\n+)/).filter((s) => s !== undefined && s !== '');
}
const isSeparator = (s: string) => /^\s+$/.test(s);

/** The money false-zero claims in a reply: sentence ordinal (0-based, separators skipped) and pattern index. */
export function findZeroClaims(response: string): ZeroClaim[] {
  if (!response) return [];
  const claims: ZeroClaim[] = [];
  let ordinal = -1;
  let previous: SentenceKind = 'none';
  for (const seg of splitSentences(response)) {
    if (isSeparator(seg)) continue;
    ordinal++;
    const pattern = FALSE_ZERO_PATTERNS.findIndex((p) => p.test(seg));
    if (pattern >= 0 && !isOperationalZero(seg, previous)) claims.push({ sentence: ordinal, pattern });
    const kind = sentenceKind(seg);
    if (kind !== 'none') previous = kind; // a subject-less sentence keeps the subject in force
  }
  return claims;
}

/** Scoped detector used by validateGroundedAnswer. */
export function detectsScopedFalseZero(response: string): boolean {
  if (!response) return false;
  return assertsOnlyZeroAmounts(response) || findZeroClaims(response).length > 0;
}

/** P1-b: the one honest limitation that replaces removed money false-zero sentence(s). */
export const ZERO_CLAIM_LIMITATION =
  "I couldn't confirm that total from your records, so I've left it out — I can check it again if you'd like.";

/** A conclusion that only follows from the removed zero claim (A2). */
const DEPENDENT_CONCLUSION_RX = /^\s*(so|therefore|thus|that means|which means|this means|in other words|overall|as a result)\b|\bnothing to worry about\b|\b(low|minimal|light|no|little) (spending|expenses?|activity|outflow)\b|\bkept (your )?spending (low|down)\b/i;

export type ZeroRemoval = {
  text: string;
  /** Sentence ordinals removed (claims plus dependent conclusions). */
  removed: number[];
  claims: ZeroClaim[];
  /** True when something other than the limitation is left (a partial answer is worth keeping). */
  keptContent: boolean;
};

/**
 * P1-b: remove each money false-zero sentence and any dependent conclusion right after it; put ONE honest
 * limitation where the first removed sentence was; keep everything else (independently supported content).
 */
export function removeZeroClaims(response: string, limitation: string): ZeroRemoval {
  const claims = findZeroClaims(response);
  if (claims.length === 0) return { text: response, removed: [], claims, keptContent: true };
  const claimSet = new Set(claims.map((c) => c.sentence));
  const segs = splitSentences(response);
  const out: string[] = [];
  const removed: number[] = [];
  let ordinal = -1;
  let previousRemoved = false;
  let limitationPlaced = false;
  let keptContent = false;
  for (const seg of segs) {
    if (isSeparator(seg)) { out.push(seg); continue; }
    ordinal++;
    const drop = claimSet.has(ordinal) || (previousRemoved && DEPENDENT_CONCLUSION_RX.test(seg));
    if (drop) {
      removed.push(ordinal);
      if (!limitationPlaced) { out.push(limitation); limitationPlaced = true; }
      previousRemoved = true;
      continue;
    }
    previousRemoved = false;
    if (/[A-Za-z0-9]/.test(seg)) keptContent = true;
    out.push(seg);
  }
  const text = out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/ {2,}/g, ' ').trim();
  return { text, removed, claims, keptContent };
}
