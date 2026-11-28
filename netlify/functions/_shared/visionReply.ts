/**
 * Claude Vision reply → validated extraction (SERVER-ONLY, pure).
 *
 * Owner "BYTE LIVE BENCHMARK ACCEPTANCE" (2026-11-28), Batch 1: "Robust structured JSON response parsing.
 * Strict schema validation. Reject ambiguous or incomplete responses."
 *
 * The live benchmark (candidate d730c954) found that for a statement with no printed totals, Claude
 * wrote its working-out in prose BEFORE the JSON. The old parser only removed code fences, so the
 * whole, otherwise correct, extraction was discarded as 'unreadable_response'.
 *
 * Rules:
 *  - A clean JSON reply (optionally fenced) is used as is.
 *  - Otherwise every balanced top-level {...} object in the reply is found (string- and
 *    escape-aware). Exactly ONE object with a `transactions` array is accepted, and recorded as
 *    'recovered_from_prose'. None → 'unreadable_response'. More than one → 'ambiguous_response'
 *    (we never choose between two candidate answers).
 *  - The chosen object must pass the schema. One invalid transaction rejects the whole reply
 *    ('schema_invalid'), so a partial reply is never imported as if complete:
 *      transactions: array; each has date YYYY-MM-DD (a real calendar date), a finite numeric amount,
 *      and a string merchant (it may be empty); `account` is a string or null when present.
 *      accounts (optional): array of objects with a string accountName.
 *      statementSummary fields (top level or per account), when present: finite number or null.
 *  - The model's numbers are never changed here.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- the model reply is loose JSON until validated here */
export type VisionReplyFailure = 'unreadable_response' | 'ambiguous_response' | 'no_transactions_array' | 'schema_invalid';
export type VisionReplyParse =
  | { ok: true; result: any; parseNote: 'clean' | 'recovered_from_prose' }
  | { ok: false; failure: VisionReplyFailure; detail?: string };

/** Balanced top-level JSON object substrings, in order (ignores braces inside strings). */
export function topLevelJsonObjects(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') { if (depth > 0) inString = true; continue; }
    if (c === '{') { if (depth === 0) start = i; depth += 1; }
    else if (c === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) { out.push(text.slice(start, i + 1)); start = -1; }
    }
  }
  return out;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
function isRealDate(s: unknown): boolean {
  if (typeof s !== 'string') return false;
  const m = s.match(DATE_RE);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}
const finiteOrNull = (v: unknown) => v === null || v === undefined || (typeof v === 'number' && Number.isFinite(v));
const SUMMARY_FIELDS = ['totalDeducted', 'totalAdded', 'openingBalance', 'closingBalance'] as const;

function summaryOk(s: unknown): boolean {
  if (s === null || s === undefined) return true;
  if (typeof s !== 'object' || Array.isArray(s)) return false;
  return SUMMARY_FIELDS.every((k) => finiteOrNull((s as Record<string, unknown>)[k]));
}

/** Strict schema check; returns the first problem, or null when valid. */
export function visionSchemaProblem(r: any): string | null {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return 'not an object';
  if (!Array.isArray(r.transactions)) return 'transactions is not an array';
  for (let i = 0; i < r.transactions.length; i++) {
    const t = r.transactions[i];
    if (!t || typeof t !== 'object') return `transaction ${i}: not an object`;
    if (!isRealDate(t.date)) return `transaction ${i}: date missing or invalid`;
    if (typeof t.amount !== 'number' || !Number.isFinite(t.amount)) return `transaction ${i}: amount missing or not a number`;
    if (typeof t.merchant !== 'string') return `transaction ${i}: merchant missing`;
    if (t.account !== undefined && t.account !== null && typeof t.account !== 'string') return `transaction ${i}: account invalid`;
  }
  if (r.accounts !== undefined && r.accounts !== null) {
    if (!Array.isArray(r.accounts)) return 'accounts is not an array';
    for (let i = 0; i < r.accounts.length; i++) {
      const a = r.accounts[i];
      if (!a || typeof a !== 'object' || typeof a.accountName !== 'string') return `account ${i}: accountName missing`;
      if (!summaryOk(a.statementSummary)) return `account ${i}: statementSummary invalid`;
    }
  }
  if (!summaryOk(r.statementSummary)) return 'statementSummary invalid';
  return null;
}

export function parseClaudeVisionReply(raw: string): VisionReplyParse {
  const text = String(raw ?? '');
  const fenced = text.replace(/^```[\w]*\n?/m, '').replace(/```$/m, '').trim();
  let candidate: any = null;
  let parseNote: 'clean' | 'recovered_from_prose' = 'clean';
  try {
    candidate = JSON.parse(fenced);
  } catch {
    const objects = topLevelJsonObjects(text)
      .map((s) => { try { return JSON.parse(s); } catch { return null; } })
      .filter((o) => o && typeof o === 'object' && !Array.isArray(o) && Array.isArray(o.transactions));
    if (objects.length === 0) return { ok: false, failure: 'unreadable_response' };
    if (objects.length > 1) return { ok: false, failure: 'ambiguous_response', detail: `${objects.length} candidate objects` };
    candidate = objects[0];
    parseNote = 'recovered_from_prose';
  }
  if (!candidate || typeof candidate !== 'object' || !Array.isArray(candidate.transactions)) {
    return { ok: false, failure: 'no_transactions_array' };
  }
  const problem = visionSchemaProblem(candidate);
  if (problem) return { ok: false, failure: 'schema_invalid', detail: problem };
  return { ok: true, result: candidate, parseNote };
}
