/**
 * F1 Stage 1 (AI Architecture HQ, confirmed by Prime HQ, 2026-11-27): user_documents.storage_path is
 * customer-editable today, so no server storage operation may touch a path outside the document
 * owner's folder. Covers the removal endpoints, the helper and a guard over every storage-using
 * function. The OCR chain call sites are covered in c1b-ocr-chain.test.ts. Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake DB rows hold arbitrary column values
type Row = Record<string, any>;
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const DOC = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

let db: Record<string, Row[]> = {};
let storageOps: string[] = [];
let writes: Array<{ table: string; op: string }> = [];

function query(table: string) {
  const filters: Array<[string, unknown]> = [];
  let op = 'select';
  let payload: Row | null = null;
  const run = () => {
    const rows = (db[table] || []).filter((r) => filters.every(([k, v]) => (k.startsWith('in:') ? (v as unknown[]).includes(r[k.slice(3)]) : r[k] === v)));
    if (op !== 'select') writes.push({ table, op });
    if (op === 'update') { rows.forEach((r) => Object.assign(r, payload)); return { data: rows, error: null }; }
    if (op === 'delete') { db[table] = (db[table] || []).filter((r) => !rows.includes(r)); return { data: rows, error: null }; }
    if (op === 'insert') return { data: [payload], error: null };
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
  auth: { getUser: async (t: string) => (t === 'tok-a' ? { data: { user: { id: A } }, error: null } : { data: { user: null }, error: { message: 'bad' } }) },
  from: (t: string) => query(t),
  storage: { from: () => ({ remove: async (keys: string[]) => { storageOps.push(...keys); return { data: [], error: null }; } }) },
};
vi.mock('../_shared/upload', () => ({ admin: () => fakeClient }));

const del = await import('../delete-upload');
const purge = await import('../purge-document');
const { ownedStoragePath, ownedStorageDir } = await import('../_shared/ownedStorage');

function seed(storagePath: string) {
  db = {
    user_documents: [{ id: DOC, user_id: A, status: 'ready', storage_path: storagePath, original_name: 'a.pdf', file_name: 'a.pdf', metadata: {} }],
    imports: [{ id: 'imp-1', user_id: A, document_id: DOC, status: 'parsed' }],
    transactions_staging: [{ id: 's1', import_id: 'imp-1', user_id: A }],
    transactions: [{ id: 't1', import_id: 'imp-1', document_id: DOC, user_id: A }],
    guardrail_events: [],
  };
}
const call = async (handler: (e: never, c: never) => unknown) => {
  const r = (await handler({ httpMethod: 'POST', headers: { authorization: 'Bearer tok-a' }, body: JSON.stringify({ uploadId: DOC, documentId: DOC }) } as never, {} as never)) as { statusCode: number; body: string };
  return { status: r.statusCode, json: JSON.parse(r.body || '{}') };
};

beforeEach(() => {
  storageOps = [];
  writes = [];
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

describe.each([
  ['delete-upload', () => del.handler],
  ['purge-document', () => purge.handler],
])('%s with a tampered storage_path', (_name, h) => {
  it("another customer's path → 403, nothing removed and nothing changed", async () => {
    seed(`${B}/victim-doc/victim.pdf`);
    const r = await call(h() as never);
    expect(r.status).toBe(403);
    expect(r.json.error).toBe('storage_path_not_owned');
    expect(storageOps).toEqual([]);
    expect(writes).toEqual([]);
    expect(db.transactions).toHaveLength(1);
  });

  it('traversal out of the own prefix → 403, nothing removed', async () => {
    seed(`${A}/../${B}/victim.pdf`);
    const r = await call(h() as never);
    expect(r.status).toBe(403);
    expect(storageOps).toEqual([]);
  });

  it('the own path still works (only own-folder keys removed)', async () => {
    seed(`${A}/${DOC}/a.pdf`);
    const r = await call(h() as never);
    expect(r.status).toBe(200);
    expect(storageOps.length).toBeGreaterThan(0);
    expect(storageOps.every((k) => k.startsWith(`${A}/`))).toBe(true);
  });
});

describe('ownedStoragePath', () => {
  it('accepts only paths inside the owner folder', () => {
    expect(ownedStoragePath(`${A}/d/a.pdf`, A, { site: 't' })).toBe(`${A}/d/a.pdf`);
    expect(ownedStoragePath(`${B}/d/a.pdf`, A, { site: 't' })).toBeNull();
    expect(ownedStoragePath(`${A}/../${B}/a.pdf`, A, { site: 't' })).toBeNull();
    expect(ownedStoragePath(`${A}/./a.pdf`, A, { site: 't' })).toBeNull();
    expect(ownedStoragePath(`${A}/d/a.pdf`, '', { site: 't' })).toBeNull();
    expect(ownedStoragePath(null, A, { site: 't' })).toBeNull();
    expect(ownedStorageDir(`${A}/d/a.pdf`, A, { site: 't' })).toBe(`${A}/d`);
    expect(ownedStorageDir(`${B}/d/a.pdf`, A, { site: 't' })).toBeNull();
  });
  it('a refusal is logged without the path', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    ownedStoragePath(`${B}/secret/victim.pdf`, A, { site: 'x', docId: 'd' });
    const logged = warn.mock.calls.map((c) => JSON.stringify(c)).join(' ');
    expect(logged).toMatch(/REFUSED/);
    expect(logged).not.toContain('victim.pdf');
  });
});

describe('guard: every function that touches a document path in storage uses the owned-path check', () => {
  const root = path.resolve(__dirname, '..');
  it.each([
    'smart-import-finalize.ts', 'normalize-transactions.ts', 'smart-import-ocr-background.ts', 'delete-upload.ts',
    'purge-document.ts', 'smart-import-parse-csv.ts', 'reset-test-uploads.ts', '_shared/custodianIntegrityCheck.ts',
  ])('%s imports and uses ownedStorage', (f) => {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    expect(src).toMatch(/from '\.\.?\/(?:_shared\/)?ownedStorage\.js'/);
    expect(src).toMatch(/ownedStorage(?:Path|Dir)\(/);
  });
  it('no storage call in the OCR chain uses doc.storage_path directly', () => {
    for (const f of ['smart-import-finalize.ts', 'smart-import-ocr-background.ts', 'normalize-transactions.ts']) {
      const src = fs.readFileSync(path.join(root, f), 'utf8');
      expect(src, f).not.toMatch(/\.(?:download|createSignedUrl|list)\(\s*doc\.storage_path/);
      expect(src, f).not.toMatch(/\.remove\(\[\s*doc\.storage_path/);
    }
  });
});
