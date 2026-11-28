/**
 * After a SUCCESSFUL customer-approved commit: Byte's import-completed notification and the Tag
 * categorization handoff (owner "SHARED IMPORT APPROVAL FOLLOW-UP"; Prime HQ: from commit-import, server-side,
 * once, so every entry point gets it and the client is not required).
 *
 * - Scoped to the committed import and its customer (the customer's own JWT is forwarded to Tag; the
 *   import id is sent).
 * - Retry-safe and idempotent:
 *     Byte's event uses a fixed per-import run id ('import-<importId>'); a duplicate is refused by the
 *     database's unique constraint (logByteImportCompleted already treats that as done);
 *     Tag's sweep only touches rows that are still uncategorized, so running it again changes nothing
 *     already categorized.
 *   The outcome is recorded on the import (statement_breakdown_json.postCommit), and a re-invoked commit on an
 *   already-committed import runs only the parts not yet finished.
 * - Categorization is reported as finished only when Tag answered successfully ('finished'); otherwise
 *   'incomplete' / 'failed' / 'timeout' / 'not_started', never 'finished'.
 * - Never called for failed, held or unapproved imports: commit-import calls it only after the insert
 *   succeeded and the import is committed.
 */
import { getInternalBaseUrl } from './internalBaseUrl.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase service-role query builder
type Sb = { from: (table: string) => any };

export type PostCommitStatus = {
  byteEvent: 'logged' | 'failed';
  tag: { status: 'finished' | 'incomplete' | 'failed' | 'timeout' | 'not_started'; updated?: number | null; total?: number | null; at: string };
};

const TAG_TIMEOUT_MS = 20_000;
const TAG_MAX_PASSES = 3;

export async function runPostCommitHandoff(args: {
  sb: Sb;
  importId: string;
  userId: string;
  authorization: string;
  documentId: string | null;
  committedCount: number;
  durationMs: number;
  /** Test seam. */
  fetchImpl?: typeof fetch;
}): Promise<PostCommitStatus> {
  const { sb, importId, userId, authorization } = args;
  const doFetch = args.fetchImpl ?? fetch;
  const { data: row } = await sb.from('imports').select('status, statement_breakdown_json').eq('id', importId).eq('user_id', userId).maybeSingle();
  // Only for a committed import.
  if (!row || row.status !== 'committed') {
    return { byteEvent: 'failed', tag: { status: 'not_started', at: new Date().toISOString() } };
  }
  const prev = ((row.statement_breakdown_json || {}) as Record<string, unknown>).postCommit as PostCommitStatus | undefined;

  // 1. Byte's import-completed notification (idempotent per import).
  let byteEvent: PostCommitStatus['byteEvent'] = prev?.byteEvent === 'logged' ? 'logged' : 'failed';
  if (byteEvent !== 'logged') {
    try {
      const { logByteImportCompleted } = await import('./byteActivityEvents.js');
      await logByteImportCompleted(authorization, {
        userId,
        importRunId: `import-${importId}`,
        docIds: args.documentId ? [args.documentId] : [],
        docCount: args.documentId ? 1 : 0,
        txnCount: args.committedCount,
        warnings: [],
        durationMs: args.durationMs,
      });
      byteEvent = 'logged';
    } catch {
      byteEvent = 'failed';
    }
  }

  // 2. Tag categorization of THIS import (re-run only if it has not finished).
  let tag: PostCommitStatus['tag'] = prev?.tag?.status === 'finished' ? prev.tag : { status: 'not_started', at: new Date().toISOString() };
  // Tag HQ (cb3f5ccf): import-scoped and idempotent; 'finished' ONLY when { ok: true, complete: true }.
  // complete: false means more rows may remain (or an update failed): calling again is safe, so a few
  // passes are made; otherwise it is recorded 'incomplete' and a re-invoked commit continues it.
  if (tag.status !== 'finished') {
    for (let pass = 0; pass < TAG_MAX_PASSES; pass++) {
      try {
        const res = await doFetch(`${getInternalBaseUrl()}/.netlify/functions/tag-categorize-committed`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization },
          body: JSON.stringify({ importId, limit: 500 }),
          signal: AbortSignal.timeout(TAG_TIMEOUT_MS),
        });
        const body = (await res.json().catch(() => ({}))) as { ok?: boolean; complete?: boolean; updated?: number; total?: number };
        if (res.ok && body.ok === true && body.complete === true) {
          tag = { status: 'finished', updated: Number.isFinite(body.updated) ? Number(body.updated) : null, total: Number.isFinite(body.total) ? Number(body.total) : null, at: new Date().toISOString() };
          break;
        }
        tag = { status: res.ok && body.ok === true ? 'incomplete' : 'failed', at: new Date().toISOString() };
        if (tag.status === 'failed') break;
      } catch (e: unknown) {
        const name = (e as { name?: string })?.name;
        tag = { status: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'failed', at: new Date().toISOString() };
        break;
      }
    }
  }

  // Record the outcome (fresh read; only postCommit is set).
  const status: PostCommitStatus = { byteEvent, tag };
  try {
    const { data: fresh } = await sb.from('imports').select('statement_breakdown_json').eq('id', importId).eq('user_id', userId).maybeSingle();
    const sbd = (fresh?.statement_breakdown_json && typeof fresh.statement_breakdown_json === 'object' ? fresh.statement_breakdown_json : {}) as Record<string, unknown>;
    await sb.from('imports').update({ statement_breakdown_json: { ...sbd, postCommit: status } }).eq('id', importId).eq('user_id', userId);
  } catch {
    // The handoff itself ran; only its record failed. A re-invoked commit will run it again (idempotent).
  }
  return status;
}
