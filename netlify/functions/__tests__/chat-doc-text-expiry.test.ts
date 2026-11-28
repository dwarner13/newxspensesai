/**
 * Owner decision 2026-11-27 ("CONFIGURATION AND PRIVACY DECISIONS", relayed by Prime HQ): "Chat-document
 * full extracted text must expire after 72 hours maximum." No deletion job (automatic deletion is not
 * approved). The text becomes unreadable at READ time: context, Tag findings and attachment status all
 * treat it as expired once created_at + ORIGINAL_RETENTION_HOURS has passed, failing closed on a
 * missing or invalid date. Raw document text is never logged and never reaches memory paths.
 * Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { buildChatDocumentContext, chatDocumentTextReadable } from '../_shared/chatDocumentContext';
import { resolveAttachmentStatuses } from '../_shared/chatAttachments';
import { chipPresentation } from '../../../src/lib/attachmentChip';
import { ORIGINAL_RETENTION_HOURS } from '../../../src/shared/document-access';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- fake DB rows hold arbitrary column values
type Row = Record<string, any>;
const A = '11111111-1111-4111-8111-111111111111';
const FRESH = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const OLD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const NODATE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const SECRET = 'SECRET CLAUSE 4.2 rent 1,850.00';
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600 * 1000).toISOString();

function fakeSb(rows: Row[], messages: Row[] = []) {
  return {
    from: (table: string) => {
      const filters: Array<[string, unknown]> = [];
      const source = table === 'chat_messages' ? messages : rows;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- chainable stand-in
      const q: any = {
        select: () => q,
        order: () => q,
        limit: () => q,
        eq: (k: string, v: unknown) => { filters.push([k, v]); return q; },
        in: (k: string, v: unknown[]) => { filters.push([`in:${k}`, v]); return q; },
        then: (res: (v: unknown) => unknown) =>
          Promise.resolve({
            data: source.filter((r) => filters.every(([k, v]) => (k.startsWith('in:') ? (v as unknown[]).includes(r[k.slice(3)]) : r[k] === v))),
            error: null,
          }).then(res),
      };
      return q;
    },
  };
}
const chatDoc = (id: string, createdAt: string | null, extra: Row = {}): Row => ({
  id, user_id: A, purpose: 'chat_document', status: 'ready', original_name: `${id === OLD ? 'old' : id === FRESH ? 'fresh' : 'nodate'}.pdf`, mime_type: 'application/pdf',
  created_at: createdAt, extracted_data: { page_texts: [{ page: 1, text: SECRET }] }, ocr_text: SECRET, ...extra,
});

describe('chat-document text: readable for 72 hours at most (read-time; no deletion)', () => {
  it(`the window is ${ORIGINAL_RETENTION_HOURS} hours; a missing, invalid or future date is never readable`, () => {
    expect(ORIGINAL_RETENTION_HOURS).toBe(72);
    expect(chatDocumentTextReadable(hoursAgo(71))).toBe(true);
    expect(chatDocumentTextReadable(hoursAgo(73))).toBe(false);
    expect(chatDocumentTextReadable(null)).toBe(false);
    expect(chatDocumentTextReadable('not a date')).toBe(false);
    expect(chatDocumentTextReadable(hoursAgo(-1))).toBe(false);
  });

  it('inside the window → the text is provided as before', async () => {
    const ctx = await buildChatDocumentContext(fakeSb([chatDoc(FRESH, hoursAgo(1))]), A, [FRESH]);
    expect(ctx.text).toContain('SECRET CLAUSE');
    expect(ctx.skipped).toEqual([]);
  });

  it('past the window → skipped as expired; NO document text reaches the prompt; Prime is told it is unavailable', async () => {
    const ctx = await buildChatDocumentContext(fakeSb([chatDoc(OLD, hoursAgo(73))]), A, [OLD]);
    expect(ctx.skipped).toEqual([{ id: OLD, reason: 'expired' }]);
    expect(ctx.documents).toEqual([]);
    expect(ctx.text).toMatch(/ATTACHMENT TEXT NO LONGER AVAILABLE: "old\.pdf"/);
    expect(ctx.text).toMatch(/Do not guess, recall or describe what it contained/);
    expect(ctx.text).toMatch(/Never say the file was deleted/);
    expect(ctx.text).not.toContain('SECRET'); // neither page_texts nor the ocr_text fallback
    expect(ctx.text).not.toContain('1,850');
  });

  it('"attach it again" is suggested only while chat documents are switched on', async () => {
    const prev = process.env.CHAT_DOCUMENT_MODE_ENABLED;
    try {
      delete process.env.CHAT_DOCUMENT_MODE_ENABLED;
      const off = await buildChatDocumentContext(fakeSb([chatDoc(OLD, hoursAgo(73))]), A, [OLD]);
      expect(off.text).not.toMatch(/attach it again/);
      process.env.CHAT_DOCUMENT_MODE_ENABLED = 'true';
      const on = await buildChatDocumentContext(fakeSb([chatDoc(OLD, hoursAgo(73))]), A, [OLD]);
      expect(on.text).toMatch(/and that they can attach it again/);
    } finally {
      if (prev === undefined) delete process.env.CHAT_DOCUMENT_MODE_ENABLED;
      else process.env.CHAT_DOCUMENT_MODE_ENABLED = prev;
    }
  });

  it('a missing created_at is treated as expired (fail closed)', async () => {
    const ctx = await buildChatDocumentContext(fakeSb([chatDoc(NODATE, null)]), A, [NODATE]);
    expect(ctx.skipped).toEqual([{ id: NODATE, reason: 'expired' }]);
    expect(ctx.text).not.toContain('SECRET');
  });

  it('mixed: the fresh document is provided, the expired one is named only', async () => {
    const ctx = await buildChatDocumentContext(fakeSb([chatDoc(FRESH, hoursAgo(2)), chatDoc(OLD, hoursAgo(100))]), A, [FRESH, OLD]);
    expect(ctx.documents.map((d) => d.id)).toEqual([FRESH]);
    expect(ctx.text).toContain('SECRET CLAUSE'); // from the fresh one only
    expect(ctx.text!.match(/SECRET CLAUSE/g)).toHaveLength(1);
    expect(ctx.text).toMatch(/NO LONGER AVAILABLE: "old\.pdf"/);
  });

  it('Tag findings: all attached documents expired → status document_expired, no excerpts', async () => {
    const { getTagDocumentFindings } = await import('../_shared/tagDocumentFindings');
    const messages = [{ session_id: 's1', user_id: A, role: 'user', created_at: hoursAgo(80), metadata: { attachments: [{ document_id: OLD, name: 'old.pdf', mime: 'application/pdf', pages: 1 }] } }];
    const out = await getTagDocumentFindings(fakeSb([chatDoc(OLD, hoursAgo(80))], messages) as never, A, 's1', { documentIds: [OLD] });
    expect(out.status).toBe('document_expired');
    expect(out.skipped).toEqual([{ documentId: OLD, reason: 'document_expired' }]);
    expect(JSON.stringify(out)).not.toContain('SECRET');
  });

  it('attachment status: a ready document past the window is reported as expired', async () => {
    const items = await resolveAttachmentStatuses(fakeSb([chatDoc(OLD, hoursAgo(73)), chatDoc(FRESH, hoursAgo(1))]) as never, A, [OLD, FRESH]);
    expect(items).toEqual([
      { document_id: OLD, status: 'expired', pages: null },
      { document_id: FRESH, status: 'ready', pages: null },
    ]);
  });

  it('chip: expired shows a muted "no longer available" state with no remove/retry and no hours', () => {
    const view = { documentId: 'd', name: 'a.pdf', status: 'expired', pageCount: 3 } as never;
    expect(chipPresentation(view)).toMatchObject({
      label: 'Text no longer available', tone: 'muted', showRemove: false, showRetry: false, detail: null,
    });
    // UI/UX: the re-attach hint only when the server says chat documents are on (can_reattach)
    expect(chipPresentation(view, { canReattach: true })?.detail).toBe('Attach the file again to ask about it.');
    expect(JSON.stringify(chipPresentation(view, { canReattach: true }))).not.toMatch(/72|hour|delet/i);
  });

  it('chat-attachments-status reports can_reattach from the chat-document switch', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../chat-attachments-status.ts'), 'utf8');
    expect(src).toMatch(/can_reattach: chatDocumentModeEnabled\(\)/);
  });
});

describe('raw chat-document text never persists elsewhere (owner: not in memory, logs or embeddings)', () => {
  const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8');
  it('the document readers never log (no console.* in context, findings or attachment status)', () => {
    for (const f of ['_shared/chatDocumentContext.ts', '_shared/tagDocumentFindings.ts', '_shared/chatAttachments.ts']) {
      expect(read(f), f).not.toMatch(/console\.(log|info|warn|error|debug)\(/);
    }
  });
  it('no memory / summary / embedding path imports the document-context builder or reads page_texts', () => {
    const dir = path.resolve(__dirname, '..');
    const offenders = fs.readdirSync(dir)
      .filter((f) => /memory|summar|embed/i.test(f) && f.endsWith('.ts'))
      .filter((f) => /chatDocumentContext|page_texts|tagDocumentFindings/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
