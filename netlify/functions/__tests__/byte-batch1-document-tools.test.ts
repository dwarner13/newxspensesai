/**
 * Byte intelligence Batch 1 (owner GO 2026-12-03): Byte's document tools never read a document's stored text and
 * never tell the chat model its length. They only say whether text exists (from the recorded length/hash columns).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const selects: string[] = [];
let rows: Record<string, unknown>[] = [];

vi.mock('../../../src/server/db', () => ({
  getSupabaseServerClient: () => {
    const q: Record<string, unknown> = {};
    const chain = () => q;
    Object.assign(q, {
      select: (cols: string) => { selects.push(cols); return q; },
      eq: chain, order: chain,
      limit: async () => ({ data: rows, error: null }),
      maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
    });
    return { from: () => q };
  },
}));

const base = {
  id: '11111111-1111-4111-8111-111111111111', original_name: 'stmt.pdf', mime_type: 'application/pdf',
  status: 'ready', created_at: '2026-12-02T02:17:54Z', ocr_completed_at: '2026-12-02T02:18:30Z', pii_types: [],
};

beforeEach(() => { selects.length = 0; rows = []; });

const selectsStoredText = (cols: string) => cols.split(',').map((c) => c.trim()).includes('ocr_text');

describe('Byte Batch 1 — document tools carry no stored text and no text length', () => {
  it('get_recent_documents: no ocr_text column selected; no ocr_text_length in output; has_ocr_text from recorded columns', async () => {
    rows = [
      { ...base, ocr_text_length: 1234, ocr_text_hash: null },
      { ...base, id: '22222222-2222-4222-8222-222222222222', ocr_text_length: null, ocr_text_hash: 'abc' },
      { ...base, id: '33333333-3333-4333-8333-333333333333', ocr_text_length: 0, ocr_text_hash: null },
    ];
    const tool = await import('../../../src/agent/tools/impl/get_recent_documents');
    const res = await tool.execute({ limit: 5 }, { userId: 'u1' });
    expect(res.ok).toBe(true);
    expect(selects.every((s) => !selectsStoredText(s))).toBe(true);
    const docs = (res as { ok: true; value: { documents: Record<string, unknown>[] } }).value.documents;
    expect(docs.map((d) => d.has_ocr_text)).toEqual([true, true, false]);
    for (const d of docs) expect(Object.keys(d)).not.toContain('ocr_text_length');
    expect(Object.keys((tool.outputSchema.shape.documents as unknown as { element: { shape: object } }).element.shape)).not.toContain('ocr_text_length');
  });

  it('get_document_by_id: no ocr_text column selected; no ocr_text_length in output', async () => {
    rows = [{ ...base, ocr_text_length: 98765, ocr_text_hash: 'h' }];
    const tool = await import('../../../src/agent/tools/impl/get_document_by_id');
    const res = await tool.execute({ documentId: base.id }, { userId: 'u1' });
    expect(res.ok).toBe(true);
    expect(selects.every((s) => !selectsStoredText(s))).toBe(true);
    const doc = (res as { ok: true; value: { document: Record<string, unknown> } }).value.document;
    expect(doc.has_ocr_text).toBe(true);
    expect(Object.keys(doc)).not.toContain('ocr_text_length');
    expect(JSON.stringify(doc)).not.toContain('98765');
  });
});
