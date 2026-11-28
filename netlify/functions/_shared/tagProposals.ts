/**
 * T-ACT-SAFE — Tag's AI-initiated changes as server proposals (owner GO 2026-11-25, Tag HQ).
 *
 * Merchant rules, bulk category moves and merchant renames used to be executed by Tag's chat model
 * directly, guarded only by prompt instructions. They now follow the SAME architecture as the
 * single-transaction change (T-H1b / T-LIVE-02): the tool call only PROPOSES; the server composes the
 * exact action with the verified affected count and stores it with a signed 'proposed' receipt; the
 * customer's explicit "yes" (tag-action commit_proposal) binds to that immediately preceding proposal,
 * re-checks the scope (stale → nothing changes) and executes owner-scoped writes.
 *
 * Owner requirements honoured here:
 *  - exact action + affected count before confirmation; future rules distinguished from changes to
 *    existing transactions; a rule NEVER touches existing transactions unless that was proposed;
 *  - protected classifications (PROTECTED_SOURCES: verified customer edits AND protected-but-unverified
 *    labels, plus NULL/unknown real categories) are never moved — and never described as customer-approved;
 *  - stale scope (different rows / count than proposed) is rejected;
 *  - renames change merchant_name only; the imported `merchant` and `description` are kept;
 *  - every read and write is scoped to the verified user.
 * No merchant names or amounts are logged here.
 */
import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { pagedSelectAll, type PagedQuery } from '../../../src/shared/paged-select';
import { PROTECTED_SOURCES } from '../../../src/shared/tag-status';
import { resolveCategoryRequest, TAG_CATEGORIES } from './tagCategories.js';
import { computeImportSuggestions } from './tagImportSuggestions.js';
import { AUTO_UPDATE_SOURCE_FILTER, AUTO_UPDATE_CATEGORY_FILTER } from './categorySource.js';

export const TAG_RULE_ACTION = 'save_merchant_rule';
export const TAG_BULK_ACTION = 'bulk_move_category';
export const TAG_RENAME_ACTION = 'rename_merchant';
/** category_source for a Tag change the customer explicitly confirmed (signed receipt). */
export const TAG_CONFIRMED_SOURCE = 'tag_confirmed';
/** Owner GO 2026-11-25: "Apply suggestions" after an import is a confirmed bulk change. */
export const TAG_SUGGESTIONS_ACTION = 'apply_import_suggestions';
/** Integrity Engine revert_correction (non-migration; owner GO 2026-11-27): undo one confirmed Tag change. */
export const TAG_REVERT_ACTION = 'revert_tag_change';
export const TAG_PROPOSAL_ACTIONS: ReadonlyArray<string> = [TAG_RULE_ACTION, TAG_BULK_ACTION, TAG_RENAME_ACTION, TAG_SUGGESTIONS_ACTION, TAG_REVERT_ACTION];

/** Tool name (tag-copilot) → action name (receipt). */
export const TOOL_TO_ACTION: Readonly<Record<string, string>> = {
  set_category_rule: TAG_RULE_ACTION,
  bulk_recategorize: TAG_BULK_ACTION,
  rename_merchant: TAG_RENAME_ACTION,
};

export type ProposalSubject = Record<string, string | number | null>;

export type ActionProposalOutcome =
  | { state: 'proposed'; action: string; subject: ProposalSubject; reply: string; /** Rows matching the scope (before protection / no-op filtering). */ matched?: number; details?: ImportProposalDetails }
  | { state: 'failed'; action: string; reason: string; reply: string };

/**
 * Every proposed change of an "apply suggestions" proposal, for the customer to inspect before
 * confirming (owner decision 2026-11-26: top three examples + "View all"; coordinated with UI/UX).
 * Built in the same request, from the same rows the signed fingerprint covers; the commit recomputes
 * and rejects anything different as stale, so what is listed is exactly what "yes" can change.
 * Returned in the response only (not stored in the signed receipt / chat history).
 */
export interface ImportProposalDetails {
  /** Equals subject.fingerprint. */
  fingerprint: string;
  /** Equals subject.affected (sum of item counts). */
  total: number;
  /** Rows left alone because their category is protected. */
  protectedCount: number;
  /** Same order as the reply text. */
  items: Array<{
    merchant: string;
    count: number;
    toCategory: string;
    toSubcategory: string | null;
    fromCategories: Array<{ category: string | null; count: number }>;
    rows: Array<{ date: string | null; amount: number | null; description: string | null; fromCategory: string | null }>;
  }>;
}

/**
 * One Tag activity record in the LIVE tag_activity_log columns (AR-SCHEMA, 2026-11-26; agreed with
 * Prime HQ, whose tag_status reads change_source). change_source = the stable action name.
 * The old action_type / old_value / new_value / note keys never existed live, so no row was stored.
 */
export type TagActivityEntry = {
  change_source: string;
  change_note: string;
  merchant_name: string | null;
  previous_category: string | null;
  new_category: string | null;
  new_subcategory?: string | null;
  previous_subcategory?: string | null;
  transaction_id?: string | null;
};

/** The exact live columns a Tag activity row may contain (anything else is dropped). */
export function toActivityRow(userId: string, e: TagActivityEntry): Record<string, unknown> {
  return {
    user_id: userId, change_source: e.change_source, change_note: e.change_note, merchant_name: e.merchant_name,
    previous_category: e.previous_category, new_category: e.new_category,
    ...(e.new_subcategory !== undefined ? { new_subcategory: e.new_subcategory } : {}),
    ...(e.previous_subcategory !== undefined ? { previous_subcategory: e.previous_subcategory } : {}),
    ...(e.transaction_id !== undefined ? { transaction_id: e.transaction_id } : {}),
    created_at: new Date().toISOString(),
  };
}

