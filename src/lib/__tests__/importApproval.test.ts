import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  getReadiness, listWaiting, approveStatement, commitApproved, tagFollowUp, displayableStagedTotals, tagFinished,
  applySuggestion, rereadStatement,
  type ImportReadiness,
} from '../importApproval';

const readiness = (over: Partial<ImportReadiness> = {}, evidence: Partial<ImportReadiness['evidence']> = {}): ImportReadiness => ({
  state: 'ready', verification: 'independent', reason: 'reconciled',
  evidence: {
    pages: { read: 6, total: 6 }, stagedRowCount: 84, printedTotalsComparison: 'agree', decidedBy: null, method: null,
    periodCheck: 'passed (printed period)', currency: { code: 'CAD', basis: 'printed' }, held: null,
    stagedTotals: { deposits: { amount: 2140, cents: 214000 }, withdrawals: { amount: 3862.47, cents: 386247 }, complete: true },
    ...evidence,
  },
  rowsFingerprint: 'a'.repeat(64), evaluationId: 'b'.repeat(64), version: 'import-readiness/v1', ...over,
});

const respond = (status: number, body: unknown) =>
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));

afterEach(() => vi.unstubAllGlobals());

describe('staged totals shown only when served complete and every page read', () => {
  it('shows them when complete', () => expect(displayableStagedTotals(readiness())).not.toBeNull());
  it('hides them when the staged read is incomplete', () => {
    expect(displayableStagedTotals(readiness({}, { stagedTotals: { deposits: { amount: 1, cents: 100 }, withdrawals: { amount: 1, cents: 100 }, complete: false } }))).toBeNull();
  });
  it('hides them when pages are incomplete or unknown', () => {
    expect(displayableStagedTotals(readiness({}, { pages: { read: 5, total: 6 } }))).toBeNull();
    expect(displayableStagedTotals(readiness({}, { pages: { read: null, total: null } }))).toBeNull();
  });
  it('hides them when not served', () => expect(displayableStagedTotals(readiness({}, { stagedTotals: null }))).toBeNull());
});

describe('import-readiness', () => {
  it('reads one statement', async () => {
    respond(200, { ok: true, item: { importId: 'i1', status: 'parsed', readiness: readiness(), approvedCurrent: false } });
    const r = await getReadiness('i1', 't');
    expect(r.kind).toBe('ok');
  });
  it('404 is not found; other failures are unavailable', async () => {
    respond(404, { ok: false, error: 'not_found' });
    expect((await getReadiness('i1', 't')).kind).toBe('not_found');
    respond(503, { ok: false, error: 'readiness_unavailable' });
    expect((await getReadiness('i1', 't')).kind).toBe('unavailable');
  });
  it('lists waiting statements and drops ones that could not be evaluated', async () => {
    respond(200, { ok: true, items: [{ importId: 'a', status: 'parsed', readiness: readiness(), approvedCurrent: false }, { importId: 'b', error: 'unavailable' }] });
    const r = await listWaiting('t');
    expect(r.kind === 'ok' && r.items.map(i => i.importId)).toEqual(['a']);
  });
});

describe('approve-statement', () => {
  const args = { importId: 'i1', evaluationId: 'b'.repeat(64), rowsFingerprint: 'a'.repeat(64) };
  it('maps every server answer', async () => {
    respond(200, { ok: true, approved: true, kind: 'verified_independent' });
    expect((await approveStatement(args, 't')).kind).toBe('approved');
    respond(200, { ok: true, error: 'already_committed' });
    expect((await approveStatement(args, 't')).kind).toBe('already_committed');
    respond(409, { ok: false, error: 'approval_stale', readiness: readiness() });
    expect((await approveStatement(args, 't')).kind).toBe('stale');
    respond(409, { ok: false, error: 'not_approvable' });
    expect((await approveStatement(args, 't')).kind).toBe('not_approvable');
    respond(503, { ok: false, error: 'approval_check_unavailable', retryable: true });
    expect(await approveStatement(args, 't')).toEqual({ kind: 'unavailable', retryable: true });
    respond(409, { ok: false, error: 'confirmations_required', confirms: ['transactions_reviewed', 'currency_confirmed'] });
    expect(await approveStatement(args, 't')).toEqual({ kind: 'confirmations_required', confirms: ['transactions_reviewed', 'currency_confirmed'] });
  });
  it('sends only what the card showed, with the sign-in token', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ ok: true, approved: true }), { status: 200 }));
    vi.stubGlobal('fetch', f);
    await approveStatement({ ...args, acknowledgement: { kind: 'limited_verification', confirms: ['transactions_reviewed'] } }, 'tok');
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/.netlify/functions/approve-statement');
    expect(JSON.parse(String(init.body))).toEqual({ ...args, acknowledgement: { kind: 'limited_verification', confirms: ['transactions_reviewed'] } });
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });
});

