/**
 * Explicit statement currency detection (owner "BYTE IMPLEMENTATION PRIORITY", 2026-11-27, gap 2).
 *
 * The app stores and shows every amount as Canadian dollars: there is no currency column on
 * transactions. Before this, a US-dollar statement was imported as if its amounts were CAD, because
 * staged rows were hard-coded 'CAD' and a bare "$" meant CAD.
 *
 * Detection looks only for STATEMENT-LEVEL wording ("amounts in US dollars", "USD account",
 * "Currency: USD"). Per-transaction foreign-exchange lines ("Foreign Currency - USD 12.00",
 * "exchange rate", "converted") are ignored, because a CAD card statement lists foreign purchases.
 *
 * - basis 'printed': the statement states its currency (evidence = the matched wording).
 * - basis 'conflicting': it states two different currencies; never guessed.
 * - basis 'assumed_default': nothing stated. Recorded explicitly as an assumption of CAD, since
 *   most Canadian statements never print "CAD". It is not a detection.
 */
export type StatementCurrencyCode = 'CAD' | 'USD' | 'EUR' | 'GBP';
export type StatementCurrency = {
  code: StatementCurrencyCode | null;
  basis: 'printed' | 'conflicting' | 'assumed_default';
  evidence: string[];
};

const FX_LINE = /foreign\s+currency|exchange\s+rate|\bconver(?:ted|sion)\b|\bfx\b|@\s*\d/i;

/**
 * Explicit statements of the currency ("all amounts are in US dollars", "Currency: USD"). They count
 * anywhere in the statement, except on promotional lines.
 */
const EXPLICIT_RULES: Array<{ code: StatementCurrencyCode; re: RegExp }> = [
  { code: 'USD', re: /\b(?:all\s+)?amounts?\s+(?:are\s+)?(?:shown\s+|stated\s+|expressed\s+)?in\s+(?:U\.?\s?S\.?|US|United\s+States)\s+(?:dollars|funds)\b/i },
  { code: 'CAD', re: /\b(?:all\s+)?amounts?\s+(?:are\s+)?(?:shown\s+|stated\s+|expressed\s+)?in\s+canadian\s+(?:dollars|funds)\b/i },
  { code: 'EUR', re: /\b(?:all\s+)?amounts?\s+(?:are\s+)?(?:shown\s+|stated\s+|expressed\s+)?in\s+euros?\b/i },
  { code: 'GBP', re: /\b(?:all\s+)?amounts?\s+(?:are\s+)?(?:shown\s+|stated\s+|expressed\s+)?in\s+(?:pounds\s+sterling|british\s+pounds|sterling)\b/i },
];
const CURRENCY_LABEL = /\b(?:account\s+|statement\s+)?currency\s*[:-]\s*(USD|CAD|EUR|GBP)\b/i;

/**
 * Account-TYPE wording ("US Dollar Account", "USD savings"). It is also common in bank promotions
 * ("Open a US dollar account today"), so it counts only in the account-identification region: the
 * statement header (first lines) or a line that carries the account number or statement period.
 * AI Architecture HQ: a CAD statement must never be refused because of an insert or promo.
 */
const ACCOUNT_TYPE_RULES: Array<{ code: StatementCurrencyCode; re: RegExp }> = [
  { code: 'USD', re: /\bU\.?\s?S\.?\s+dollar\s+(?:account|chequing|checking|savings|visa|mastercard|card|statement)\b/i },
  { code: 'USD', re: /\bUSD\s+(?:account|chequing|checking|savings|statement)\b/i },
  { code: 'CAD', re: /\bcanadian\s+dollar\s+(?:account|chequing|savings|statement)\b/i },
  { code: 'CAD', re: /\bCAD\s+(?:account|chequing|savings|statement)\b/i },
];
/** Number of leading non-empty lines treated as the statement header (page 1 identification). */
export const HEADER_LINES = 25;
const ACCOUNT_ID_LINE = /\baccount\s*(?:no\.?|number|#)|\btransit\b|\bstatement\s+(?:period|date|from)\b|\bfor\s+the\s+period\b/i;
/** Promotional or marketing wording: never evidence of the statement's own currency. */
const PROMO_LINE = /\b(?:apply|ask\s+(?:us\s+)?about|open\s+(?:a|an|your)|learn\s+more|visit\s+us|today|offer|sign\s+up|switch\s+to|bonus|earn\s+up|rates?\s+as\s+low|did\s+you\s+know|introducing)\b|www\.|\.com\b|1-8\d\d/i;

export function detectStatementCurrency(text: string | null | undefined): StatementCurrency {
  const found = new Map<StatementCurrencyCode, string[]>();
  const add = (code: StatementCurrencyCode, ev: string) => {
    const list = found.get(code) || [];
    if (list.length < 3) list.push(ev.trim().slice(0, 80));
    found.set(code, list);
  };
  const lines = String(text || '').split(/\r?\n/).filter((l) => l.trim());
  lines.forEach((line, idx) => {
    if (FX_LINE.test(line) || PROMO_LINE.test(line)) return;
    for (const { code, re } of EXPLICIT_RULES) {
      const m = line.match(re);
      if (m) add(code, m[0]);
    }
    const label = line.match(CURRENCY_LABEL);
    if (label) add(label[1].toUpperCase() as StatementCurrencyCode, label[0]);
    const inIdRegion = idx < HEADER_LINES || ACCOUNT_ID_LINE.test(line) || ACCOUNT_ID_LINE.test(lines[idx - 1] || '');
    if (!inIdRegion) return;
    for (const { code, re } of ACCOUNT_TYPE_RULES) {
      const m = line.match(re);
      if (m) add(code, m[0]);
    }
  });
  const codes = [...found.keys()];
  if (codes.length === 0) return { code: 'CAD', basis: 'assumed_default', evidence: [] };
  if (codes.length > 1) return { code: null, basis: 'conflicting', evidence: codes.flatMap((c) => found.get(c) || []) };
  return { code: codes[0], basis: 'printed', evidence: found.get(codes[0]) || [] };
}

const NAMES: Record<StatementCurrencyCode, string> = {
  CAD: 'Canadian dollars', USD: 'US dollars', EUR: 'euros', GBP: 'British pounds',
};

/**
 * Whether the import must be held: the app can only record Canadian-dollar amounts. A stated non-CAD
 * currency, or conflicting statements, holds with a customer message; an assumption of CAD does not.
 */
export function currencyHold(c: StatementCurrency | null | undefined): { reason: string; message: string } | null {
  if (!c) return null;
  if (c.basis === 'conflicting') {
    return {
      reason: 'currency_unclear',
      message: "This statement mentions more than one currency, so it wasn't imported. Only statements in Canadian dollars can be imported right now.",
    };
  }
  if (c.basis === 'printed' && c.code && c.code !== 'CAD') {
    return {
      reason: 'currency_not_supported',
      message: `This statement is in ${NAMES[c.code]} (${c.code}), so it wasn't imported. Only statements in Canadian dollars can be imported right now.`,
    };
  }
  return null;
}