export type ActionExecutionOutcome = {
  state: 'completed' | 'failed';
  action: string;
  reason?: string;
  count: number;
  reply: string;
  /** For the activity log (no amounts). LIVE tag_activity_log columns only (AR-SCHEMA 2026-11-26). */
  log?: TagActivityEntry;
  /**
   * Owner safeguard 5 (FINAL A-2, 2026-11-27): every EXISTING transaction a confirmed proposal changed,
   * with its value before the change, so the change can be reversed exactly. Only rows the database
   * confirmed were updated.
   */
  changes?: RowChange[];
};

export type RowChange = {
  transaction_id: string;
  /** Merchant renames: the merchant name before and after (the category is unchanged). */
  previous_merchant?: string | null;
  new_merchant?: string | null;
  /** category_source before the change (restored by an undo); null when unknown. */
  previous_source?: string | null;
  previous_category: string | null;
  previous_subcategory: string | null;
  new_category: string | null;
  new_subcategory: string | null;
};

const PROTECTED = new Set<string>(PROTECTED_SOURCES);
const isProtected = (source: unknown) => PROTECTED.has(String(source ?? '').trim().toLowerCase());
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const escLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
const catLabel = (c: string | null, sub: string | null) => (sub ? `${c} / ${sub}` : String(c));

/** Fingerprint of the exact rows a proposal covers (stale-scope detection). */
export function scopeFingerprint(ids: ReadonlyArray<string>): string {
  if (ids.length === 0) return 'none';
  return createHash('sha256').update([...ids].sort().join(',')).digest('hex').slice(0, 16);
}

interface ScopeRow { id: string; merchant_name?: string | null; category?: string | null; subcategory?: string | null; category_source?: string | null }
interface Scope { matched: number; eligible: string[]; kept: number; complete: boolean; previous: Map<string, { category: string | null; subcategory: string | null; source?: string | null }> }

type Params =
  | { action: typeof TAG_RULE_ACTION; merchantPattern: string; targetCategory: string; targetSubcategory: string | null; applyToExisting: boolean; exact?: boolean }
  | { action: typeof TAG_BULK_ACTION; fromCategory: string; toCategory: string; toSubcategory?: string | null }
  | { action: typeof TAG_RENAME_ACTION; fromName: string; toName: string };

/** Every row in the action's scope, owner-scoped and paged past the API row cap. */
async function readScope(sb: SupabaseClient, userId: string, p: Params): Promise<Scope> {
  const res = await pagedSelectAll<ScopeRow>(() => {
    let q = sb.from('transactions').select('id, merchant_name, category, subcategory, category_source').eq('user_id', userId);
    if (p.action === TAG_RULE_ACTION) q = q.ilike('merchant_name', p.exact ? escLike(p.merchantPattern) : `%${escLike(p.merchantPattern)}%`);
    else if (p.action === TAG_BULK_ACTION) q = q.eq('category', p.fromCategory);
    else q = q.ilike('merchant_name', escLike(p.fromName));
    return q.order('id', { ascending: true }) as unknown as PagedQuery;
  });
  if (res.error || !res.complete) return { matched: res.rowsFetched, eligible: [], kept: 0, complete: false, previous: new Map() };
  const rows = res.rows;
  let kept = 0;
  const eligible: string[] = [];
  const previous: Scope['previous'] = new Map();
  for (const r of rows) previous.set(String(r.id), { category: r.category ?? null, subcategory: r.subcategory ?? null, source: r.category_source ?? null });
  for (const r of rows) {
    if (p.action === TAG_RENAME_ACTION) {
      // A rename changes the display name only (never a category): every matching row is in scope.
      if ((r.merchant_name ?? '') !== p.toName) eligible.push(String(r.id));
      continue;
    }
    if (isProtected(r.category_source)) { kept++; continue; }
    if (p.action === TAG_RULE_ACTION) {
      const same = (r.category ?? null) === p.targetCategory && (p.targetSubcategory === null || (r.subcategory ?? null) === p.targetSubcategory);
      if (!same) eligible.push(String(r.id));
    } else {
      eligible.push(String(r.id));
    }
  }
  return { matched: rows.length, eligible, kept, complete: true, previous };
}

function paramsFromSubject(action: string, s: ProposalSubject): Params | null {
  if (action === TAG_RULE_ACTION && typeof s.merchantPattern === 'string' && typeof s.targetCategory === 'string') {
    return { action, merchantPattern: s.merchantPattern, targetCategory: s.targetCategory, targetSubcategory: typeof s.targetSubcategory === 'string' ? s.targetSubcategory : null, applyToExisting: s.applyToExisting === 'yes', exact: s.matchType === 'exact' };
  }
  if (action === TAG_BULK_ACTION && typeof s.fromCategory === 'string' && typeof s.toCategory === 'string') {
    return { action, fromCategory: s.fromCategory, toCategory: s.toCategory, toSubcategory: typeof s.toSubcategory === 'string' ? s.toSubcategory : null };
  }
  if (action === TAG_RENAME_ACTION && typeof s.fromName === 'string' && typeof s.toName === 'string') {
    return { action, fromName: s.fromName, toName: s.toName };
  }
  return null;
}

const failed = (action: string, reason: string, reply: string): ActionProposalOutcome => ({ state: 'failed', action, reason, reply });
const INCOMPLETE = "I couldn't read all of the affected transactions just now, so I haven't proposed anything. Please try again in a moment.";

function categoryProblem(res: ReturnType<typeof resolveCategoryRequest>): string | null {
  if (res.status === 'ambiguous') return `"${res.requested}" could mean ${res.candidates.map(c => `**${c}**`).join(' or ')}. Which one should I use?`;
  if (res.status === 'unknown') return `I don't have a "${res.requested}" category. Which of these fits best: ${TAG_CATEGORIES.filter(c => c !== 'Income' && c !== 'Transfers').join(', ')}?`;
  return null;
}

/**
 * Build Tag's proposal for one of the three actions from the model's tool input. Read-only: no
 * transaction, rule or memory is written here.
 */
