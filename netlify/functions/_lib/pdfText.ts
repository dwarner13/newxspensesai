import type { Buffer } from "buffer";

async function loadPdfJs(): Promise<any> {
  const mod: any = await import("pdfjs-dist/legacy/build/pdf.mjs");
  return mod?.default ?? mod;
}

/**
 * THE server-side way to open a PDF with pdfjs-dist (owner security GO 2026-11-27).
 * - Security options are fixed here: isEvalSupported is always false (CVE-2024-4367), and callers
 *   cannot override it.
 * - The document is always released: pdfjs-dist 6 has destroy() on the LOADING TASK only (the
 *   document has none), so `loadingTask.destroy()` runs in `finally`, even when loading or `fn`
 *   throws. A failed release never masks the result or the original error.
 * `loadOptions` carries each caller's existing load options unchanged (no behaviour change).
 * The only other server getDocument call is lib/pdf/pdfToImages.ts (retry + Ghostscript fallback).
 */
/** The parts of a pdfjs-dist document that the server readers use. */
export type PdfJsDocument = {
  numPages: number;
  getPage(pageNumber: number): Promise<{
    getTextContent(): Promise<{ items: unknown[] }>;
    cleanup?: () => void;
  }>;
};

export async function withPdfDocument<T>(
  pdfBuffer: Buffer | Uint8Array,
  loadOptions: Record<string, unknown>,
  fn: (doc: PdfJsDocument) => Promise<T> | T,
): Promise<T> {
  const pdfjs = await loadPdfJs();
  const loadingTask = pdfjs.getDocument({
    ...loadOptions,
    data: new Uint8Array(pdfBuffer),
    isEvalSupported: false, // CVE-2024-4367: never compile fonts with eval
  });
  try {
    const doc = await loadingTask.promise;
    return await fn(doc);
  } finally {
    try {
      await loadingTask.destroy();
    } catch {
      /* release failure must not mask the result or the original error */
    }
  }
}

/**
 * Page count for the OCR background function. It throws on an unreadable PDF, and the caller maps
 * that to ocr_page_count_invalid. Uses the same load options that function always used.
 */
export async function readPdfPageCount(pdfBuffer: Buffer | Uint8Array): Promise<number> {
  return withPdfDocument(pdfBuffer, { disableWorker: true, stopAtErrors: false, verbosity: 0 }, (doc) => doc.numPages);
}

function spaceRatio(text: string): number {
  if (!text) return 0;
  const spaces = text.split("").filter((ch) => ch === " ").length;
  return spaces / Math.max(1, text.length);
}

function hasUsableEmbeddedText(text: string): boolean {
  const normalized = String(text || "").trim();
  if (!normalized) return false;
  const chars = normalized.length;
  const nonWhitespace = normalized.replace(/\s+/g, "");
  const alphaNumRatio = (nonWhitespace.match(/[A-Za-z0-9]/g) || []).length / Math.max(1, nonWhitespace.length);
  return chars >= 120 && alphaNumRatio >= 0.45;
}

function isWorkerResolutionError(error: unknown): boolean {
  const msg = String((error as any)?.message || error || "").toLowerCase();
  return msg.includes("pdf.worker") || msg.includes("fake worker") || msg.includes("cannot find module");
}

function isStrictPdfStructureError(error: unknown): boolean {
  const msg = String((error as any)?.message || error || "").toLowerCase();
  return msg.includes("invalid pdf structure") || msg.includes("bad fcheck");
}

/**
 * Plain embedded-text extraction on the patched pdfjs-dist (owner security GO 2026-11-27).
 *
 * Replaces the `pdf-parse` package, which bundled its own unmaintained PDF.js v1.10 with no
 * isEvalSupported option. The OUTPUT FORMAT is pdf-parse's, so downstream cleanup tuned to it
 * (lib/ocr/cleanupOcrText.ts: BMO "glued" text) sees identical text:
 *   - items on the same baseline are concatenated with NO separator;
 *   - a baseline change starts a new line;
 *   - pages are joined with a blank line ("\n\n" before each page), then the result is trimmed.
 * Modern PDF.js also emits zero-height whitespace items to mark column gaps; pdf-parse's v1.10 did
 * not, so those are skipped (real space glyphs have a height and are kept).
 * Known limit: when two text runs TOUCH, PDF.js 6 merges them into one item with a space between,
 * which v1.10 did not; there is no option to disable it. Text then differs by that one space.
 * Parsed rows, amounts and direction were identical in the fixture comparison (see tests).
 */
