/**
 * Owner GO (direct to UI/UX, 2026-11-28): the shared approval card. Everything it says comes from the
 * server or the shared vocabularies; approval is one explicit customer action.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { CARD_TEXT, subtitleOf } from '../StatementApprovalCard';
import { containsBannedVerificationWord, CORRECTION_TEXT, REREAD_TEXT } from '@/shared/verificationWording';
import { suggestionLines } from '../CorrectionPanel';
import { holdSentence, HOLD_CODES, HOLD_ACTION_LABELS } from '@/shared/importHoldSentences';
import { CONFIRMATION_LABELS } from '@/shared/verificationWording';
import { displayableSecondReading } from '@/lib/importApproval';
import { rereadStatement } from '@/lib/importApproval';

const LIMITED_VERIFICATION_ACK = "I understand Byte couldn't check each transaction against independent statement evidence, so this statement's checks are limited";
const card = fs.readFileSync(path.resolve(__dirname, '../StatementApprovalCard.tsx'), 'utf8');
const panel = fs.readFileSync(path.resolve(__dirname, '../CorrectionPanel.tsx'), 'utf8');

describe('approval card wording', () => {
  it('contains no banned verification words', () => {
    const texts = Object.values(CARD_TEXT).map(v => (typeof v === 'function' ? v(3) : v));
    for (const t of texts) expect(containsBannedVerificationWord(t)).toBe(false);
  });
  it('takes the verification headline from the shared vocabulary, from the server state', () => {
    expect(card).toMatch(/verificationHeadline\(\{ state: readiness\.state, verification: readiness\.verification \}\)/);
  });
  it('shows a hold only as served (no code mapping, no own hold copy)', () => {
    expect(card).toMatch(/shownHold\.sentence/);
    expect(card).not.toMatch(/pages_not_read|currency_not_supported|evidence_unverified/);
  });
  it('the fallback upload-again label is the exported server label', () => {
    const served = HOLD_CODES.map(c => holdSentence(c, null, { originalWithinRetention: false })).find(h => h.action === 'upload_again');
    expect(served?.actionLabel).toBe(HOLD_ACTION_LABELS.upload_again);
    expect(card).toContain('{HOLD_ACTION_LABELS.upload_again}</button>');
    expect(card).not.toContain('>Upload this statement again</button>');
  });
  it('approves only on an explicit click, then commits; never retries the approval itself', () => {
    expect(card).toMatch(/onClick=\{\(\) => \{ void approve\(\); \}\}/);
    expect((card.match(/approveStatement\(/g) || []).length).toBe(1);
    expect(card).toMatch(/if \(a\.kind === "approved"\) \{ await commit\(\); return; \}/);
  });
  it('Approve only when the server says approvable === true (missing counts as false)', () => {
    expect(card).toMatch(/const serverAllows = readiness\.approvable === true;/);
    expect(card).toMatch(/const canApprove = !held && !imported && serverAllows/);
  });
  it('a not-approvable reason is shown only through the shared holdSentence function', () => {
    expect(card).toMatch(/holdSentence\(readiness\.notApprovableReason, null, \{ originalWithinRetention \}\)/);
    expect(holdSentence('same_source_test_only', null, { originalWithinRetention: false }).sentence).toMatch(/nothing is added/);
  });
  it('a limited statement sends exactly the server\'s required confirmations, each ticked by the customer', () => {
    expect(card).toMatch(/acknowledgement: \{ kind: "limited_verification" as const, confirms: required \}/);
    expect(card).toMatch(/required\.length > 0 && confirmable && allConfirmed/);
    expect(CONFIRMATION_LABELS.transactions_reviewed).toBe("I've looked over these transactions");
  });
  it('an unknown confirmation code means no Approve (fails closed)', () => {
    expect(card).toMatch(/const confirmable = required\.every\(c => labelFor\(c\)\);/);
  });
  it('the limited-verification acknowledgement is its own checkbox, worded from the shared vocabulary', () => {
    expect(card).toMatch(/CONFIRMATIONS_NEEDING_DETAIL\.includes\(code\) && !detailFor\(code\) \? undefined : CONFIRMATION_LABELS\[code\]/);
    expect(card).toMatch(/spreadsheetConfirmationDetail\(code, readiness\.evidence\.spreadsheet \?\? null,/);
    expect(card).toMatch(/\{detailFor\(c\)\?\.map\(\(line, i\) => \(/);
    expect(CONFIRMATION_LABELS.limited_verification_confirmed).toBe(LIMITED_VERIFICATION_ACK);
  });
  it('a failed transaction check is never limited: it is held, with no Approve (owner via Prime HQ)', () => {
    expect(card).toMatch(/const held = readiness\.state === "held" \|\| \(readiness\.state === "limited" && e4Failed\);/);
    expect(card).toMatch(/const limited = readiness\.state === "limited" && !e4Failed;/);
    expect(card).toMatch(/const canApprove = !held && !imported/);
  });
  it('a limited statement shows its served sentence, not the generic limited lines (c2d97c8e)', () => {
    expect(card).toMatch(/const limitedHold = limited \? hold : null;/);
    expect(card).toMatch(/\{limitedHold && <div[^>]*>\{limitedHold\.sentence\}<\/div>\}/);
    expect(card).toMatch(/\{limited && !limitedHold && <div>\{LIMITED_VERIFICATION\.noPrintedTotals\}<\/div>\}/);
    expect(card).toMatch(/\{!limitedHold && <div style=\{\{ fontWeight: 600, color: T\.text \}\}>\{headline\}<\/div>\}/);
    expect(holdSentence('transaction_check_unavailable', null, { originalWithinRetention: false }).sentence)
      .toMatch(/^The totals match your statement's printed totals, but Byte couldn't check the individual transactions/);
  });
  it('a limited card shows an unavailable transaction check prominently', () => {
    expect(card).toMatch(/\{limited && !limitedHold && readiness\.evidence\.transactionMatch && readiness\.evidence\.transactionMatch\.current !== "pass" && \(/);
  });
  it('uses the shared confirmation labels, not its own copy', () => {
    expect(card).toMatch(/import \{ holdSentence, HOLD_ACTION_LABELS \} from "@\/shared\/importHoldSentences";/);
    expect(card).toMatch(/currencyLine, CONFIRMATION_LABELS,/);
    expect(card).not.toMatch(/export const CONFIRMATION_LABELS/);
  });
  it('the transaction-level line only for a passed E4 where every row matched', () => {
    const r = (m: unknown) => ({ evidence: { transactionMatch: m } }) as never;
    expect(displayableSecondReading(r({ rows: 84, matched: 84, current: 'pass' }))).toEqual({ matched: 84, total: 84 });
    expect(displayableSecondReading(r({ rows: 84, matched: 80, current: 'pass' }))).toBeNull();
    expect(displayableSecondReading(r({ rows: 84, matched: 84, current: 'fail' }))).toBeNull();
    expect(displayableSecondReading(r({ rows: 84, matched: 84, current: 'unavailable' }))).toBeNull();
    expect(displayableSecondReading(r(null))).toBeNull();
    expect(card).toMatch(/secondReadingLine\(displayableSecondReading\(readiness\)\)/);
  });
  it('failed or unavailable transaction checks are explained when the statement is not ready (owner 2026-11-28)', () => {
    expect(card).toMatch(/const readyToApprove = readiness\.state === "ready" && readiness\.approvable === true;/);
    expect(card).toMatch(/: transactionCheckLine\(readiness\.evidence\.transactionMatch \?\? null\)/);
  });
  it('shows whether the currency was read from the statement or assumed', () => {
    expect(card).toMatch(/currencyLine\(readiness\.evidence\.currency\)/);
  });
  it('E5: the correction panel mounts only for a re-read hold with a REAL served recovery action', () => {
    expect(card).toMatch(/const CORRECTION_HOLDS: readonly string\[\] = \["rows_not_found_in_statement_text", "rows_corrected_from_text"\];/);
    expect(card).toMatch(/\(shownHold\.action === "reread" \|\| shownHold\.action === "retry" \|\| \(shownHold\.action === "upload_again" && !!onUploadAgain\)\)/);
    expect(card).toMatch(/const showCorrections = servedRecovery && suggestions\.length > 0 && !!token;/);
    expect(card).toMatch(/\{showCorrections && \(\s*<CorrectionPanel/);
  });
  it('E5: each choice is one explicit tap, sent with the shown evaluation, then the served state', () => {
    expect((card.match(/applySuggestion\(/g) || []).length).toBe(1);
    expect(card).toMatch(/applySuggestion\(\{ importId, suggestionId, decision, evaluationId: readiness\.evaluationId \}, token\)/);
    expect(card).toMatch(/await refresh\(\);\n    setChoosing\(false\);/);
    expect(panel.replace(/\/\*[\s\S]*?\*\//g, '')).not.toMatch(/accept.?all|apply.?all/i);
  });
  it('E5: re-read warning before the tap once a change was accepted; count only as served', () => {
    expect(card).toMatch(/shownHold\?\.action === "reread" && suggestions\.some\(s => s\.decision === "accept"\) && \(/);
    expect(card).toMatch(/rereadsLeft != null && \(/);
    expect(card).toMatch(/setRereadsLeft\(Number\.isInteger\(r\.item\.rereadsRemaining\)/);
  });
  it('E5: suggestion wording is the approved Option 1 text, from served values only', () => {
    const money = (n: number) => `$${n.toFixed(2)}`;
    const base = { id: 'c'.repeat(32), decision: null, row: { date: 'Oct 14', description: 'COSTCO WHOLESALE #59', amount: 88.4 } };
    expect(suggestionLines({ ...base, kind: 'amount', statementValue: 88.4, byteValue: 84.8 }, money))
      .toEqual({ title: 'The statement shows $88.40 here', sub: 'Byte read $84.80' });
    expect(suggestionLines({ ...base, kind: 'missing_row', statementValue: 88.4, byteValue: null }, money))
      .toEqual({ title: "The statement shows a transaction Byte didn't read", sub: 'Oct 14 \u00b7 COSTCO WHOLESALE #59 \u00b7 $88.40' });
    // undecided without Byte's value: changed underneath (stale) -> hidden until the next served state
    expect(suggestionLines({ ...base, kind: 'amount', statementValue: 88.4, byteValue: null }, money)).toBeNull();
    // accepted without Byte's value: still shown, decided, approved wording only
    expect(suggestionLines({ ...base, decision: 'accept', kind: 'amount', statementValue: 88.4, byteValue: null, row: { date: null, description: '', amount: null } }, money))
      .toEqual({ title: 'The statement shows $88.40 here', sub: null });
    expect(CORRECTION_TEXT.heading(1)).toBe('Byte noticed 1 difference with the statement text');
    expect(CORRECTION_TEXT.heading(3)).toBe('Byte noticed 3 differences with the statement text');
    for (const v of Object.values(CORRECTION_TEXT)) expect(containsBannedVerificationWord(typeof v === 'function' ? v(2 as never) : v)).toBe(false);
    for (const v of Object.values(REREAD_TEXT)) expect(containsBannedVerificationWord(typeof v === 'function' ? v(2) : v)).toBe(false);
    expect(REREAD_TEXT.remaining(2)).toBe('2 of 3 re-reads left today');
  });
  it('the date line comes only from the served dateBasis', () => {
    expect(card).toMatch(/dateBasisLine\(dateBasis\),/);
    expect(card).toMatch(/dateBasis: typeof r\.item\.dateBasis === "string" \? r\.item\.dateBasis : null,/);
  });
  it('card titles come from the server', () => {
    expect(subtitleOf({ institution: 'RBC', accountLast4: '4821', period: { start: '2026-09-27', end: '2026-10-26' } }))
      .toBe('RBC ••4821 · Sep 27, 2026 – Oct 26, 2026');
    expect(subtitleOf({})).toBeNull();
    expect(card).toMatch(/title=\{item\.title \|\| props\.title\}/);
  });
  it('held statements never show Approve', () => {
    expect(card).toMatch(/const canApprove = !held && !imported/);
  });
  it('follows Tag at most MAX_TAG_FOLLOW_UPS times, then the plan\'s line', () => {
    expect(card).toMatch(/for \(let i = 0; i < MAX_TAG_FOLLOW_UPS; i\+\+\)/);
    expect(CARD_TEXT.tagStillCategorizing).toBe('Tag is still categorizing; this continues next time you open the statement');
  });
  it('totals only when served complete with every page read', () => {
    expect(card).toMatch(/const totals = displayableStagedTotals\(readiness\);/);
  });
});

describe('re-read client', () => {
  afterEach(() => vi.unstubAllGlobals());
  const respond = (status: number, body: unknown) =>
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));
  it('maps every server answer', async () => {
    respond(202, { ok: true, started: true });
    expect((await rereadStatement('i1', 't')).kind).toBe('started');
    respond(410, { error: 'original_expired', action: 'upload_again', message: 'The original is no longer stored.' });
    expect(await rereadStatement('i1', 't')).toEqual({ kind: 'upload_again', message: 'The original is no longer stored.' });
    respond(429, { error: 'reread_limit', limit: 3, message: 'Limit reached.' });
    expect((await rereadStatement('i1', 't')).kind).toBe('limit');
    respond(409, { error: 'reread_in_progress' });
    expect((await rereadStatement('i1', 't')).kind).toBe('in_progress');
    respond(409, { error: 'reread_not_needed' });
    expect((await rereadStatement('i1', 't')).kind).toBe('not_needed');
    respond(503, { retryable: true });
    expect(await rereadStatement('i1', 't')).toEqual({ kind: 'unavailable', retryable: true });
  });
});