export async function buildActionProposal(
  sb: SupabaseClient,
  userId: string,
  tool: string,
  input: Record<string, unknown>,
): Promise<ActionProposalOutcome> {
  const action = TOOL_TO_ACTION[tool];
  if (!action) return failed('unknown', 'unknown_tool', "I can't do that one, so nothing has changed.");
  try {
    if (action === TAG_RULE_ACTION) {
      const vendor = String(input.vendor ?? '').trim().slice(0, 80);
      if (vendor.length < 2) return failed(action, 'missing_merchant', 'Which merchant should the rule be for?');
      const res = resolveCategoryRequest(`${String(input.category ?? '').trim()}${input.subcategory ? ` > ${String(input.subcategory).trim()}` : ''}`);
      const problem = categoryProblem(res);
      if (problem || (res.status !== 'exact' && res.status !== 'closest')) return failed(action, 'category_unresolved', problem || 'Which category should I use?');
      const merchantPattern = vendor.toUpperCase();
      // Keep an existing rule's subcategory when none was named (never silently drop it).
      let targetSubcategory = res.subcategory;
      if (!targetSubcategory) {
        const { data: existing } = await sb.from('category_rules').select('category, subcategory')
          .eq('user_id', userId).eq('merchant_pattern', merchantPattern).limit(1).maybeSingle();
        if (existing?.subcategory && existing.category === res.category) targetSubcategory = String(existing.subcategory);
      }
      const applyToExisting = input.applyToExisting === true;
      // 'exact' only when a caller passes an exact merchant name (e.g. a suggestion chip); default contains.
      const exact = input.matchType === 'exact';
      const p: Params = { action: TAG_RULE_ACTION, merchantPattern, targetCategory: res.category, targetSubcategory, applyToExisting, exact };
      const scope = await readScope(sb, userId, p);
      if (!scope.complete) return failed(action, 'scope_incomplete', INCOMPLETE);
      const target = catLabel(res.category, targetSubcategory);
      const note = res.status === 'closest' ? `There's no "${res.requested}" category — the closest is **${res.category}**.\n\n` : '';
      const keptLine = scope.kept > 0 ? ` (${plural(scope.kept, 'transaction')} with a protected category (set by you, or of unverified origin) will stay as they are)` : '';
      const reply = applyToExisting
        ? `${note}Save a rule so **future imports** matching "${vendor}" are categorized as **${target}**, AND change **${scope.eligible.length}** of your **existing** "${vendor}" ${scope.eligible.length === 1 ? 'transaction' : 'transactions'} to **${target}** now${keptLine}? Say yes to confirm.`
        : `${note}Save a rule so **future imports** matching "${vendor}" are categorized as **${target}**? This does **not** change your ${plural(scope.matched, 'existing transaction')} matching "${vendor}" — tell me if you want those changed too. Say yes to confirm.`;
      return {
        state: 'proposed', action, reply, matched: scope.matched,
        subject: {
          merchantPattern, targetCategory: res.category, targetSubcategory, applyToExisting: applyToExisting ? 'yes' : 'no', matchType: exact ? 'exact' : 'contains',
          affected: applyToExisting ? scope.eligible.length : 0,
          fingerprint: applyToExisting ? scopeFingerprint(scope.eligible) : 'rule_only',
        },
      };
    }

    if (action === TAG_BULK_ACTION) {
      const from = resolveCategoryRequest(String(input.from_category ?? ''));
      const to = resolveCategoryRequest(String(input.to_category ?? ''));
      if (from.status !== 'exact') return failed(action, 'category_unresolved', 'Which category should I move transactions out of? Please use the category name exactly as it appears.');
      const problem = categoryProblem(to);
      if (problem || (to.status !== 'exact' && to.status !== 'closest')) return failed(action, 'category_unresolved', problem || 'Which category should they move to?');
      if (from.category === to.category) return failed(action, 'same_category', `Those are both **${from.category}**, so there's nothing to move.`);
      const p: Params = { action: TAG_BULK_ACTION, fromCategory: from.category, toCategory: to.category, toSubcategory: to.subcategory ?? null };
      const scope = await readScope(sb, userId, p);
      if (!scope.complete) return failed(action, 'scope_incomplete', INCOMPLETE);
      if (scope.eligible.length === 0) {
        return failed(action, 'nothing_to_move', scope.kept > 0
          ? `All ${plural(scope.kept, 'transaction')} in **${from.category}** have a protected category (set by you, or of unverified origin), so I'll leave them as they are.`
          : `There are no transactions in **${from.category}** to move.`);
      }
      const note = to.status === 'closest' ? `There's no "${to.requested}" category — the closest is **${to.category}**.\n\n` : '';
      const keptLine = scope.kept > 0 ? ` ${plural(scope.kept, 'transaction')} in ${from.category} with a protected category (set by you, or of unverified origin) will stay as they are.` : '';
      return {
        state: 'proposed', action,
        reply: `${note}Move **${scope.eligible.length}** existing ${scope.eligible.length === 1 ? 'transaction' : 'transactions'} from **${from.category}** to **${catLabel(to.category, to.subcategory ?? null)}**?${keptLine} This changes existing transactions only — no rule is saved for future imports. Say yes to confirm.`,
        subject: { fromCategory: from.category, toCategory: to.category, ...(to.subcategory ? { toSubcategory: to.subcategory } : {}), affected: scope.eligible.length, fingerprint: scopeFingerprint(scope.eligible) },
      };
    }

    // rename
    const fromName = String(input.from_name ?? '').trim().slice(0, 120);
    const toName = String(input.to_name ?? '').trim().slice(0, 120);
    if (!fromName || !toName) return failed(action, 'missing_name', 'Which merchant name should I change, and to what?');
    if (fromName === toName) return failed(action, 'same_name', "That's already the name, so there's nothing to change.");
    const p: Params = { action: TAG_RENAME_ACTION, fromName, toName };
    const scope = await readScope(sb, userId, p);
    if (!scope.complete) return failed(action, 'scope_incomplete', INCOMPLETE);
    if (scope.eligible.length === 0) return failed(action, 'nothing_to_rename', `I didn't find any transactions named exactly "${fromName}", so nothing has changed.`);
    return {
      state: 'proposed', action,
      reply: `Rename **${scope.eligible.length}** ${scope.eligible.length === 1 ? 'transaction' : 'transactions'} from "${fromName}" to "${toName}"? Only the displayed merchant name changes — the original imported description is kept for your records, and categories and rules are not changed. Say yes to confirm.`,
      subject: { fromName, toName, affected: scope.eligible.length, fingerprint: scopeFingerprint(scope.eligible) },
    };
  } catch {
    return failed(action, 'preview_error', 'Something went wrong checking your transactions, so nothing has changed. Try again?');
  }
}

