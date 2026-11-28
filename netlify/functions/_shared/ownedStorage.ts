/**
 * F1 Stage 1 (AI Architecture HQ finding, confirmed by Prime HQ, 2026-11-27).
 *
 * user_documents.storage_path is NOT trustworthy. The browser's UPDATE policy limits rows, not
 * columns, so a signed-in customer can rewrite storage_path on their OWN row to another customer's
 * path. Server functions then use the service key, which ignores storage RLS, to read, sign or remove
 * that path. Every server-side storage operation on a document's path must therefore first check that
 * the path sits inside the document OWNER's folder (`<ownerUserId>/…`, with no '.' or '..' segments).
 * The check uses the shared rule in src/shared/document-access.ts. On failure, refuse: never touch
 * storage, log without the path, and let the caller fail closed.
 */
import { isOwnedStoragePath } from '../../../src/shared/document-access';

/** The path, when it belongs to `ownerUserId`; otherwise null (and a log line without the path). */
export function ownedStoragePath(
  storagePath: string | null | undefined,
  ownerUserId: string | null | undefined,
  context: { site: string; docId?: string | null },
): string | null {
  const owner = String(ownerUserId || '');
  if (owner && isOwnedStoragePath(storagePath, owner)) return String(storagePath);
  if (storagePath) {
    console.warn('[owned-storage] REFUSED storage operation on a path outside the owner folder', {
      site: context.site,
      docId: context.docId ?? null,
      hasOwner: Boolean(owner),
    });
  }
  return null;
}

/** The containing folder of an owned path, for storage.list(); null when the path is not owned. */
export function ownedStorageDir(
  storagePath: string | null | undefined,
  ownerUserId: string | null | undefined,
  context: { site: string; docId?: string | null },
): string | null {
  const p = ownedStoragePath(storagePath, ownerUserId, context);
  return p ? p.split('/').slice(0, -1).join('/') : null;
}
