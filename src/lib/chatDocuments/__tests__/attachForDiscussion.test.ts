/**
 * Attachments Phase C2 — paperclip decision + PrimeChatV2 wiring (static).
 */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { attachForDiscussion, CHAT_DOCUMENT_FAILURE_LABELS, PAPERCLIP_UNAVAILABLE_MESSAGE, RETRYABLE_CHAT_DOCUMENT_FAILURES } from '../attachForDiscussion';
import type { UploadChatDocumentResult, UploadableFile } from '../uploadChatDocument';

const file = Object.assign(new Blob(['x'], { type: 'application/pdf' }), { name: 'a.pdf' }) as UploadableFile;
const with_ = (r: UploadChatDocumentResult) => vi.fn(async () => r);

describe('attachForDiscussion', () => {
  it('ready → attached with the server-issued id', async () => {
    const up = with_({ ok: true, documentId: 'doc-1', status: 'ready', fileName: 'a.pdf', mimeType: 'application/pdf', pages: 2 });
    expect(await attachForDiscussion({ file, authToken: 't', uploader: up })).toEqual({ kind: 'attached', documentId: 'doc-1', pages: 2 });
  });

  // Owner decision 2026-11-27 ("Honest message"): the paperclip never falls back to an import.
  it('feature off on the server (or an older deploy) → unavailable, never an import; one upload attempt only', async () => {
    const off = with_({ ok: false, reason: 'disabled', documentId: null });
    expect(await attachForDiscussion({ file, authToken: 't', uploader: off })).toEqual({ kind: 'unavailable' });
    expect(off).toHaveBeenCalledTimes(1);
    expect(await attachForDiscussion({ file, authToken: 't', uploader: with_({ ok: false, reason: 'server_mismatch', documentId: 'd' }) })).toEqual({ kind: 'unavailable' });
    expect(PAPERCLIP_UNAVAILABLE_MESSAGE).toBe("Attaching files to chat isn't available yet. To import a statement, use Upload.");
  });

  it('other failures → agreed plain-language labels, never raw codes; cancel → no chip', async () => {
    const cases: Array<[UploadChatDocumentResult & { ok: false }, string | null]> = [
      [{ ok: false, reason: 'too_large', documentId: null }, 'File is too large'],
      [{ ok: false, reason: 'too_many_pages', documentId: 'd' }, 'Too many pages'],
      [{ ok: false, reason: 'unsupported', documentId: null }, 'File type not supported'],
      [{ ok: false, reason: 'unreadable', documentId: 'd' }, "Couldn't read this file"],
      [{ ok: false, reason: 'timeout', documentId: 'd' }, 'Still reading — check back shortly'],
      [{ ok: false, reason: 'unauthorized', documentId: null }, 'Please sign in again'],
      [{ ok: false, reason: 'upload_failed', documentId: 'd' }, "Upload didn't finish — try again"],
      [{ ok: false, reason: 'rate_limited', documentId: null }, 'Upload limit reached — try again later'],
      [{ ok: false, reason: 'aborted', documentId: 'd' }, null],
    ];
    for (const [r, label] of cases) {
      const out = await attachForDiscussion({ file, authToken: 't', uploader: with_(r) });
      expect(out).toMatchObject({ kind: 'failed', reason: r.reason, label });
    }
    for (const label of Object.values(CHAT_DOCUMENT_FAILURE_LABELS)) {
      if (label) expect(label).not.toMatch(/_/);
    }
    expect(RETRYABLE_CHAT_DOCUMENT_FAILURES).toEqual(['upload_failed', 'failed', 'server_mismatch']);
  });

  it('a missing session token is passed as empty (the helper reports unauthorized)', async () => {
    const up = with_({ ok: false, reason: 'unauthorized', documentId: null });
    await attachForDiscussion({ file, authToken: undefined, uploader: up });
    expect(up).toHaveBeenCalledWith(expect.objectContaining({ authToken: '' }));
  });
});

describe('PrimeChatV2 paperclip wiring (static)', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../../../pages/PrimeChatV2/PrimeChatV2.tsx'), 'utf8');
  const cb = src.slice(src.indexOf('const processFile = useCallback'), src.indexOf('}, [userId, session, sendMessage]);'));

  it('PDF/images try attach-for-discussion and send the documentId to chat', () => {
    expect(cb).toMatch(/await attachForDiscussion\(\{ file, authToken \}\)/);
    expect(cb).toMatch(/sendMessage\(`I've attached \$\{file\.name\}[^`]*`, \{ documentIds: \[attached\.documentId\] \}\)/);
  });

  // Owner decision 2026-11-27 ("Honest message"): the paperclip NEVER imports.
  it('unavailable (feature off / server mismatch) → the owner message near the composer, nothing sent to Prime', () => {
    const block = cb.slice(cb.indexOf('if (attached.kind === "unavailable")'));
    expect(block).toMatch(/^if \(attached\.kind === "unavailable"\) \{\s*setUploadMessages\(prev => prev\.filter\(m => m\.id !== msgId\)\);\s*toast\(PAPERCLIP_UNAVAILABLE_MESSAGE\);\s*return;/);
  });

  it('spreadsheets get the same message and never reach an import', () => {
    expect(cb).toMatch(/if \(isSpreadsheetFile\(file\.name\)\) \{\s*toast\(PAPERCLIP_UNAVAILABLE_MESSAGE\);\s*return;\s*\}/);
  });

  it('no import path is left in the paperclip handler (or the page)', () => {
    expect(cb).not.toMatch(/runSmartImportPipeline|handleSpreadsheetUpload|process-spreadsheet|approve-import|commit-import/);
    expect(src).not.toMatch(/runSmartImportPipeline\(|process-spreadsheet|function handleSpreadsheetUpload/);
    // Prime is never told an upload happened ("I just uploaded …, summarize it")
    expect(src).not.toMatch(/I just uploaded/);
  });
});