const suggestionFingerprint = (groups: Array<{ ids: string[]; category: string; subcategory: string | null }>) =>
  scopeFingerprint(groups.flatMap(g => g.ids.map(id => `${id}:${g.category}:${g.subcategory ?? ''}`)));

/**
 * "Apply Tag's suggestions" for one import as a signed proposal: the server computes the suggestions
 * itself (never the browser's id / category list), states the exact count, and fingerprints every
 * id + target category so the confirmation re-checks the exact same change.
 */
export async function buildImportSuggestionsProposal(sb: SupabaseClient, userId: string, importId: string): Promise<ActionProposalOutcome> {
  const action = TAG_SUGGESTIONS_ACTION;
  try {
    const sug = await computeImportSuggestions(sb, userId, importId);
    if (!sug.complete) return failed(action, 'scope_incomplete', INCOMPLETE);
    const affected = sug.groups.reduce((n, g) => n + g.count, 0);
    if (affected === 0) return failed(action, 'nothing_to_apply', "There are no suggestions to apply for this statement, so nothing has changed.");
    const kept = sug.skippedProtected > 0 ? ` ${plural(sug.skippedProtected, 'transaction')} with a protected category (set by you, or of unverified origin) will stay as they are.` : '';
    const fingerprint = suggestionFingerprint(sug.groups);
    const top = sug.groups.slice(0, 3).map(g => `${g.merchant_name} → ${catLabel(g.category, g.subcategory)} (${g.count})`).join('; ');
    return {
      state: 'proposed', action, matched: affected,
      reply: `Apply Tag's suggestions to **${affected}** ${affected === 1 ? 'transaction' : 'transactions'} from this statement (${plural(sug.groups.length, 'merchant')}: ${top}${sug.groups.length > 3 ? '; …' : ''})?${kept} No rules are saved. Say yes to confirm.`,
      subject: { importId, affected, groups: sug.groups.length, fingerprint },
      details: {
        fingerprint, total: affected, protectedCount: sug.skippedProtected,
        items: sug.groups.map(g => {
          const from = new Map<string | null, number>();
          for (const r of g.rows) from.set(r.fromCategory, (from.get(r.fromCategory) ?? 0) + 1);
          return {
            merchant: g.merchant_name, count: g.count, toCategory: g.category, toSubcategory: g.subcategory,
            fromCategories: [...from.entries()].map(([category, count]) => ({ category, count })),
            rows: g.rows.map(r => ({ date: r.date, amount: r.amount, description: r.description, fromCategory: r.fromCategory })),
          };
        }),
      },
    };
  } catch {
    return failed(action, 'preview_error', 'Something went wrong checking your transactions, so nothing has changed. Try again?');
  }
}

/** Same subject (every key and value), e.g. the client's echo vs the signed proposal. */
export function sameProposalSubject(a: ProposalSubject | undefined, b: ProposalSubject | undefined): boolean {
  if (!a || !b) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if ((a[k] ?? null) !== (b[k] ?? null)) return false;
  return true;
}

const CHUNK = 200;

/**
 * AI Architecture HQ ruling (Integrity Engine Part 2 §9, 2026-11-27): no change ships without its record.
 * Without a migration (no atomic database function), the change FAILS CLOSED: for each chunk the
 * per-row history is written FIRST; if that write fails, the chunk is not updated (the customer is told
 * nothing changed). The guarded update then runs; any row it did not change (protected meanwhile,
 * already changed, or an update error) has its history record VOIDED ('<action>.row.void'), so the
 * history never claims a change that did not happen. A failed void is reported in `voidFailed`.
 */
export type HistoryContext = { action: string; receiptRef: string | null };
type HistoryResult = { count: number; ids: string[]; error: boolean; historyFailed: boolean; voidFailed: number };

