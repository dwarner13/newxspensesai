/**
 * A customer-controlled name (file name, document name) shown to an AI employee as a DISPLAY LABEL only — data, never
 * instructions (T1 untrusted-data rule). Byte Batch 1 rule, shared since Batch 2 so the context block and
 * byte_import_status clean names the same way: no quotes, line breaks or control characters; length-capped.
 */
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function displayLabel(v: unknown, fallback: string): string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed here
  return (text(v) ?? fallback).replace(/["\r\n\u0000-\u001f\u007f`]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 120) || fallback;
}

/** The import's own file name, else its uploaded document's name, else the fallback — always as a display label. */
export function importDisplayName(importFilename: unknown, documentName: unknown, fallback = 'statement'): string {
  return displayLabel(text(importFilename) ?? text(documentName), fallback);
}
