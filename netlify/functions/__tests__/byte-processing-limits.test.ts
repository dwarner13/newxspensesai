/**
 * Owner 2026-11-27: "Safe processing limits without silent page or transaction truncation."
 * Model, prompt and max_tokens of Claude Vision are unchanged (owner: preserve the configuration).
 *
 * - Claude Vision: a response cut off at max_tokens is never used as complete; files over Anthropic's
 *   PDF limits are skipped with a recorded reason; the request is actually cancelled at the timeout.
 * - Scanned OCR pass: a statement that was not read to the last page (page cap, early stop, failed
 *   pages) is held for review with its coverage recorded.
 * No network: fetch is stubbed. Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const pageCount = vi.hoisted(() => ({ value: 3 as number | null }));
vi.mock('openai', () => {
  class FakeOpenAI { chat = { completions: { create: vi.fn() } }; responses = { create: vi.fn() }; }
  return { default: FakeOpenAI, OpenAI: FakeOpenAI };
});
vi.mock('../_shared/supabase', () => ({ admin: () => ({}) }));
vi.mock('../_shared/upload', () => ({ admin: () => ({}), markDocStatus: vi.fn() }));
vi.mock('../_shared/guardrails-unified', () => ({ runGuardrailsForText: async (text: string) => ({ ok: true, text, signals: { pii: false } }), runStatementIngestionGuardrails: async (text: string) => ({ ok: true, text, signals: { pii: false }, injectionIndicator: { present: false, patternIndex: null } }) }));
vi.mock('../_shared/vision/googleVisionClient', () => ({ callGoogleVisionOnImage: vi.fn(), callGoogleVisionOnPdf: vi.fn() }));
vi.mock('../_lib/pdfText', () => ({
  extractPdfTextWithPdfParse: vi.fn(),
  extractPdfTextWithLayout: vi.fn(),
  readPdfPageCount: async () => {
    if (pageCount.value === null) throw new Error('unreadable');
    return pageCount.value;
  },
}));
vi.mock('../lib/pdf/pdfToImages', () => ({ pdfToImages: vi.fn() }));
vi.mock('../lib/ocr/ocrPageImage', () => ({ ocrPageImage: vi.fn(), retryOcrPageFallback: vi.fn() }));
vi.mock('../../../src/lib/ai/userActivity', () => ({ logUserEvent: async () => undefined, recalcFluency: async () => undefined }));

const bg = await import('../smart-import-ocr-background');

const pdf = Buffer.from('%PDF-1.4 synthetic');
const anthropicReply = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const goodJson = JSON.stringify({ period: null, transactions: [{ date: '2026-03-01', merchant: 'SYNTHETIC', amount: -1, type: 'debit' }] });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = 'offline-not-a-secret';
  pageCount.value = 3;
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Claude Vision: no silent transaction truncation', () => {
  it('a complete response is used (model, prompt and max_tokens unchanged)', async () => {
    fetchMock.mockResolvedValueOnce(anthropicReply({ stop_reason: 'end_turn', content: [{ text: goodJson }], usage: { input_tokens: 10, output_tokens: 20 } }));
    const out = await bg.runClaudeVisionExtraction(pdf, 'doc-1');
    expect(out.failure).toBeUndefined();
    expect(out.result.transactions).toHaveLength(1);
    const body = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(body.model).toBe('claude-sonnet-4-6');
    expect(body.max_tokens).toBe(8192);
  });

  it('a response cut off at max_tokens is NOT used as complete; the reason is returned', async () => {
    // Even when the cut-off text happens to parse, rows after the cut are missing.
    fetchMock.mockResolvedValueOnce(anthropicReply({ stop_reason: 'max_tokens', content: [{ text: goodJson }], usage: { output_tokens: 8192 } }));
    const out = await bg.runClaudeVisionExtraction(pdf, 'doc-2');
    expect(out.result).toBeNull();
    expect(out.failure).toBe('output_limit_reached');
    expect(out.outputTokens).toBe(8192);
  });

  it('over the PDF page limit → skipped with a reason, nothing sent', async () => {
    pageCount.value = bg.CLAUDE_VISION_MAX_PDF_PAGES + 1;
    const out = await bg.runClaudeVisionExtraction(pdf, 'doc-3');
    expect(out.failure).toBe('too_many_pages');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('over the size limit → skipped with a reason, nothing sent', async () => {
    const big = Buffer.alloc(bg.CLAUDE_VISION_MAX_PDF_BYTES + 1);
    const out = await bg.runClaudeVisionExtraction(big, 'doc-4');
    expect(out.failure).toBe('file_too_large');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the request carries an abort signal, and a timeout is reported as such', async () => {
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    });
    const out = await bg.runClaudeVisionExtraction(pdf, 'doc-5');
    expect(out.failure).toBe('timeout');
  });

  it('API error, unreadable JSON and a missing transactions array each have their own reason', async () => {
    fetchMock.mockResolvedValueOnce(new Response('overloaded', { status: 529 }));
    expect((await bg.runClaudeVisionExtraction(pdf, 'd')).failure).toBe('api_error');
    fetchMock.mockResolvedValueOnce(anthropicReply({ stop_reason: 'end_turn', content: [{ text: '{"transactions": [' }] }));
    expect((await bg.runClaudeVisionExtraction(pdf, 'd')).failure).toBe('unreadable_response');
    fetchMock.mockResolvedValueOnce(anthropicReply({ stop_reason: 'end_turn', content: [{ text: '{"rows": []}' }] }));
    expect((await bg.runClaudeVisionExtraction(pdf, 'd')).failure).toBe('no_transactions_array');
  });

  it('an unreadable page count does not block the call (the API decides; OCR reports pages)', async () => {
    pageCount.value = null;
    fetchMock.mockResolvedValueOnce(anthropicReply({ stop_reason: 'end_turn', content: [{ text: goodJson }] }));
    expect((await bg.runClaudeVisionExtraction(pdf, 'doc-6')).result.transactions).toHaveLength(1);
  });

  it('pure guards', () => {
    expect(bg.claudeVisionStopFailure('max_tokens')).toBe('output_limit_reached');
    expect(bg.claudeVisionStopFailure('end_turn')).toBeNull();
    expect(bg.claudeVisionPreflight(1000, 100)).toBeNull();
    expect(bg.claudeVisionPreflight(1000, 101)).toBe('too_many_pages');
    expect(bg.claudeVisionPreflight(bg.CLAUDE_VISION_MAX_PDF_BYTES + 1, 1)).toBe('file_too_large');
  });
});

describe('the reasons reach stored extraction data (visible, not only logged)', () => {
  it('a Vision failure is recorded as claude_vision_unavailable; scanned coverage rides on the merged result', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const src = fs.readFileSync(path.join(__dirname, '../smart-import-ocr-background.ts'), 'utf8');
    expect(src).toMatch(/normalizedForStorage\.claude_vision_unavailable = \{[\s\S]{0,200}failure: visionFailure/);
    expect(src).toMatch(/\.pageCoverage = coverage;/);
    expect(src).toMatch(/if \(coverage\.incomplete\) \{\s*merged\.needsUserConfirmation = true;/);
    // stored as { ...scannedPdfMerged, ... }, so pageCoverage is kept; needsUserConfirmation → 'needs_review'
    expect(src).toMatch(/\?\s*\{\s*\.\.\.scannedPdfMerged,/);
  });
});

describe('scanned OCR pass: no silent page truncation', () => {
  const base = { pagesTotal: 12, pagesRead: 12, truncated: false, earlyStopped: false, earlyStopReason: null, docMode: 'statement' as const };
  it('every page read → complete', () => {
    expect(bg.scannedPageCoverage(base)).toMatchObject({ incomplete: false, reason: 'all_pages_read' });
  });
  it('page cap hit → incomplete (held for review)', () => {
    expect(bg.scannedPageCoverage({ ...base, pagesRead: 10, truncated: true })).toMatchObject({ incomplete: true, reason: 'page_cap' });
  });
  it('statement early stop before the last page → incomplete', () => {
    expect(bg.scannedPageCoverage({ ...base, pagesRead: 3, earlyStopped: true, earlyStopReason: 'confidence_and_required_fields' }))
      .toMatchObject({ incomplete: true, reason: 'early_stop', pagesRead: 3, pagesTotal: 12 });
  });
  it('statement pages that failed to OCR → incomplete', () => {
    expect(bg.scannedPageCoverage({ ...base, pagesRead: 11 })).toMatchObject({ incomplete: true, reason: 'pages_failed' });
  });
  it('a receipt may stop early (one page of interest)', () => {
    expect(bg.scannedPageCoverage({ ...base, docMode: 'receipt', pagesRead: 1, pagesTotal: 2, earlyStopped: true, earlyStopReason: 'x' }))
      .toMatchObject({ incomplete: false });
  });
});