export async function historyFirstUpdate(
  sb: SupabaseClient, userId: string, ids: string[], payload: Record<string, unknown>,
  opts: { gapOnly?: boolean; renameOnly?: boolean },
  history: HistoryContext,
  describe: (id: string) => RowChange,
): Promise<HistoryResult> {
  let count = 0; let voidFailed = 0;
  const done: string[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const rows = chunk.map(id => {
      const c = describe(id);
      return toActivityRow(userId, {
        change_source: `${history.action}.row`,
        change_note: c.new_merchant !== undefined
          ? `Before this change (receipt ${history.receiptRef ?? 'unknown'}; prev_source=${c.previous_source ?? 'none'}); merchant renamed`
          : `Before this change (receipt ${history.receiptRef ?? 'unknown'}; prev_source=${c.previous_source ?? 'none'}); reversible`,
        merchant_name: c.new_merchant !== undefined ? (c.previous_merchant ?? null) : null, transaction_id: id,
        previous_category: c.previous_category, previous_subcategory: c.previous_subcategory,
        new_category: c.new_category, new_subcategory: c.new_subcategory,
      });
    });
    // 1. History first. No record → no change.
    const { data: written, error: histErr } = await sb.from('tag_activity_log').insert(rows).select('id, transaction_id');
    if (histErr || !Array.isArray(written) || written.length !== rows.length) {
      return { count, ids: done, error: false, historyFailed: true, voidFailed };
    }
    const historyIdByTx = new Map((written as Array<{ id: unknown; transaction_id: unknown }>).map(w => [String(w.transaction_id), String(w.id)]));
    // 2. The guarded update (the same conditions as before).
    let q = sb.from('transactions').update(payload).in('id', chunk).eq('user_id', userId);
    // A rename never changes a category, so a protected category is no reason to skip it.
    if (!opts.renameOnly) q = q.or(AUTO_UPDATE_SOURCE_FILTER);
    if (opts.gapOnly) q = q.or(AUTO_UPDATE_CATEGORY_FILTER);
    const { data, error } = await q.select('id');
    const got = !error && Array.isArray(data) ? (data as Array<{ id: unknown }>).map(r => String(r.id)) : [];
    done.push(...got); count += got.length;
    // 3. Void the records of rows that did not change.
    const changed = new Set(got);
    const voidIds = chunk.filter(id => !changed.has(id)).map(id => historyIdByTx.get(id)).filter((v): v is string => !!v);
    if (voidIds.length > 0) {
      const { error: voidErr } = await sb.from('tag_activity_log').update({ change_source: `${history.action}.row.void`, change_note: 'Not applied (row unchanged); kept for the record' })
        .in('id', voidIds).eq('user_id', userId);
      if (voidErr) { voidFailed += voidIds.length; console.warn('[tagProposals] could not void unapplied history records'); }
    }
    if (error) return { count, ids: done, error: true, historyFailed: false, voidFailed };
  }
  return { count, ids: done, error: false, historyFailed: false, voidFailed };
}

/** Sources Tag itself writes on a confirmed change (an undo only touches rows Tag still owns). */
const TAG_WRITTEN_SOURCES = new Set(['tag_chat', 'tag_rule', TAG_CONFIRMED_SOURCE]);
const RECEIPT_REF = /^[A-Za-z0-9_-]{3,80}$/;
type RevertRecord = { transaction_id: string; previous_category: string | null; previous_subcategory: string | null; previous_source: string | null; new_category: string | null; new_subcategory: string | null; current_source?: string | null };
type RevertScope = { complete: boolean; eligible: RevertRecord[]; kept: number; total: number };

/** The rows a confirmed change (by its receipt) moved, still exactly as Tag left them. */
async function readRevertScope(sb: SupabaseClient, userId: string, receiptRef: string): Promise<RevertScope> {
  const hist = await pagedSelectAll<{ id: string; transaction_id: string | null; change_source: string | null; change_note: string | null; previous_category: string | null; previous_subcategory: string | null; new_category: string | null; new_subcategory: string | null }>(() =>
    sb.from('tag_activity_log')
      .select('id, transaction_id, change_source, change_note, previous_category, previous_subcategory, new_category, new_subcategory')
      .eq('user_id', userId)
      .like('change_note', `%(receipt ${receiptRef};%`)
      .order('id', { ascending: true }) as unknown as PagedQuery);
  if (hist.error || !hist.complete) return { complete: false, eligible: [], kept: 0, total: 0 };
  const recs = new Map<string, RevertRecord>();
  for (const h of hist.rows) {
    const src = String(h.change_source ?? '');
    if (!h.transaction_id || !src.endsWith('.row') || src === 'user_edit.row' || src === 'type_fix.row' || src === `${TAG_RENAME_ACTION}.row` || src.startsWith(`${TAG_REVERT_ACTION}.`)) continue;
    const ps = /prev_source=([^);\s]+)/.exec(String(h.change_note ?? ''));
    recs.set(String(h.transaction_id), {
      transaction_id: String(h.transaction_id), previous_category: h.previous_category, previous_subcategory: h.previous_subcategory,
      previous_source: ps && ps[1] !== 'none' ? ps[1] : null, new_category: h.new_category, new_subcategory: h.new_subcategory,
    });
  }
  const ids = [...recs.keys()];
  if (ids.length === 0) return { complete: true, eligible: [], kept: 0, total: 0 };
  const current = new Map<string, { category: string | null; subcategory: string | null; category_source: string | null }>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await sb.from('transactions').select('id, category, subcategory, category_source').eq('user_id', userId).in('id', ids.slice(i, i + CHUNK));
    if (error) return { complete: false, eligible: [], kept: 0, total: 0 };
    for (const r of (data ?? []) as Array<{ id: unknown; category: string | null; subcategory: string | null; category_source: string | null }>) current.set(String(r.id), r);
  }
  const eligible: RevertRecord[] = [];
  let kept = 0;
  for (const rec of recs.values()) {
    const cur = current.get(rec.transaction_id);
    // Only rows still exactly as the confirmed change left them, and still Tag's (not edited since).
    const untouched = cur && cur.category === rec.new_category && (cur.subcategory ?? null) === (rec.new_subcategory ?? null) && TAG_WRITTEN_SOURCES.has(String(cur.category_source ?? ''));
    if (untouched) eligible.push({ ...rec, current_source: cur!.category_source ?? null }); else kept++;
  }
  eligible.sort((a, b) => a.transaction_id.localeCompare(b.transaction_id));
  return { complete: true, eligible, kept, total: recs.size };
}

