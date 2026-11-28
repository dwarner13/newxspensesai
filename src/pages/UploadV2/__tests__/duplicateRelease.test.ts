/**
 * U-A: removing a statement from History must not leave the same file permanently refused as
 * "already uploaded" (reported by UI/UX Studio). Synthetic ids only.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { blocksReupload, liveImport } from '../duplicateRelease';

describe('duplicate-upload rule', () => {
  it('a document with no import yet (still uploading or processing) still blocks: protection unchanged', () => {
    expect(blocksReupload([])).toBe(true);
    expect(blocksReupload(null)).toBe(true);
  });

  it('a document with a live import blocks (a real duplicate)', () => {
    expect(blocksReupload([{ id: 'i1', status: 'committed', deleted_at: null }])).toBe(true);
  });

  it('a document whose every import was removed from History does NOT block', () => {
    expect(blocksReupload([{ id: 'i1', status: 'committed', deleted_at: '2026-11-27T10:00:00Z' }])).toBe(false);
    expect(blocksReupload([
      { id: 'i1', status: 'committed', deleted_at: '2026-11-27T10:00:00Z' },
      { id: 'i2', status: 'parsed', deleted_at: '2026-11-27T11:00:00Z' },
    ])).toBe(false);
  });

  it('one removed and one live import still blocks; recovery uses the live one', () => {
    const imports = [
      { id: 'gone', status: 'committed', deleted_at: '2026-11-27T10:00:00Z' },
      { id: 'live', status: 'parsed', deleted_at: null },
    ];
    expect(blocksReupload(imports)).toBe(true);
    expect(liveImport(imports)?.id).toBe('live');
  });
});

describe('the upload screen uses the rule', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../UploadPageV2.tsx'), 'utf8');
  it('checkDuplicateHash reads deleted_at and asks blocksReupload for every matching document', () => {
    expect(src).toMatch(/\.select\("id, status, deleted_at"\)/);
    expect(src).toMatch(/if \(blocksReupload\(docImports/);
    expect(src).toMatch(/if \(!matched\) return \{ isDuplicate: false \};/);
  });
});
