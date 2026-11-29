/** uploadStoredOriginal (UI/UX Studio; joint review 9.9 C1): init + signed upload only; never finalize or sync. */
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('@/lib/supabase', () => ({ getSupabase: () => null }));
vi.mock('../../supabase', () => ({ getSupabase: () => null }));

const { uploadStoredOriginal } = await import('../runSmartImportPipeline');
afterEach(() => vi.unstubAllGlobals());

describe('uploadStoredOriginal', () => {
  it('init → PUT to the signed URL → { documentId }; no finalize, no sync, no processing', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(String(url));
      if (String(url).includes('smart-import-init')) return new Response(JSON.stringify({ document_id: 'doc-1', uploadUrl: 'https://storage.test/put' }), { status: 200 });
      return new Response('', { status: 200 });
    }));
    const file = new File(['Date,Description,Amount\n'], 'x.csv', { type: 'text/csv' });
    const r = await uploadStoredOriginal({ userId: 'u', file, fileName: 'x.csv', mimeType: 'text/csv', authToken: 't' });
    expect(r).toEqual({ documentId: 'doc-1', reused: false });
    expect(calls).toEqual(['/.netlify/functions/smart-import-init', 'https://storage.test/put']);
  });

  it('a reused document that already has its file → no upload; still only init', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { calls.push(String(url)); return new Response(JSON.stringify({ docId: 'doc-2', status: 'reused', hasFileRef: true }), { status: 200 }); }));
    const r = await uploadStoredOriginal({ userId: 'u', file: new File(['x'], 'x.csv'), fileName: 'x.csv', mimeType: 'text/csv', authToken: 't' });
    expect(r).toEqual({ documentId: 'doc-2', reused: true });
    expect(calls).toEqual(['/.netlify/functions/smart-import-init']);
  });
});