export async function buildRevertProposal(sb: SupabaseClient, userId: string, receiptRef: string): Promise<ActionProposalOutcome> {
  const action = TAG_REVERT_ACTION;
  if (!RECEIPT_REF.test(receiptRef)) return failed(action, 'invalid_receipt', "I couldn't find that change, so nothing has changed.");
  try {
    const scope = await readRevertScope(sb, userId, receiptRef);
    if (!scope.complete) return failed(action, 'scope_incomplete', INCOMPLETE);
    if (scope.total === 0) return failed(action, 'nothing_to_undo', "I couldn't find a recorded change for that confirmation, so there's nothing to undo.");
    if (scope.eligible.length === 0) return failed(action, 'nothing_to_undo', `All ${plural(scope.total, 'transaction')} from that change have been changed again since, so I'll leave them as they are.`);
    const keptLine = scope.kept > 0 ? ` ${plural(scope.kept, 'transaction')} changed again since will stay as they are.` : '';
    return {
      state: 'proposed', action, matched: scope.eligible.length,
      reply: `Undo that change for **${scope.eligible.length}** ${scope.eligible.length === 1 ? 'transaction' : 'transactions'}, putting back the categories they had before?${keptLine} Say yes to confirm.`,
      subject: { receiptRef, affected: scope.eligible.length, fingerprint: scopeFingerprint(scope.eligible.map(e => e.transaction_id)) },
    };
  } catch {
    return failed(action, 'preview_error', 'Something went wrong checking that change, so nothing has changed. Try again?');
  }
}

async function executeRevert(sb: SupabaseClient, userId: string, subject: ProposalSubject, hist: HistoryContext): Promise<ActionExecutionOutcome> {
  const action = TAG_REVERT_ACTION;
  const receiptRef = typeof subject.receiptRef === 'string' ? subject.receiptRef : '';
  if (!RECEIPT_REF.test(receiptRef)) return { state: 'failed', action, reason: 'invalid_proposal', count: 0, reply: "I couldn't read that proposal, so nothing has changed." };
  const scope = await readRevertScope(sb, userId, receiptRef);
  if (!scope.complete) return { state: 'failed', action, reason: 'scope_incomplete', count: 0, reply: INCOMPLETE.replace("haven't proposed anything", "haven't changed anything") };
  if (scope.eligible.length !== Number(subject.affected) || scopeFingerprint(scope.eligible.map(e => e.transaction_id)) !== subject.fingerprint) {
    return { state: 'failed', action, reason: 'stale', count: 0, reply: 'Those transactions changed since I proposed the undo, so I didn\'t change anything. Want me to check again?' };
  }
  let count = 0;
  const changes: RowChange[] = [];
  for (const rec of scope.eligible) {
    // History first (Part 2 §9): the undo is itself recorded before it happens.
    const { data: written, error: histErr } = await sb.from('tag_activity_log').insert(toActivityRow(userId, {
      change_source: `${action}.row`, change_note: `Undo of receipt ${receiptRef} (receipt ${hist.receiptRef ?? 'unknown'}; prev_source=${rec.current_source ?? 'none'}); reversible`,
      merchant_name: null, transaction_id: rec.transaction_id,
      previous_category: rec.new_category, previous_subcategory: rec.new_subcategory, new_category: rec.previous_category, new_subcategory: rec.previous_subcategory,
    })).select('id').maybeSingle();
    const histId = !histErr && written && (written as { id?: unknown }).id !== undefined ? String((written as { id: unknown }).id) : null;
    if (!histId) {
      return count === 0
        ? { state: 'failed', action, reason: 'history_not_saved', count: 0, reply: HISTORY_FAILED_REPLY }
        : { state: 'failed', action, reason: 'partial', count, changes, reply: `I undid ${count} of ${scope.eligible.length} before I couldn't save the record of the rest, so I stopped.` };
    }
    let q = sb.from('transactions').update({
      category: rec.previous_category, subcategory: rec.previous_subcategory, category_source: rec.previous_source ?? 'tag_revert', updated_at: new Date().toISOString(),
    }).eq('id', rec.transaction_id).eq('user_id', userId);
    // Re-checked in the write: only if the row is still exactly as the confirmed change left it.
    q = rec.new_category === null ? q.is('category', null) : q.eq('category', rec.new_category);
    q = q.in('category_source', [...TAG_WRITTEN_SOURCES]);
    const { data, error } = await q.select('id');
    const ok = !error && Array.isArray(data) && data.length === 1;
    if (!ok) {
      await sb.from('tag_activity_log').update({ change_source: `${action}.row.void`, change_note: 'Not applied (row unchanged); kept for the record' }).eq('id', histId).eq('user_id', userId);
      continue;
    }
    count++;
    changes.push({ transaction_id: rec.transaction_id, previous_category: rec.new_category, previous_subcategory: rec.new_subcategory, new_category: String(rec.previous_category ?? ''), new_subcategory: rec.previous_subcategory });
  }
  return {
    state: 'completed', action, count, changes,
    reply: count === scope.eligible.length
      ? `Done — undid that change for **${count}** ${count === 1 ? 'transaction' : 'transactions'}; they have their earlier categories again.`
      : `Undid that change for **${count}** of ${scope.eligible.length} transactions; the rest changed in the meantime and were left as they are.`,
    log: { change_source: action, merchant_name: null, previous_category: null, new_category: null, change_note: `Undid receipt ${receiptRef} for ${count} transactions (customer confirmed)` },
  };
}

const HISTORY_FAILED_REPLY = "I couldn't save the record of this change, so I didn't change anything. Please try again.";

function rowChanges(ids: ReadonlyArray<string>, previous: Scope['previous'], category: string, subcategory: string | null, keepSub: boolean): RowChange[] {
  return ids.map(id => {
    const prev = previous.get(id) ?? { category: null, subcategory: null, source: null };
    return { transaction_id: id, previous_category: prev.category, previous_subcategory: prev.subcategory, previous_source: prev.source ?? null, new_category: category, new_subcategory: keepSub ? prev.subcategory : subcategory };
  });
}

/**
 * Execute a proposal the customer confirmed. `subject` MUST be the server-signed proposal's subject
 * (the caller verified the binding). The scope is re-read: if the rows differ from what was proposed,
 * nothing changes (stale).
 */
