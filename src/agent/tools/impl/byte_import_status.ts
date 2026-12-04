import { z } from 'zod';
import { Result, Ok, Err } from '../../../types/result';
import { getSupabaseServerClient } from '../../../server/db';
import { readinessView } from '../../../../netlify/functions/_shared/readinessView';
import {
  verificationHeadline, transactionCheckLine, pagesReadLine, currencyLine, dateBasisLine, dateLabel, VERIFICATION_FOOTER,
} from '../../../shared/verificationWording';
import { customerLocalDateTime, profileTimeZone } from '../../../shared/customer-local-time';

/** At most this many not-yet-imported statements are evaluated for held / awaiting (else those counts are null). */
const MAX_READINESS_EVALUATIONS = 20;

export const id = 'byte_import_status';

/**
 * Byte's read-only import status (owner "BYTE CHAT DESIGN DECISIONS" 2026-11-28: read-only intelligence
 * from existing server evidence — statement history, actual processing status, hold and failure
 * reasons, page completeness, reconciliation, coverage. "No invented results; no unnecessary raw text.")
 * Design: AI Architecture HQ BYTE_CHAT_CAPABILITY_AUDIT_AND_DESIGN.md §6.2.
 *
 * It reports what the server RECORDED per import, and "not recorded" otherwise. It returns NO money
 * figures (so nothing here can be quoted as a total) and never document text. Customer-scoped;
 * removed imports and chat documents are excluded.
 */
export const inputSchema = z.object({
  importId: z.string().uuid().optional(),
  limit: z.number().int().min(1).max(20).optional().default(10),
});

const reasonSchema = z.object({ code: z.string(), message: z.string() }).nullable();
export const outputSchema = z.object({
  complete: z.boolean(),
  imports: z.array(z.object({
    importId: z.string(),
    fileName: z.string().nullable(),
    uploadedAt: z.string().nullable(),
    /** Batch 1b: the upload date/time in the CUSTOMER's time zone (say this one to the customer, never uploadedAt). */
    uploadedLocal: z.string(),
    status: z.string(),
    statusLabel: z.string(),
    transactionsCommitted: z.number().nullable(),
    institution: z.string().nullable(),
    accountLast4: z.string().nullable(),
    period: z.object({ start: z.string().nullable(), end: z.string().nullable() }),
    held: reasonSchema,
    pages: z.object({ read: z.number(), total: z.number(), complete: z.boolean() }).nullable(),
    currency: z.object({ code: z.string().nullable(), basis: z.string() }).nullable(),
    printedTotals: z.object({ comparison: z.string(), sources: z.array(z.string()), rowsSource: z.string().nullable() }).nullable(),
    /**
     * The SAME server readiness the approval card shows (readinessView), worded by the shared verificationWording /
     * holdSentence functions; only for imports not yet committed. null = not evaluated (committed, or unavailable).
     */
    readiness: z.object({
      state: z.string(),
      headline: z.string(),
      lines: z.array(z.string()),
      dateLabel: z.string(),
      hold: z.object({ sentence: z.string(), action: z.string() }).nullable(),
      rereadsRemaining: z.number().nullable(),
      footer: z.string(),
    }).nullable().optional(),
  })),
  /**
   * Batch 1b (owner GO 2026-12-04): authoritative counts over ALL the customer's non-removed imports (not just the
   * listed ones), so Byte states counts the tool returned instead of counting or adding them itself. `held` and
   * `awaitingApproval` use the same server readiness as the approval card; null = not evaluated (say so).
   */
  totals: z.object({
    uploaded: z.number(),
    committed: z.number(),
    notImported: z.number(),
    held: z.number().nullable(),
    awaitingApproval: z.number().nullable(),
    transactionsCommitted: z.number(),
    timeZone: z.string().nullable(),
  }).nullable(),
  note: z.string(),
});

export type Input = z.infer<typeof inputSchema>;
export type Output = z.infer<typeof outputSchema>;