export async function extractPdfTextPlain(pdfBuffer: Buffer): Promise<string> {
  const loadOptions = { stopOnErrors: false, disableAutoFetch: true, disableStream: true, verbosity: 0 };
  return withPdfDocument(pdfBuffer, loadOptions, async (doc) => {
    let out = "";
    for (let pageNo = 1; pageNo <= Number(doc.numPages || 0); pageNo += 1) {
      const page = await doc.getPage(pageNo);
      const content = await page.getTextContent();
      let lastY: number | undefined;
      let text = "";
      for (const item of content.items as Array<{ str?: string; transform?: number[]; width?: number; height?: number }>) {
        if (typeof item?.str !== "string" || !Array.isArray(item.transform)) continue;
        if (item.str.trim() === "" && !Number(item.height)) continue; // PDF.js gap marker (height 0)
        const y = item.transform[5];
        // pdf-parse's exact rule (including its falsy-lastY quirk).
        if (lastY == y || !lastY) text += item.str;
        else text += "\n" + item.str;
        lastY = y;
      }
      out = `${out}\n\n${text}`;
      try { page.cleanup?.(); } catch { /* no-op */ }
    }
    return out.trim();
  });
}

/** @deprecated Kept for existing callers; no longer uses pdf-parse. Use extractPdfTextPlain. */
export async function extractPdfTextWithPdfParse(pdfBuffer: Buffer): Promise<string> {
  return extractPdfTextPlain(pdfBuffer);
}

export async function extractEmbeddedPdfText(pdfBuffer: Buffer): Promise<string> {
  try {
    const text = await extractPdfTextWithPdfParse(pdfBuffer);
    const usable = hasUsableEmbeddedText(text);
    console.log(`[pdfText] path=plain_text usableText=${usable} chars=${text.length}`);
    return text;
  } catch (error: unknown) {
    if (isStrictPdfStructureError(error)) {
      console.warn("[pdfText] strict PDF structure error, forcing raster OCR handoff");
      return "";
    }
    throw error;
  }
}

type TextItem = {
  str: string;
  transform: number[];
  width?: number;
};

export async function extractPdfTextWithLayout(pdfBuffer: Buffer): Promise<string> {
  try {
    return await withPdfDocument(pdfBuffer, LAYOUT_LOAD_OPTIONS, layoutTextFromDocument);
  } catch (error: unknown) {
    if (isStrictPdfStructureError(error)) {
      console.warn("[pdfText] layout parser strict structure error, forcing image OCR handoff");
      return "";
    }
    throw error;
  }
}

const LAYOUT_LOAD_OPTIONS = { disableWorker: true, stopOnErrors: false, disableAutoFetch: true, disableStream: true, verbosity: 0 };

async function layoutTextFromDocument(doc: PdfJsDocument): Promise<string> {
  const lines: string[] = [];

  for (let pageNum = 1; pageNum <= doc.numPages; pageNum += 1) {
    const page = await doc.getPage(pageNum);
    const textContent = await page.getTextContent();
    const items = (textContent.items || []) as TextItem[];
    const lineBuckets = new Map<number, TextItem[]>();

    for (const item of items) {
      const y = item.transform?.[5] ?? 0;
      const bucket = Math.round(y * 2) / 2; // 0.5pt buckets
      const list = lineBuckets.get(bucket) || [];
      list.push(item);
      lineBuckets.set(bucket, list);
    }

    const sortedYs = Array.from(lineBuckets.keys()).sort((a, b) => b - a);
    lines.push(`Page ${pageNum}`);
    for (const y of sortedYs) {
      const row = lineBuckets.get(y) || [];
      row.sort((a, b) => (a.transform?.[4] ?? 0) - (b.transform?.[4] ?? 0));
      let line = "";
      let lastEndX = 0;
      for (const item of row) {
        const x = item.transform?.[4] ?? 0;
        const width = item.width ?? 0;
        if (line && x - lastEndX > 3) {
          line += " ";
        }
        line += item.str;
        lastEndX = x + width;
      }
      const trimmed = line.trim();
      if (trimmed) lines.push(trimmed);
    }
  }
  return lines.join("\n").trim();
}