export async function executeActionProposal(
  sb: SupabaseClient,
  userId: string,
  action: string,
  subject: ProposalSubject,
  history?: HistoryContext,
): Promise<ActionExecutionOutcome> {
  const now = new Date().toISOString();
  const hist: HistoryContext = history ?? { action, receiptRef: null };
  if (action === TAG_REVERT_ACTION) {
    try { return await executeRevert(sb, userId, subject, hist); } catch {
      return { state: 'failed', action, reason: 'commit_error', count: 0, reply: "I couldn't make that change, so nothing was changed. Please try again." };
    }
  }
  if (action === TAG_SUGGESTIONS_ACTION) {
    const importId = typeof subject.importId === 'string' ? subject.importId : '';
    if (!importId) return { state: 'failed', action, reason: 'invalid_proposal', count: 0, reply: "I couldn't read that proposal, so nothing has changed." };
    try {
      const sug = await computeImportSuggestions(sb, userId, importId);
      const affected = sug.groups.reduce((n, g) => n + g.count, 0);
      if (!sug.complete) return { state: 'failed', action, reason: 'scope_incomplete', count: 0, reply: INCOMPLETE.replace("haven't proposed anything", "haven't changed anything") };
      if (affected !== Number(subject.affected) || suggestionFingerprint(sug.groups) !== subject.fingerprint) {
        return { state: 'failed', action, reason: 'stale', count: 0, reply: `Your transactions changed since I proposed this (it would now affect ${plural(affected, 'transaction')}, not ${subject.affected}), so I didn't change anything. Want me to check it again?` };
      }
      let count = 0;
      const changes: RowChange[] = [];
      for (const g of sug.groups) {
        const payload: Record<string, unknown> = { category: g.category, category_source: TAG_CONFIRMED_SOURCE, updated_at: now };
        if (g.subcategory) { payload.subcategory = g.subcategory; payload.subcategory_source = TAG_CONFIRMED_SOURCE; }
        const before = new Map(g.rows.map(row => [row.id, row.fromCategory]));
        const describe = (id: string): RowChange => ({ transaction_id: id, previous_category: before.get(id) ?? null, previous_subcategory: null, new_category: g.category, new_subcategory: g.subcategory ?? null });
        const r = await historyFirstUpdate(sb, userId, g.ids, payload, { gapOnly: true }, hist, describe);
        count += r.count;
        for (const id of r.ids) changes.push(describe(id));
        if (r.historyFailed) {
          return count === 0
            ? { state: 'failed', action, reason: 'history_not_saved', count: 0, reply: HISTORY_FAILED_REPLY }
            : { state: 'failed', action, reason: 'partial', count, changes, reply: `I applied ${count} of ${affected} before I couldn't save the record of the rest, so I stopped. Please check your transactions before trying again.` };
        }
        if (r.error) {
          return { state: 'failed', action, reason: count ? 'partial' : 'update_failed', count, reply: count ? `I applied ${count} of ${affected} before an error stopped me. Please check your transactions before trying again.` : "I couldn't apply those suggestions, so nothing was changed." };
        }
      }
      return {
        state: 'completed', action, count,
        reply: count === affected
          ? `Done — applied Tag's suggestions to **${count}** ${count === 1 ? 'transaction' : 'transactions'}. No rules were saved.`
          : `Applied Tag's suggestions to **${count}** of ${affected} transactions; the rest changed in the meantime and were left as they are.`,
        log: { change_source: TAG_SUGGESTIONS_ACTION, merchant_name: null, previous_category: null, new_category: null, change_note: `Applied ${count} import suggestions (customer confirmed)` },
        changes,
      };
    } catch {
      return { state: 'failed', action, reason: 'commit_error', count: 0, reply: "I couldn't make that change, so nothing was changed. Please try again." };
    }
  }
  const p = paramsFromSubject(action, subject);
  if (!p) return { state: 'failed', action, reason: 'invalid_proposal', count: 0, reply: "I couldn't read that proposal, so nothing has changed." };
  try {
    const needsRows = !(p.action === TAG_RULE_ACTION && !p.applyToExisting);
    let ids: string[] = [];
    let previous: Scope['previous'] = new Map();
    if (needsRows) {
      const scope = await readScope(sb, userId, p);
      if (!scope.complete) return { state: 'failed', action, reason: 'scope_incomplete', count: 0, reply: INCOMPLETE.replace("haven't proposed anything", "haven't changed anything") };
      if (scope.eligible.length !== Number(subject.affected) || scopeFingerprint(scope.eligible) !== subject.fingerprint) {
        return {
          state: 'failed', action, reason: 'stale', count: 0,
          reply: `Your transactions changed since I proposed this (it would now affect ${plural(scope.eligible.length, 'transaction')}, not ${subject.affected}), so I didn't change anything. Want me to check it again?`,
        };
      }
      ids = scope.eligible;
      previous = scope.previous;
    }

    if (p.action === TAG_BULK_ACTION) {
      const bulkPayload: Record<string, unknown> = { category: p.toCategory, category_source: TAG_CONFIRMED_SOURCE, updated_at: now };
      if (p.toSubcategory) { bulkPayload.subcategory = p.toSubcategory; bulkPayload.subcategory_source = TAG_CONFIRMED_SOURCE; }
      const r = await historyFirstUpdate(sb, userId, ids, bulkPayload, {}, hist, id => rowChanges([id], previous, p.toCategory, p.toSubcategory ?? null, !p.toSubcategory)[0]);
      if (r.historyFailed && r.count === 0) return { state: 'failed', action, reason: 'history_not_saved', count: 0, reply: HISTORY_FAILED_REPLY };
      if (r.error) return { state: 'failed', action, reason: r.count ? 'partial' : 'update_failed', count: r.count, reply: r.count ? `I moved ${r.count} of ${ids.length} before an error stopped me. Please check your transactions before trying again.` : "I couldn't move those transactions, so nothing was changed." };
      return {
        state: 'completed', action, count: r.count,
        reply: `Done — moved **${r.count}** ${r.count === 1 ? 'transaction' : 'transactions'} from **${p.fromCategory}** to **${p.toCategory}**. No rule was saved.`,
        log: { change_source: 'bulk_move_category', merchant_name: null, previous_category: p.fromCategory, new_category: p.toCategory, change_note: `Moved ${r.count} transactions (customer confirmed)` },
        changes: rowChanges(r.ids, previous, p.toCategory, p.toSubcategory ?? null, !p.toSubcategory),
      };
    }

    if (p.action === TAG_RENAME_ACTION) {
      // merchant_name only: the imported `merchant` and `description` stay as the audit trail.
      // Owner ruling (correction-history integrity): the rename is recorded FIRST, per row; no record → no change.
      const r = await historyFirstUpdate(sb, userId, ids, { merchant_name: p.toName, updated_at: now }, { renameOnly: true }, hist, id => {
        const b = previous.get(id);
        return { transaction_id: id, previous_source: b?.source ?? null, previous_category: b?.category ?? null, previous_subcategory: b?.subcategory ?? null, new_category: b?.category ?? null, new_subcategory: b?.subcategory ?? null, previous_merchant: p.fromName, new_merchant: p.toName };
      });
      if (r.historyFailed && r.count === 0) return { state: 'failed', action, reason: 'history_not_saved', count: 0, reply: HISTORY_FAILED_REPLY };
      if (r.error) return { state: 'failed', action, reason: r.count ? 'partial' : 'update_failed', count: r.count, reply: r.count ? `I renamed ${r.count} of ${ids.length} before an error stopped me. Please check your transactions before trying again.` : "I couldn't rename those transactions, so nothing was changed." };
      return {
        state: 'completed', action, count: r.count,
        reply: `Done — renamed **${r.count}** ${r.count === 1 ? 'transaction' : 'transactions'} from "${p.fromName}" to "${p.toName}". The original imported descriptions are unchanged.`,
        log: { change_source: 'rename_merchant', merchant_name: p.fromName, previous_category: null, new_category: null, change_note: `Renamed ${r.count} transactions to "${p.toName}" (customer confirmed; original descriptions kept)` },
      };
    }

    // Rule (and, only when proposed, the existing transactions).
    let moved = 0;
    let ruleChanges: RowChange[] = [];
    if (p.applyToExisting && ids.length > 0) {
      // The existing rows were explicitly confirmed by the customer; future imports matched by the saved
      // rule keep 'tag_rule' (automatic, not confirmed).
      const payload: Record<string, unknown> = { category: p.targetCategory, category_source: TAG_CONFIRMED_SOURCE, updated_at: now };
      if (p.targetSubcategory) { payload.subcategory = p.targetSubcategory; payload.subcategory_source = TAG_CONFIRMED_SOURCE; }
      const r = await historyFirstUpdate(sb, userId, ids, payload, {}, hist, id => rowChanges([id], previous, p.targetCategory, p.targetSubcategory, !p.targetSubcategory)[0]);
      if (r.historyFailed && r.count === 0) return { state: 'failed', action, reason: 'history_not_saved', count: 0, reply: HISTORY_FAILED_REPLY };
      moved = r.count;
      ruleChanges = rowChanges(r.ids, previous, p.targetCategory, p.targetSubcategory, !p.targetSubcategory);
      if (r.error) return { state: 'failed', action, reason: moved ? 'partial' : 'update_failed', count: moved, reply: moved ? `I changed ${moved} of ${ids.length} existing transactions before an error stopped me, and the rule was not saved. Please check before trying again.` : "I couldn't change those transactions, so nothing was changed and the rule was not saved." };
    }
    const vendorKey = p.merchantPattern.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
    const { error: ruleErr } = await sb.from('category_rules').upsert({
      user_id: userId, match_type: p.exact ? 'exact' : 'contains', merchant_pattern: p.merchantPattern, match_value: p.merchantPattern,
      category: p.targetCategory, ...(p.targetSubcategory ? { subcategory: p.targetSubcategory } : {}), is_active: true, updated_at: now,
    }, { onConflict: 'user_id,merchant_pattern' });
    const { error: memErr } = await sb.from('vendor_category_memory').upsert({
      user_id: userId, vendor_key: vendorKey, category: p.targetCategory, ...(p.targetSubcategory ? { subcategory: p.targetSubcategory } : {}), updated_at: now,
    }, { onConflict: 'user_id,vendor_key' });
    if (memErr) console.error('[tagProposals] vendor memory upsert failed');
    const { data: verify } = await sb.from('category_rules').select('category').eq('user_id', userId).eq('merchant_pattern', p.merchantPattern).limit(1).maybeSingle();
    const target = catLabel(p.targetCategory, p.targetSubcategory);
    if (ruleErr || !verify || verify.category !== p.targetCategory) {
      return {
        state: 'failed', action, reason: 'rule_not_saved', count: moved,
        reply: moved ? `I changed ${moved} existing transactions, but I couldn't save the rule, so future imports won't be categorized automatically yet.` : "I couldn't save that rule, so nothing was changed.",
      };
    }
    return {
      state: 'completed', action, count: moved,
      reply: p.applyToExisting
        ? `Done — saved the rule for future "${p.merchantPattern}" imports (**${target}**) and changed **${moved}** existing ${moved === 1 ? 'transaction' : 'transactions'}.`
        : `Done — saved the rule for future "${p.merchantPattern}" imports (**${target}**). Your existing transactions were not changed.`,
      log: { change_source: 'save_merchant_rule', merchant_name: p.merchantPattern, previous_category: null, new_category: p.targetCategory, new_subcategory: p.targetSubcategory ?? null, change_note: `Rule saved (customer confirmed); existing transactions changed: ${moved}` },
      changes: ruleChanges,
    };
  } catch {
    return { state: 'failed', action, reason: 'commit_error', count: 0, reply: "I couldn't make that change, so nothing was changed. Please try again." };
  }
}
