/**
 * U-A duplicate-upload rule (reported by UI/UX Studio, 2026-11-27).
 *
 * The upload screen refuses a file whose fingerprint (file_hash) matches one of the customer's earlier
 * documents. Removing a statement from History hard-deletes its transactions and SOFT-deletes its
 * import(s) (deleted_at); it does not touch user_documents. That left the old document blocking a
 * re-upload of the same file ("already uploaded") with no way out.
 *
 * Rule: an earlier document still blocks a re-upload while it has at least one live import
 * (deleted_at null), or while it has no import yet (still uploading or processing, so the duplicate
 * protection is unchanged). It stops blocking once EVERY one of its imports was removed from History.
 * Nothing is deleted or changed; this is a read-side rule only.
 */
export type ImportForDuplicateCheck = { id: string; status?: string | null; deleted_at?: string | null };

export function blocksReupload(imports: ImportForDuplicateCheck[] | null | undefined): boolean {
  const list = imports ?? [];
  if (list.length === 0) return true;
  return list.some((imp) => !imp.deleted_at);
}

/** The first live import (for recovery classification), ignoring imports removed from History. */
export function liveImport(imports: ImportForDuplicateCheck[] | null | undefined): ImportForDuplicateCheck | null {
  return (imports ?? []).find((imp) => !imp.deleted_at) ?? null;
}