export type PdfTextFirstResult = {
  text: string;
  pageCount: number;
  source: "pdf_parse" | "pdfjs_layout" | "none";
  parseError?: string;
  layoutError?: string;
};

export async function extractPdfTextFirst(pdfBuffer: Buffer): Promise<PdfTextFirstResult> {
  const result: PdfTextFirstResult = {
    text: "",
    pageCount: 0,
    source: "none",
  };

  try {
    result.pageCount = await withPdfDocument(pdfBuffer, LAYOUT_LOAD_OPTIONS, (doc) => Number(doc?.numPages || 0));
  } catch (error: any) {
    result.layoutError = error?.message || String(error);
  }

  let parsedText = "";
  let layoutText = "";
  try {
    parsedText = await extractEmbeddedPdfText(pdfBuffer);
  } catch (error: any) {
    result.parseError = error?.message || String(error);
  }

  const parsedUsable = hasUsableEmbeddedText(parsedText);
  if (parsedUsable) {
    console.log("[pdfText] skipping layout fallback because embedded text is usable");
    result.text = parsedText;
    result.source = "pdf_parse";
    return result;
  }

  console.log("[pdfText] embedded text unusable, trying layout fallback");
  try {
    layoutText = await extractPdfTextWithLayout(pdfBuffer);
  } catch (error: any) {
    const message = error?.message || String(error);
    result.layoutError = result.layoutError || message;
    if (isWorkerResolutionError(error)) {
      console.warn("[pdfText] layout fallback worker resolution error", { error: message });
    } else {
      console.warn("[pdfText] layout fallback failed", { error: message });
    }
  }

  const parsedLen = parsedText.trim().length;
  const layoutLen = layoutText.trim().length;
  const parsedRatio = spaceRatio(parsedText);
  const layoutRatio = spaceRatio(layoutText);
  const parsedLooksCramped = parsedRatio < 0.045 && parsedLen > 0;
  const layoutIsBetter = layoutLen > parsedLen || (parsedLooksCramped && layoutLen >= Math.max(120, parsedLen * 0.7));

  if (layoutLen > 0 && (parsedLen === 0 || layoutIsBetter || layoutRatio >= parsedRatio)) {
    result.text = layoutText;
    result.source = "pdfjs_layout";
    return result;
  }
  if (parsedLen > 0) {
    result.text = parsedText;
    result.source = "pdf_parse";
    return result;
  }
  return result;
}

/**
 * Per-page text presence (owner 2026-11-28: "missing page evidence must never count as successful page
 * verification"). A page whose embedded text has no non-whitespace character was NOT read by the text
 * reader (e.g. a scanned page inside a digital PDF). Same safe load options (eval off).
 */
export async function countPdfPagesWithText(pdfBuffer: Buffer | Uint8Array): Promise<{ pagesTotal: number; pagesWithText: number }> {
  return withPdfDocument(pdfBuffer, { disableWorker: true, stopAtErrors: false, verbosity: 0 }, async (doc) => {
    let pagesWithText = 0;
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const hasText = Array.isArray(content?.items) && content.items.some((it) => {
        const str = (it as { str?: unknown } | null)?.str;
        return typeof str === 'string' && str.trim().length > 0;
      });
      if (hasText) pagesWithText += 1;
    }
    return { pagesTotal: doc.numPages, pagesWithText };
  });
}