describe('commit-import', () => {
  it('maps every server answer', async () => {
    respond(200, { ok: true, insertedCount: 84, postCommit: { tag: { status: 'finished' } } });
    const c = await commitApproved('i1', 't');
    expect(c.kind === 'committed' && c.insertedCount).toBe(84);
    respond(200, { ok: true, error: 'already_committed', postCommit: null });
    expect((await commitApproved('i1', 't')).kind).toBe('already_committed');
    respond(409, { ok: false, error: 'approval_required' });
    expect((await commitApproved('i1', 't')).kind).toBe('approval_required');
    respond(409, { ok: false, error: 'approval_stale' });
    expect((await commitApproved('i1', 't')).kind).toBe('stale');
    respond(422, { ok: false, error: 'evidence_unverified' });
    expect(await commitApproved('i1', 't')).toEqual({ kind: 'held', code: 'evidence_unverified', readiness: undefined });
  });
});

describe('apply-reread-suggestion (E5)', () => {
  const args = { importId: 'imp-1', suggestionId: 'c'.repeat(32), decision: 'accept' as const, evaluationId: 'b'.repeat(64) };
  it('sends only the suggestion id, the choice and the evaluation the card showed', async () => {
    respond(200, { ok: true, decision: 'accept', importId: 'imp-1', readiness: readiness() });
    await applySuggestion(args, 'tok');
    const [url, init] = (fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0];
    expect(url).toBe('/.netlify/functions/apply-reread-suggestion');
    expect(JSON.parse(String(init.body))).toEqual(args);
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });
  it('maps every served outcome', async () => {
    respond(200, { ok: true, decision: 'keep', importId: 'imp-1' });
    expect(await applySuggestion(args, 't')).toEqual({ kind: 'applied', readiness: null });
    respond(409, { ok: false, error: 'suggestion_stale', readiness: readiness() });
    expect((await applySuggestion(args, 't')).kind).toBe('stale');
    respond(409, { ok: false, error: 'already_decided' });
    expect((await applySuggestion(args, 't')).kind).toBe('stale');
    respond(409, { ok: false, error: 'already_committed' });
    expect(await applySuggestion(args, 't')).toEqual({ kind: 'already_committed' });
    respond(503, { ok: false, error: 'suggestion_not_applied', retryable: true });
    expect(await applySuggestion(args, 't')).toEqual({ kind: 'unavailable', retryable: true });
  });
  it('re-read results carry the served remaining count', async () => {
    respond(202, { started: true, rereadsRemaining: 2 });
    expect(await rereadStatement('imp-1', 't')).toEqual({ kind: 'started', rereadsRemaining: 2 });
    respond(429, { error: 'reread_limit', message: 'm', rereadsRemaining: 0 });
    expect(await rereadStatement('imp-1', 't')).toEqual({ kind: 'limit', message: 'm', rereadsRemaining: 0 });
  });
});

describe('Tag follow-up', () => {
  it('finished only when the server recorded it', () => {
    expect(tagFinished({ tag: { status: 'finished' } })).toBe(true);
    expect(tagFinished({ tag: { status: 'pending' } })).toBe(false);
    expect(tagFinished(null)).toBe(false);
  });
  it('a pass counts as complete only for ok && complete', async () => {
    respond(200, { ok: true, complete: true });
    expect(await tagFollowUp('i1', 't')).toBe(true);
    respond(200, { ok: true, complete: false });
    expect(await tagFollowUp('i1', 't')).toBe(false);
  });
});
