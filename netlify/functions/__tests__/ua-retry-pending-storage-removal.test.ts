/**
 * Owner-approved retry of failed upload-file removals (only files the customer asked to remove).
 * Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../_shared/upload', () => ({ admin: () => ({}) }));
const { runPendingStorageRemoval, isRemovablePath, MAX_ATTEMPTS, BATCH_SIZE } = await import('../retry-pending-storage-removal');

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake DB rows hold arbitrary column values
type Row = Record<string, any>;
const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';

let rows: Row[] = [];
let removedCalls: string[][] = [];
let failRemove = false;
let lastLimit = 0;

function fakeSb() {
  return {
    from: () => {
      const filters: Array<[string, unknown]> = [];
      let op = 'select';
      let payload: Row | null = null;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- chainable stand-in
      const q: any = {
        select: () => q,
        update: (p: Row) => { op = 'update'; payload = p; return q; },
        eq: (k: string, v: unknown) => { filters.push([k, v]); return q; },
        not: () => q,
        limit: (n: number) => { lastLimit = n; return q; },
        then: (res: (v: unknown) => unknown) => {
          const matched = rows.filter((r) => filters.every(([k, v]) => r[k] === v));
          if (op === 'update') { matched.forEach((r) => Object.assign(r, payload)); return Promise.resolve({ data: matched, error: null }).then(res); }
          return Promise.resolve({ data: matched.filter((r) => r.metadata?.pending_storage_removal), error: null }).then(res);
        },
      };
      return q;
    },
    storage: {
      from: () => ({
        remove: async (paths: string[]) => {
          removedCalls.push(paths);
          return failRemove ? { data: null, error: { message: 'simulated outage' } } : { data: paths.map((name) => ({ name })), error: null };
        },
      }),
    },
  };
}

const pendingRow = (id: string, user: string, pending: Row, status = 'discarded'): Row =>
  ({ id, user_id: user, status, metadata: { source: 'upload', pending_storage_removal: pending } });

beforeEach(() => {
  rows = [];
  removedCalls = [];
  failRemove = false;
  lastLimit = 0;
});

describe('retry-pending-storage-removal', () => {
  it('removes the recorded leftover paths and clears the marker, keeping other metadata', async () => {
    rows = [pendingRow('d1', U1, { bucket: 'docs', paths: [`${U1}/d1/a.pdf`, `${U1}/d1/a.pdf.txt`], attempts: 0 })];
    const s = await runPendingStorageRemoval(fakeSb(), new Date('2026-11-28T00:00:00Z'));
    expect(s).toMatchObject({ checked: 1, removed: 1, failed: 0, stuck: 0 });
    expect(removedCalls).toEqual([[`${U1}/d1/a.pdf`, `${U1}/d1/a.pdf.txt`]]);
    expect(rows[0].metadata.pending_storage_removal).toBeUndefined();
    expect(rows[0].metadata.storage_removed_at).toBe('2026-11-28T00:00:00.000Z');
    expect(rows[0].metadata.source).toBe('upload');
  });

  it('a failed retry counts the attempt and keeps the marker; at MAX_ATTEMPTS it is marked stuck', async () => {
    failRemove = true;
    rows = [pendingRow('d1', U1, { bucket: 'docs', paths: [`${U1}/d1/a.pdf`], attempts: MAX_ATTEMPTS - 2 })];
    let s = await runPendingStorageRemoval(fakeSb());
    expect(s).toMatchObject({ failed: 1, stuck: 0 });
    expect(rows[0].metadata.pending_storage_removal.attempts).toBe(MAX_ATTEMPTS - 1);
    s = await runPendingStorageRemoval(fakeSb());
    expect(s).toMatchObject({ failed: 1, stuck: 1 });
    expect(rows[0].metadata.pending_storage_removal).toMatchObject({ stuck: true, stuckReason: 'max_attempts' });
    // a stuck row is not retried again
    removedCalls = [];
    s = await runPendingStorageRemoval(fakeSb());
    expect(removedCalls).toEqual([]);
    expect(s).toMatchObject({ skippedStuck: 1, stuck: 1 });
  });

  it("never removes a path outside the row owner's folder (or with traversal): marked stuck instead", async () => {
    rows = [
      pendingRow('d1', U1, { bucket: 'docs', paths: [`${U2}/d9/victim.pdf`] }),
      pendingRow('d2', U1, { bucket: 'docs', paths: [`${U1}/../${U2}/x.pdf`] }),
      pendingRow('d3', U1, { bucket: 'receipts', paths: [`${U1}/d3/a.pdf`] }),
    ];
    const s = await runPendingStorageRemoval(fakeSb());
    expect(removedCalls).toEqual([]);
    expect(s.stuck).toBe(3);
    expect(rows.every((r) => r.metadata.pending_storage_removal.stuckReason === 'invalid_path')).toBe(true);
  });

  it('only discarded rows are touched; the batch is bounded', async () => {
    rows = [pendingRow('d1', U1, { bucket: 'docs', paths: [`${U1}/d1/a.pdf`] }, 'ready')];
    const s = await runPendingStorageRemoval(fakeSb());
    expect(s.checked).toBe(0);
    expect(removedCalls).toEqual([]);
    expect(lastLimit).toBe(BATCH_SIZE);
  });

  it('accepts the older single-path record shape', async () => {
    rows = [pendingRow('d1', U1, { bucket: 'docs', path: `${U1}/d1/a.pdf` })];
    await runPendingStorageRemoval(fakeSb());
    expect(removedCalls).toEqual([[`${U1}/d1/a.pdf`]]);
  });

  it('isRemovablePath', () => {
    expect(isRemovablePath(`${U1}/d/a.pdf`, U1)).toBe(true);
    expect(isRemovablePath(`${U2}/d/a.pdf`, U1)).toBe(false);
    expect(isRemovablePath(`${U1}//a.pdf`, U1)).toBe(false);
    expect(isRemovablePath(`${U1}/./a.pdf`, U1)).toBe(false);
    expect(isRemovablePath(42, U1)).toBe(false);
  });
});
