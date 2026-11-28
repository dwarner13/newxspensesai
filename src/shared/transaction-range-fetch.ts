/**
 * TRANSACTION RANGE FETCH (Prime V1-A CP2)
 *
 * User-scoped, complete, paged fetch of transactions for an inclusive `date`
 * range — the dataset authoritative period aggregates are built from.
 *
 * Paging is robust to an API row cap smaller than the requested page size:
 * the fetch advances by the rows actually returned and stops only on an
 * EMPTY page. If the hard ceiling is reached first, one probe row decides
 * whether the set is truncated. A truncated or failed fetch is never complete.
 *
 * Rows whose `date` is NULL cannot match a date-range filter, so they are never
 * selected here and this fetch reports nothing about them (it does not observe
 * or count missing-date database rows).
 *
 * The 25-row candidate frame is unrelated and untouched.
 */

/** Minimal query-builder surface (Supabase-compatible) — injectable for tests. */
export interface RangeFetchQuery extends PromiseLike<{ data: unknown; error: { message?: string } | null }> {
  eq(column: string, value: unknown): RangeFetchQuery;
  gte(column: string, value: unknown): RangeFetchQuery;
  lte(column: string, value: unknown): RangeFetchQuery;
  order(column: string, options: { ascending: boolean }): RangeFetchQuery;
  range(from: number, to: number): RangeFetchQuery;
}

export interface RangeFetchClient {
  from(table: string): { select(columns: string): RangeFetchQuery };
}

export interface TransactionRangeRow {
  id: string;
  date: string | null;
  amount: unknown;
  type: string | null;
  category: string | null;
  subcategory: string | null;
}

export interface TransactionRangeFetchResult {
  rows: TransactionRangeRow[];
  rowsFetched: number;
  pagesFetched: number;
  /** The range was exhausted (an empty page was observed) without error. */
  complete: boolean;
  /** More rows exist beyond the hard ceiling. */
  truncated: boolean;
  /** Rows dropped because their id had already been returned (data moved between pages). */
  duplicatesSkipped: number;
  error: string | null;
}

/** Requested page size (kept at/below the default 1,000-row API cap). */
export const TRANSACTION_RANGE_PAGE_SIZE = 500;
/** Hard safety ceiling on rows fetched for one aggregate. */
export const TRANSACTION_RANGE_MAX_ROWS = 20_000;
// category_source: owner two-tier rule — the confirmed tier needs to know who set the category.
export const TRANSACTION_RANGE_COLUMNS = 'id, date, amount, type, category, subcategory, category_source';
/** Extra fields the integrity signals need (merchant text, import) — FST-1. */
export const TRANSACTION_SIGNAL_COLUMNS: ReadonlyArray<string> = ['merchant_name', 'description', 'import_id'];

const SAFE_COLUMN = /^[a-z_][a-z0-9_]*$/;

/** Base columns plus any extra columns (union, order-stable). Unsafe names are ignored. */
export function rangeFetchColumns(extra: ReadonlyArray<string> = []): string {
  const base = TRANSACTION_RANGE_COLUMNS.split(',').map(c => c.trim());
  const out = [...base];
  for (const c of extra) {
    const col = String(c || '').trim();
    if (SAFE_COLUMN.test(col) && !out.includes(col)) out.push(col);
  }
  return out.join(', ');
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;

function failed(error: string, pagesFetched: number): TransactionRangeFetchResult {
  return { rows: [], rowsFetched: 0, pagesFetched, complete: false, truncated: false, duplicatesSkipped: 0, error };
}

/**
 * Fetch every transaction for `userId` with startDate <= date <= endDate
 * (inclusive), ordered by date then id.
 */
export async function fetchTransactionsInRange(
  client: RangeFetchClient,
  input: { userId: string; startDate: string; endDate: string },
  opts: { pageSize?: number; maxRows?: number; columns?: ReadonlyArray<string> } = {},
): Promise<TransactionRangeFetchResult> {
  const { userId, startDate, endDate } = input;
  if (!userId || !YMD.test(startDate) || !YMD.test(endDate) || startDate > endDate) {
    return failed('invalid_range', 0);
  }
  const page = (from: number, to: number) =>
    client.from('transactions')
      .select(rangeFetchColumns(opts.columns))
      .eq('user_id', userId)
      .gte('date', startDate)
      .lte('date', endDate)
      .order('date', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to);
  return pagedFetch(page, opts);
}

/**
 * Fetch EVERY transaction for `userId` with no date filter (all time), ordered by date then id.
 * Unlike fetchTransactionsInRange, rows whose `date` is NULL ARE included (they sort last), so an
 * all-time statement export never drops undated rows. Same paging, ceiling and probe rules.
 */
export async function fetchAllTransactions(
  client: RangeFetchClient,
  input: { userId: string },
  opts: { pageSize?: number; maxRows?: number; columns?: ReadonlyArray<string> } = {},
): Promise<TransactionRangeFetchResult> {
  if (!input.userId) return failed('invalid_user', 0);
  const page = (from: number, to: number) =>
    client.from('transactions')
      .select(rangeFetchColumns(opts.columns))
      .eq('user_id', input.userId)
      .order('date', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to);
  return pagedFetch(page, opts);
}

async function pagedFetch(
  page: (from: number, to: number) => RangeFetchQuery,
  opts: { pageSize?: number; maxRows?: number },
): Promise<TransactionRangeFetchResult> {
  const pageSize = Math.max(1, Math.floor(opts.pageSize ?? TRANSACTION_RANGE_PAGE_SIZE));
  const maxRows = Math.max(1, Math.floor(opts.maxRows ?? TRANSACTION_RANGE_MAX_ROWS));

  const rows: TransactionRangeRow[] = [];
  const seen = new Set<string>();
  let offset = 0;
  let pagesFetched = 0;
  let duplicatesSkipped = 0;
  let exhausted = false;

  while (offset < maxRows) {
    const want = Math.min(pageSize, maxRows - offset);
    const { data, error } = await page(offset, offset + want - 1);
    pagesFetched++;
    if (error) return failed(error.message || 'query_error', pagesFetched);
    const batch = Array.isArray(data) ? data as TransactionRangeRow[] : [];
    if (batch.length === 0) { exhausted = true; break; }
    for (const row of batch) {
      const id = String(row?.id ?? '');
      if (id && seen.has(id)) { duplicatesSkipped++; continue; }
      if (id) seen.add(id);
      rows.push(row);
    }
    // Advance by rows actually returned: a server cap below `want` is not "done".
    offset += batch.length;
  }

  let truncated = false;
  if (!exhausted) {
    // Ceiling reached: probe one row past it to decide truncation.
    const { data, error } = await page(offset, offset);
    pagesFetched++;
    if (error) return failed(error.message || 'query_error', pagesFetched);
    truncated = Array.isArray(data) && data.length > 0;
  }

  return {
    rows,
    rowsFetched: rows.length,
    pagesFetched,
    complete: !truncated,
    truncated,
    duplicatesSkipped,
    error: null,
  };
}
