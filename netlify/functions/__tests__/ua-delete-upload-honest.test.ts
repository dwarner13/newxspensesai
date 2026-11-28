/**
 * U-A (correct success and failure states): "Remove this upload and try again" (delete-upload).
 *
 * Before: a failed storage removal was logged but reported as a clean success, and storage_path was
 * cleared anyway, leaving the original file in storage with nothing pointing to it.
 * Now:
 * - the response says what happened to the original file (removed / removal_failed / not_stored);
 * - a leftover file is tracked in metadata.pending_storage_removal;
 * - storage_path is still cleared, so no tool can read a removed upload;
 * - extracted_data_retained: true (raw_text, normalized_json and extracted_data are not cleared).
 * Clearing more data is an owner decision (no deletion without approval).
 * Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake DB rows hold arbitrary column values
type Row = Record<string, any>;
const USER = '11111111-1111-4111-8111-111111111111';
const DOC = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const IMP = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

let db: Record<string, Row[]> = {};
let removed: string[] = [];
let failOriginalRemoval = false;
let failSidecarRemoval = false;

function query(table: string) {
  const filters: Array<[string, unknown]> = [];
  let op = 'select';
  let payload: Row | null = null;
  const matches = () =>
    (db[table] || []).filter((r) => filters.every(([k, v]) => (k.startsWith('in:') ? (v as unknown[]).includes(r[k.slice(3)]) : r[k] === v)));
  const run = () => {
    const rows = matches();
    if (op === 'update') { rows.forEach((r) => Object.assign(r, payload)); return { data: rows, error: null }; }
    if (op === 'delete') { db[table] = (db[table] || []).filter((r) => !rows.includes(r)); return { data: rows, error: null }; }
    if (op === 'insert') { (db[table] ||= []).push(payload as Row); return { data: [payload], error: null }; }
    return { data: rows, error: null };
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- chainable query-builder stand-in
  const q: any = {
    select: () => q,
    delete: () => { op = 'delete'; return q; },
    update: (p: Row) => { op = 'update'; payload = p; return q; },
    insert: (p: Row) => { op = 'insert'; payload = p; return q; },
    eq: (k: string, v: unknown) => { filters.push([k, v]); return q; },
    in: (k: string, v: unknown[]) => { filters.push([`in:${k}`, v]); return q; },
    maybeSingle: async () => { const r = run(); return { data: (r.data as Row[])[0] ?? null, error: null }; },
    then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
  };
  return q;
}

const fakeClient = {
  auth: { getUser: async (t: string) => (t === 'tok' ? { data: { user: { id: USER } }, error: null } : { data: { user: null }, error: { message: 'bad' } }) },
  from: (t: string) => query(t),
  storage: {
    from: () => ({
      // Like Supabase: failures come back in `error` (never thrown), for the whole call.
      remove: async (paths: string[]) => {
        const isSidecar = (p: string) => p.endsWith('.ocr.json') || p.endsWith('.txt');
        if (failOriginalRemoval && paths.some((p) => !isSidecar(p))) return { data: null, error: { message: 'simulated storage outage' } };
        if (failSidecarRemoval && paths.some(isSidecar)) return { data: null, error: { message: 'simulated storage outage' } };
        removed.push(...paths);
        return { data: paths.map((name) => ({ name })), error: null };
      },
    }),
  },
};
vi.mock('../_shared/upload', () => ({ admin: () => fakeClient }));

const del = await import('../delete-upload');

function seed(storagePath: string | null = `${USER}/${DOC}/stmt.pdf`) {
  db = {
    user_documents: [{ id: DOC, user_id: USER, status: 'ready', storage_path: storagePath, ocr_text: 'masked text', raw_text: 'raw', extracted_data: { claude_vision: {} }, metadata: { source: 'upload' }, upload_hash: 'h', content_hash: 'c' }],
    imports: [{ id: IMP, user_id: USER, document_id: DOC, status: 'parsed' }],
    transactions_staging: [{ id: 's1', import_id: IMP, user_id: USER }],
    transactions: [{ id: 't1', import_id: IMP, document_id: DOC, user_id: USER }],
    guardrail_events: [],
  };
}
const call = async () => {
  const r = (await del.handler({ httpMethod: 'POST', headers: { authorization: 'Bearer tok' }, body: JSON.stringify({ uploadId: DOC }) } as never, {} as never)) as { statusCode: number; body: string };
  return { status: r.statusCode, json: JSON.parse(r.body) };
};

beforeEach(() => {
  removed = [];
  failOriginalRemoval = false;
  failSidecarRemoval = false;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

describe('delete-upload reports what actually happened', () => {
  it('original removed → "Upload removed.", original_file removed, nothing pending', async () => {
    seed();
    const r = await call();
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ success: true, message: 'Upload removed.', original_file: 'removed', storage_deleted: true, extracted_data_retained: true });
    expect(removed).toContain(`${USER}/${DOC}/stmt.pdf`);
    const doc = db.user_documents[0];
    expect(doc.status).toBe('discarded');
    expect(doc.storage_path).toBeNull();
    expect(doc.metadata.pending_storage_removal).toBeUndefined();
    expect(db.transactions).toHaveLength(0);
  });

  it('storage removal FAILS → reported as removal_failed, never a clean success; the leftover file stays tracked', async () => {
    seed();
    failOriginalRemoval = true;
    const r = await call();
    expect(r.status).toBe(200); // the upload's import and transactions WERE removed, and the re-upload can proceed
    expect(r.json.original_file).toBe('removal_failed');
    expect(r.json.storage_deleted).toBe(false);
    expect(r.json.message).toBe("This upload was removed from your account, but its original file couldn't be removed.");
    // No promise of later removal: no job processes pending_storage_removal (same rule as UI/UX 0f4444d0).
    expect(r.json.message).not.toMatch(/\byet\b|recorded .*for removal/i);
    const doc = db.user_documents[0];
    expect(doc.storage_path).toBeNull(); // no tool can read a removed upload
    expect(doc.metadata.pending_storage_removal).toMatchObject({ bucket: 'docs', paths: [`${USER}/${DOC}/stmt.pdf`], attempts: 0 });
    expect(doc.metadata.source).toBe('upload'); // existing metadata kept
    expect(r.json.ocr_files).toBe('removed');
  });

  // Owner: never report a removal as successful when temporary-data (OCR sidecar) removal fails.
  it('OCR sidecar removal FAILS → reported (ocr_files removal_failed) and tracked, never a clean success', async () => {
    seed();
    failSidecarRemoval = true;
    const r = await call();
    expect(r.json.original_file).toBe('removed');
    expect(r.json.ocr_files).toBe('removal_failed');
    expect(r.json.message).toBe("This upload was removed from your account, but some of its extracted text files couldn't be removed.");
    expect(r.json.message).not.toBe('Upload removed.');
    expect(db.user_documents[0].metadata.pending_storage_removal.paths).toEqual([
      `${USER}/${DOC}/stmt.pdf.ocr.json`, `${USER}/${DOC}/stmt.pdf.txt`,
    ]);
  });

  it('both fail → every leftover path is tracked; the original-file message wins', async () => {
    seed();
    failOriginalRemoval = true;
    failSidecarRemoval = true;
    const r = await call();
    expect(r.json.message).toBe("This upload was removed from your account, but its original file couldn't be removed.");
    expect(db.user_documents[0].metadata.pending_storage_removal.paths).toHaveLength(3);
  });

  it('no stored file → not_stored', async () => {
    seed(null);
    const r = await call();
    expect(r.json.original_file).toBe('not_stored');
  });

  it('extracted text and data are NOT cleared (callers must not call this deleting the statement)', async () => {
    seed();
    await call();
    const doc = db.user_documents[0];
    expect(doc.ocr_text).toBeNull();
    expect(doc.raw_text).toBe('raw');
    expect(doc.extracted_data).toEqual({ claude_vision: {} });
  });
});