/** Customer wording per recorded status. Anything unknown is reported as-is, never guessed. */
export const IMPORT_STATUS_LABEL: Readonly<Record<string, string>> = {
  committed: 'Imported',
  // Byte Batch 1 (owner GO 2026-12-03): 'parsed' was shown raw. It means read but not imported yet; whether it is
  // ready or held, and why, comes only from readinessView (this tool's `readiness`), never from this label.
  parsed: 'Read — not imported yet',
  ready: 'Ready for your approval',
  parsed_unreconciled: "Held — the statement's totals didn't match the transactions read",
  needs_review: 'Needs your review',
  processing: 'Processing',
  failed: "Couldn't be processed",
  discarded: 'Removed',
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export async function execute(input: Input, ctx: { userId: string }): Promise<Result<Output>> {
  try {
    const supabase = getSupabaseServerClient();
    let q = supabase
      .from('imports')
      .select('id, filename, created_at, status, committed_count, issuer, error, document_id, statement_breakdown_json, deleted_at')
      .eq('user_id', ctx.userId)
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(input.importId ? 1 : Math.min(20, Math.max(1, input.limit ?? 10)));
    if (input.importId) q = q.eq('id', input.importId);
    const { data: imports, error } = await q;
    if (error) {
      return Ok({ complete: false, imports: [], totals: null, note: 'Import status is unavailable right now. Say so; do not guess.' });
    }

    // Batch 1b: every non-removed import (owner-scoped) for the authoritative totals, and the customer's time zone.
    const [{ data: allImports, error: allErr }, { data: profile }] = await Promise.all([
      supabase.from('imports').select('id, status, committed_count')
        .eq('user_id', ctx.userId).is('deleted_at', null).limit(1000),
      supabase.from('profiles').select('time_zone, metadata').eq('id', ctx.userId).maybeSingle(),
    ]);
    const timeZone = profileTimeZone(profile as { time_zone?: unknown; metadata?: unknown } | null);

    // page coverage lives on the document (owner-scoped; chat documents are never imports)
    const docIds = [...new Set((imports || []).map(i => i.document_id).filter((d): d is string => typeof d === 'string'))];
    const coverage = new Map<string, Obj | null>();
    let docsComplete = true;
    if (docIds.length > 0) {
      const { data: docs, error: docErr } = await supabase
        .from('user_documents')
        .select('id, extracted_data')
        .eq('user_id', ctx.userId)
        .in('id', docIds);
      if (docErr) docsComplete = false;
      for (const d of docs || []) coverage.set(String(d.id), obj(obj(d.extracted_data)?.pageCoverage));
    }

    const rows = (imports || []).map(i => {
      const sbd = obj(i.statement_breakdown_json) || {};
      const meta = obj(sbd.statement_meta) || {};
      const check = obj(sbd.printedTotalsCheck);
      const cur = obj(sbd.statementCurrency);
      const cov = typeof i.document_id === 'string' ? coverage.get(i.document_id) ?? null : null;
      const status = str(i.status) ?? 'unknown';
      const heldStatuses = new Set(['parsed_unreconciled', 'needs_review', 'failed']);
      const pagesRead = num(cov?.pagesRead); const pagesTotal = num(cov?.pagesTotal);
      return {
        importId: String(i.id),
        fileName: str(i.filename),
        uploadedAt: str(i.created_at),
        uploadedLocal: customerLocalDateTime(i.created_at, timeZone),
        status,
        statusLabel: IMPORT_STATUS_LABEL[status] ?? status,
        transactionsCommitted: status === 'committed' ? num(i.committed_count) : null,
        institution: str(i.issuer) ?? str(meta.issuer),
        accountLast4: str(meta.account_last4),
        period: { start: str(meta.period_start), end: str(meta.period_end) },
        held: heldStatuses.has(status)
          ? { code: str(i.error) ?? status, message: IMPORT_STATUS_LABEL[status] ?? status }
          : null,
        pages: pagesRead !== null && pagesTotal !== null
          ? { read: pagesRead, total: pagesTotal, complete: cov?.incomplete !== true && pagesRead >= pagesTotal }
          : null,
        currency: cur ? { code: str(cur.code), basis: str(cur.basis) ?? 'not recorded' } : null,
        printedTotals: check
          ? { comparison: str(check.comparison) ?? 'not recorded', sources: Array.isArray(check.sources) ? check.sources.map(String) : [], rowsSource: str(check.rowsSource) }
          : null,
      };
    });

    // Owner FINAL BYTE INTEGRATION (2026-11-29): Byte reports the same readiness and wording as the card.
    // The user id is ONLY ctx.userId (the authenticated conversation owner; the tool input has no user id), so
    // readinessView's reads stay scoped to this customer (AI Architecture HQ condition).
    type ReadinessOut = {
      state: string; headline: string; lines: string[]; dateLabel: string;
      hold: { sentence: string; action: string } | null; rereadsRemaining: number | null; footer: string;
    };
    const evaluate = async (importId: string): Promise<ReadinessOut | null> => {
      try {
        const v = await readinessView(supabase as never, importId, ctx.userId);
        if (!v || 'error' in v) return null;
        const r = v.readiness;
        const basis = (r.evidence as { dateBasis?: string | null }).dateBasis ?? null;
        const lines = [
          transactionCheckLine(r.evidence.transactionMatch ?? null),
          pagesReadLine(r.evidence.pages),
          currencyLine(r.evidence.currency),
          dateBasisLine(basis),
        ].filter((l): l is string => typeof l === 'string' && l.length > 0);
        return {
          state: r.state,
          headline: verificationHeadline({ state: r.state as never, verification: r.verification as never }),
          lines,
          dateLabel: dateLabel(basis),
          hold: v.hold ? { sentence: String((v.hold as { sentence?: unknown }).sentence ?? ''), action: String((v.hold as { action?: unknown }).action ?? 'none') } : null,
          rereadsRemaining: typeof v.rereadsRemaining === 'number' ? v.rereadsRemaining : null,
          footer: VERIFICATION_FOOTER,
        };
      } catch {
        return null;
      }
    };

    // Readiness is evaluated ONCE per not-yet-imported statement and shared by the listed rows and the totals.
    const all = allErr ? null : (allImports || []);
    const notCommittedIds = Array.from(new Set([
      ...rows.filter(r => r.status !== 'committed').map(r => r.importId),
      ...(all || []).filter(i => str(i.status) !== 'committed').map(i => String(i.id)),
    ]));
    const readinessById = new Map<string, ReadinessOut | null>();
    let readinessComplete = true;
    for (const importId of notCommittedIds.slice(0, MAX_READINESS_EVALUATIONS)) {
      const r = await evaluate(importId);
      if (!r) readinessComplete = false;
      readinessById.set(importId, r);
    }
    if (notCommittedIds.length > MAX_READINESS_EVALUATIONS) readinessComplete = false;

    for (const row of rows as Array<typeof rows[number] & { readiness?: unknown }>) {
      row.readiness = row.status === 'committed' ? null : (readinessById.get(row.importId) ?? null);
    }

    let totals: Output['totals'] = null;
    if (all) {
      const committed = all.filter(i => str(i.status) === 'committed');
      const notCommitted = all.filter(i => str(i.status) !== 'committed');
      const heldStatuses = new Set(['parsed_unreconciled', 'needs_review', 'failed']);
      const allEvaluated = notCommitted.every(i => readinessById.has(String(i.id)) && readinessById.get(String(i.id)) !== null
        || heldStatuses.has(String(i.status)) || str(i.status) === 'processing');
      let held = 0;
      let awaiting = 0;
      for (const i of notCommitted) {
        const status = str(i.status) ?? '';
        if (status === 'processing') continue;
        const r = readinessById.get(String(i.id));
        if (heldStatuses.has(status) || (r && r.hold)) held++;
        else if (r) awaiting++;
      }
      totals = {
        uploaded: all.length,
        committed: committed.length,
        notImported: notCommitted.length,
        held: allEvaluated ? held : null,
        awaitingApproval: allEvaluated ? awaiting : null,
        transactionsCommitted: committed.reduce((s, i) => s + (num(i.committed_count) ?? 0), 0),
        timeZone,
      };
    }

    return Ok({
      complete: docsComplete && readinessComplete && totals !== null,
      imports: rows,
      totals,
      note: 'Recorded server status only. null = not recorded for that import — say "not recorded", never guess. '
        + 'For how many statements were uploaded, imported, held or awaiting approval, and how many transactions were '
        + 'committed in total, quote `totals` (never count or add them yourself). For dates, say `uploadedLocal` '
        + '(the customer\'s time zone), never `uploadedAt`. '
        + 'This tool has no money figures; for amounts use the verified financial tools.',
    });
  } catch (e) {
    return Err(e as Error);
  }
}
