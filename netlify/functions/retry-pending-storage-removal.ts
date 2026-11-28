/**
 * Scheduled retry of failed upload-file removals, plus health reporting.
 * Owner "UPLOAD RELIABILITY ACCEPTANCE" (2026-11-27): "Secure failed-deletion retry and health
 * monitoring are already approved."
 *
 * Scope: ONLY files the customer already asked to remove ("Remove this upload and try again"), which
 * delete-upload could not remove and recorded in user_documents.metadata.pending_storage_removal on
 * the 'discarded' row. Nothing else is ever removed: no time-based or automatic deletion of anyone's
 * documents (that still needs separate approval).
 *
 * Safety:
 * - only rows with status 'discarded';
 * - only the 'docs' bucket;
 * - only paths inside that row's own owner folder (`<user_id>/…`, no '.' or '..' segments). A path
 *   failing that check is never removed and is marked stuck for a person to look at;
 * - at most BATCH_SIZE rows per run; after MAX_ATTEMPTS failures a row is marked stuck instead of
 *   retried forever.
 * On success the marker is cleared (storage_removed_at recorded); other metadata is kept.
 *
 * Health: every run logs one '[storage-removal-health]' line with counts (checked, removed, failed,
 * stuck), and logs an ERROR when anything is stuck, so leftovers can't accumulate unseen.
 */
import { schedule } from '@netlify/functions';
import { admin } from './_shared/upload.js';

export const STORAGE_REMOVAL_BUCKET = 'docs';
export const BATCH_SIZE = 25;
export const MAX_ATTEMPTS = 10;

type Pending = {
  bucket?: string;
  paths?: unknown;
  path?: unknown;
  failedAt?: string;
  attempts?: number;
  lastAttemptAt?: string;
  lastError?: string;
  stuck?: boolean;
  stuckReason?: string;
};

export type RemovalRunSummary = { checked: number; removed: number; failed: number; stuck: number; skippedStuck: number };

/** A path the retry may remove: inside the owner's folder, no traversal segments. */
export function isRemovablePath(path: unknown, userId: string): path is string {
  const p = typeof path === 'string' ? path : '';
  if (!p || !userId || !p.startsWith(`${userId}/`)) return false;
  return !p.split('/').some((seg) => seg === '..' || seg === '.' || seg === '');
}

function pathsOf(p: Pending): unknown[] {
  if (Array.isArray(p.paths)) return p.paths;
  return p.path ? [p.path] : [];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped Supabase admin client, as elsewhere
export async function runPendingStorageRemoval(sb: any, now: Date = new Date()): Promise<RemovalRunSummary> {
  const summary: RemovalRunSummary = { checked: 0, removed: 0, failed: 0, stuck: 0, skippedStuck: 0 };
  const { data: rows, error } = await sb
    .from('user_documents')
    .select('id, user_id, status, metadata')
    .eq('status', 'discarded')
    .not('metadata->pending_storage_removal', 'is', null)
    .limit(BATCH_SIZE);
  if (error) throw new Error(`pending storage removal lookup failed: ${error.message || 'unknown'}`);

  for (const row of (rows as Array<{ id: string; user_id: string; status: string; metadata: Record<string, unknown> | null }>) || []) {
    const metadata = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
    const pending = (metadata.pending_storage_removal || null) as Pending | null;
    if (!pending || row.status !== 'discarded') continue;
    summary.checked += 1;
    if (pending.stuck) {
      summary.skippedStuck += 1;
      summary.stuck += 1;
      continue;
    }
    const paths = pathsOf(pending);
    const save = async (next: Record<string, unknown>) =>
      sb.from('user_documents').update({ metadata: next, updated_at: now.toISOString() }).eq('id', row.id).eq('user_id', row.user_id);

    const bucketOk = (pending.bucket ?? STORAGE_REMOVAL_BUCKET) === STORAGE_REMOVAL_BUCKET;
    if (!bucketOk || paths.length === 0 || !paths.every((p) => isRemovablePath(p, row.user_id))) {
      summary.stuck += 1;
      await save({ ...metadata, pending_storage_removal: { ...pending, stuck: true, stuckReason: 'invalid_path', lastAttemptAt: now.toISOString() } });
      continue;
    }

    const { error: removeError } = await sb.storage.from(STORAGE_REMOVAL_BUCKET).remove(paths as string[]);
    if (!removeError) {
      summary.removed += 1;
      const { pending_storage_removal: _done, ...rest } = metadata as Record<string, unknown> & { pending_storage_removal?: unknown };
      void _done;
      await save({ ...rest, storage_removed_at: now.toISOString() });
      continue;
    }
    const attempts = (Number(pending.attempts) || 0) + 1;
    const stuck = attempts >= MAX_ATTEMPTS;
    summary.failed += 1;
    if (stuck) summary.stuck += 1;
    await save({
      ...metadata,
      pending_storage_removal: {
        ...pending,
        attempts,
        lastAttemptAt: now.toISOString(),
        lastError: String(removeError.message || 'storage error').slice(0, 120),
        ...(stuck ? { stuck: true, stuckReason: 'max_attempts' } : {}),
      },
    });
  }
  return summary;
}

export const handler = schedule('@hourly', async () => {
  try {
    const summary = await runPendingStorageRemoval(admin());
    console.log('[storage-removal-health]', JSON.stringify(summary));
    if (summary.stuck > 0) {
      console.error('[storage-removal-health] STUCK leftover files need attention', JSON.stringify({ stuck: summary.stuck }));
    }
    return { statusCode: 200, body: JSON.stringify({ ok: true, ...summary }) };
  } catch (err: unknown) {
    console.error('[storage-removal-health] run failed', err instanceof Error ? err.message : String(err));
    return { statusCode: 500, body: JSON.stringify({ ok: false }) };
  }
});
