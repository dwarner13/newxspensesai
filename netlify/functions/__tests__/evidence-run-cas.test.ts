/**
 * Authoritative reading-run compare-and-set (Prime HQ + AI Architecture HQ checklist, 2026-11-28; plan 8.14):
 * concurrent readings can never restore an older authorized reading over a newer one.
 * The fake enforces what Postgres enforces for document_evidence_runs: a primary key on document_id (INSERT
 * conflict → 23505) and a conditional UPDATE that returns the rows it changed. Synthetic ids only.
 */
import { describe, it, expect, beforeAll } from 'vitest';

beforeAll(() => { process.env.INTERNAL_JOB_SIGNING_SECRET = 'synthetic-test-signing-secret-0123456789abcdef'; });

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose rows for a stand-in
type Row = Record<string, any>;
const DOC = 'dddddddd-0000-4000-8000-000000000001';
const USER = '11111111-1111-4111-8111-111111111111';
const FULL = { pagesTotal: 1, pagesRead: 1, incomplete: false, reason: 'all_pages_read' };

function makeDb() {
  const runs: Row[] = [];
  const from = (table: string) => {
    if (table !== 'document_evidence_runs') throw new Error(`unexpected table ${table}`);
    const filters: Array<[string, unknown]> = [];
    let op: 'select' | 'insert' | 'update' = 'select';
    let payload: Row = {};
    const match = () => runs.filter((r) => filters.every(([k, v]) => r[k] === v));
    const run = () => {
      if (op === 'insert') {
        if (runs.some((r) => r.document_id === payload.document_id)) return { data: null, error: { code: '23505', message: 'duplicate key' } };
        runs.push({ ...payload });
        return { data: [payload], error: null };
      }
      if (op === 'update') { const rows = match(); rows.forEach((r) => Object.assign(r, payload)); return { data: rows.map((r) => ({ document_id: r.document_id })), error: null }; }
      return { data: match().map((r) => ({ ...r })), error: null };
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- chainable stand-in
    const q: any = {
      select: () => q,
      insert: (p: Row) => { op = 'insert'; payload = p; return q; },
      update: (p: Row) => { op = 'update'; payload = p; return q; },
      upsert: () => { throw new Error('never an upsert'); },
      eq: (k: string, v: unknown) => { filters.push([k, v]); return q; },
      maybeSingle: async () => { const r = run(); return { data: (r.data as Row[] | null)?.[0] ?? null, error: r.error }; },
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
    };
    return q;
  };
  return { sb: { from }, runs };
}

const lib = await import('../_shared/importReadiness');
const seal = (runId: string) => lib.signDocumentEvidence(DOC, USER, 'text', FULL, runId)!;

describe('authoritative run compare-and-set: an older reading never replaces a newer one', () => {
  it('B (newer) completes, then A (started earlier, same empty baseline) tries to record → superseded; B stays', async () => {
    const { sb, runs } = makeDb();
    const baseA = await lib.readRunBaseline(sb, DOC, USER); // A starts first
    const baseB = await lib.readRunBaseline(sb, DOC, USER); // B starts later
    expect(await lib.recordAuthoritativeRun(sb, DOC, USER, seal('job:B'), baseB)).toBe('recorded');
    expect(await lib.recordAuthoritativeRun(sb, DOC, USER, seal('job:A'), baseA)).toBe('superseded');
    expect(runs).toHaveLength(1);
    expect(runs[0].run_id).toBe('job:B');
    expect(await lib.authoritativeRunIs(sb, DOC, USER, 'job:A')).toBe(false); // A must not write its document
  });

  it('two runs from the SAME previous run: exactly one wins, the other is superseded', async () => {
    const { sb, runs } = makeDb();
    expect(await lib.recordAuthoritativeRun(sb, DOC, USER, seal('job:1'), await lib.readRunBaseline(sb, DOC, USER))).toBe('recorded');
    const b1 = await lib.readRunBaseline(sb, DOC, USER);
    const b2 = await lib.readRunBaseline(sb, DOC, USER);
    const results = await Promise.all([
      lib.recordAuthoritativeRun(sb, DOC, USER, seal('job:2a'), b1),
      lib.recordAuthoritativeRun(sb, DOC, USER, seal('job:2b'), b2),
    ]);
    expect(results.sort()).toEqual(['recorded', 'superseded']);
    expect(runs).toHaveLength(1);
    expect(['job:2a', 'job:2b']).toContain(runs[0].run_id);
  });

  it('two first reads (both from none): one INSERT wins, the other gets the key conflict → superseded', async () => {
    const { sb, runs } = makeDb();
    const [x, y] = [await lib.readRunBaseline(sb, DOC, USER), await lib.readRunBaseline(sb, DOC, USER)];
    const r = await Promise.all([lib.recordAuthoritativeRun(sb, DOC, USER, seal('job:X'), x), lib.recordAuthoritativeRun(sb, DOC, USER, seal('job:Y'), y)]);
    expect(r.sort()).toEqual(['recorded', 'superseded']);
    expect(runs).toHaveLength(1);
  });

  it('a retry / recovery / re-read that STARTED after B was recorded is legitimately the newest', async () => {
    const { sb, runs } = makeDb();
    await lib.recordAuthoritativeRun(sb, DOC, USER, seal('job:B'), await lib.readRunBaseline(sb, DOC, USER));
    const later = await lib.readRunBaseline(sb, DOC, USER);
    expect(later).toEqual({ ok: true, prevRunId: 'job:B' });
    expect(await lib.recordAuthoritativeRun(sb, DOC, USER, seal('job:C'), later)).toBe('recorded');
    expect(runs[0].run_id).toBe('job:C');
    // … and the older B can no longer come back with its own (now stale) baseline.
    expect(await lib.recordAuthoritativeRun(sb, DOC, USER, seal('job:B2'), { ok: true, prevRunId: null })).toBe('superseded');
  });

  it('record, then a newer run replaces it before the document write → the stale run stops (or, if it wrote, record ≠ document → held)', async () => {
    const { sb } = makeDb();
    const sA = seal('job:A');
    await lib.recordAuthoritativeRun(sb, DOC, USER, sA, await lib.readRunBaseline(sb, DOC, USER));
    await lib.recordAuthoritativeRun(sb, DOC, USER, seal('job:B'), await lib.readRunBaseline(sb, DOC, USER));
    expect(await lib.authoritativeRunIs(sb, DOC, USER, 'job:A')).toBe(false);
    const rec = (await sb.from('document_evidence_runs').select('*').eq('document_id', DOC).maybeSingle()).data;
    expect(lib.documentSealValid(DOC, USER, lib.withAuthoritativeRun({ pageCoverage: FULL, docSeal: sA }, rec))).toBe(false);
  });

  it('never an upsert; no seal or an unreadable baseline → nothing recorded (the import holds)', async () => {
    const { sb, runs } = makeDb();
    expect(await lib.recordAuthoritativeRun(sb, DOC, USER, null, { ok: true, prevRunId: null })).toBe('no_seal');
    expect(await lib.recordAuthoritativeRun(sb, DOC, USER, seal('job:Z'), { ok: false })).toBe('baseline_unavailable');
    expect(runs).toHaveLength(0);
  });
});
