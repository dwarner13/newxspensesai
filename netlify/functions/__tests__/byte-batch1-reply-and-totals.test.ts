/**
 * Batch 1 (owner "BYTE LIVE BENCHMARK ACCEPTANCE" 2026-11-28): strict Claude Vision reply parsing and
 * printed-versus-calculated totals. Synthetic data only. The reply shapes reproduce what the live
 * benchmark (candidate d730c954) received.
 */
import { describe, it, expect } from 'vitest';
import { parseClaudeVisionReply, topLevelJsonObjects, visionSchemaProblem } from '../_shared/visionReply';
import { classifyTotalsProvenance, moneyCentsInText } from '../_shared/totalsEvidence';

const tx = (over: Record<string, unknown> = {}) => ({ date: '2026-03-02', merchant: 'CEDAR CAFE', amount: -18.51, type: 'debit', category: 'Food', account: 'Everyday Chequing', ...over });
const answer = (over: Record<string, unknown> = {}) => ({
  institution: 'Northbridge Credit Union',
  accounts: [{ accountName: 'Everyday Chequing', isPrimary: true, statementSummary: { totalDeducted: 18.51, totalAdded: 0, openingBalance: 900, closingBalance: 881.49 } }],
  transactions: [tx()],
  statementSummary: { totalDeducted: 18.51, totalAdded: 0, openingBalance: 900, closingBalance: 881.49 },
  ...over,
});

describe('Claude Vision reply parsing', () => {
  it('a clean JSON reply is used as is', () => {
    const r = parseClaudeVisionReply(JSON.stringify(answer()));
    expect(r).toMatchObject({ ok: true, parseNote: 'clean' });
  });

  it('a fenced reply is used as is', () => {
    expect(parseClaudeVisionReply('```json\n' + JSON.stringify(answer()) + '\n```')).toMatchObject({ ok: true, parseNote: 'clean' });
  });

  it('the benchmark shape (working-out prose, then the JSON) is recovered and recorded', () => {
    const raw = 'I need to extract all transactions and compute the statement summary.\n\nLet me calculate:\n- Opening balance: 1,461.94 - 561.94 = 900.00\n\n' + JSON.stringify(answer());
    const r = parseClaudeVisionReply(raw);
    expect(r).toMatchObject({ ok: true, parseNote: 'recovered_from_prose' });
    if (r.ok) expect(r.result.transactions).toHaveLength(1);
  });

  it('prose with braces inside strings does not confuse the scanner', () => {
    const a = answer({ transactions: [tx({ merchant: 'SHOP {NORTH} "BRANCH"' })] });
    const r = parseClaudeVisionReply('Here you go: ' + JSON.stringify(a) + ' (done)');
    expect(r.ok).toBe(true);
    expect(topLevelJsonObjects('x {"a":"}"} y {"b":1}')).toEqual(['{"a":"}"}', '{"b":1}']);
  });

  it('two candidate answers → ambiguous, rejected (we never pick one)', () => {
    const raw = 'First try: ' + JSON.stringify(answer()) + '\nCorrected: ' + JSON.stringify(answer({ transactions: [tx({ amount: -19 })] }));
    expect(parseClaudeVisionReply(raw)).toMatchObject({ ok: false, failure: 'ambiguous_response' });
  });

  it('no JSON object → unreadable', () => {
    expect(parseClaudeVisionReply('I cannot read this statement.')).toMatchObject({ ok: false, failure: 'unreadable_response' });
  });

  it('valid JSON without a transactions array → no_transactions_array', () => {
    expect(parseClaudeVisionReply('{"institution":"X"}')).toMatchObject({ ok: false, failure: 'no_transactions_array' });
  });

  it.each([
    ['a missing date', { date: null }],
    ['an impossible date', { date: '2026-02-30' }],
    ['a non-ISO date', { date: 'Mar 02' }],
    ['a null amount', { amount: null }],
    ['a string amount', { amount: '-18.51' }],
    ['a missing merchant', { merchant: undefined }],
  ])('ONE incomplete transaction (%s) rejects the whole reply (never a partial import)', (_l, over) => {
    const a = answer({ transactions: [tx(), tx(over)] });
    expect(parseClaudeVisionReply(JSON.stringify(a))).toMatchObject({ ok: false, failure: 'schema_invalid' });
  });

  it('summary fields must be numbers or null', () => {
    expect(visionSchemaProblem(answer({ statementSummary: { totalDeducted: '18.51' } }))).toMatch(/statementSummary/);
    expect(visionSchemaProblem(answer({ statementSummary: { totalDeducted: null, totalAdded: null } }))).toBeNull();
    expect(visionSchemaProblem(answer({ accounts: [{ isPrimary: true }] }))).toMatch(/accountName/);
  });

  it('the model and its numbers are not changed by parsing', () => {
    const r = parseClaudeVisionReply(JSON.stringify(answer()));
    if (!r.ok) throw new Error('expected ok');
    expect(r.result.transactions[0].amount).toBe(-18.51);
  });
});

describe('printed versus calculated totals', () => {
  // Statement text with printed figures (opening/closing printed, no totals of debits/credits).
  const TEXT = 'Everyday Chequing\nBalance forward 900.00\n2026-03-02 POS CEDAR CAFE 18.51 881.49\nEnding balance 881.49';

  it('money figures are read in common Canadian formats; dates and ids are not money', () => {
    const c = moneyCentsInText('1,234.56  $78.90  -42.00  (5.00)  1 234,56  12,50  2026-03-01  ref 4421 000123456789');
    for (const v of [123456, 7890, 4200, 500, 1250]) expect(c.has(v)).toBe(true);
    expect(c.has(202603)).toBe(false);
    expect(c.has(442100)).toBe(false);
  });

  it('an OCR misread of the thousands comma as ";" still counts (live benchmark: "Total debits : 1;070.12")', () => {
    const ocrTail = ['153.52', '7,706.08', 'Total debits', ': 1;070.12', 'Total credits', 'CLOSING BALANCE', '1,176.20', '7,706.08'].join('\n');
    const p = classifyTotalsProvenance({ totalDeducted: 1070.12, totalAdded: 1176.2 }, ocrTail, [-153.52]);
    expect(p.fields).toMatchObject({ totalDeducted: 'printed', totalAdded: 'printed' });
  });

  it('a figure on the statement is printed; a figure the model computed is not', () => {
    const p = classifyTotalsProvenance({ totalDeducted: 18.51, totalAdded: 0, openingBalance: 900, closingBalance: 881.49 }, TEXT, [-18.51]);
    // 18.51 appears ONCE, as the single row's own amount: a calculated single-row "total" (P5 finding).
    // Not printed. The balances are printed (but the gate does not use balances as evidence).
    expect(p.fields).toEqual({ totalDeducted: 'not_in_text', totalAdded: 'not_in_text', openingBalance: 'printed', closingBalance: 'printed' });
    expect(p.printed).toEqual({ openingBalance: 900, closingBalance: 881.49 });
    expect(p.calculatedOrUnconfirmed).toEqual({ totalDeducted: 18.51, totalAdded: 0 });
  });

  // Prime HQ P5 finding (2026-11-28): no totals printed, 2 deposits, Vision reads 1 and calculates
  // totalAdded = that deposit. It must NOT count as printed (that would reconcile a missing row).
  const TWO_DEPOSITS = ['Everyday Chequing', '2026-03-01 PAYROLL DEPOSIT 398.68 1,298.68', '2026-03-15 PAYROLL DEPOSIT 412.10 1,710.78', '2026-03-20 POS CAFE 18.51 1,692.27'].join('\n');
  it('a one-row direction with no printed total → not printed (a missed deposit cannot reconcile)', () => {
    const p = classifyTotalsProvenance({ totalDeducted: 18.51, totalAdded: 398.68 }, TWO_DEPOSITS, [398.68, -18.51]);
    expect(p.fields).toMatchObject({ totalDeducted: 'not_in_text', totalAdded: 'not_in_text' });
    expect(p.printed).toEqual({});
  });
  it('the same statement WITH printed total lines → printed', () => {
    const withTotals = [TWO_DEPOSITS, 'Total deposits 810.78', 'Total withdrawals 18.51'].join('\n');
    const p = classifyTotalsProvenance({ totalDeducted: 18.51, totalAdded: 810.78 }, withTotals, [398.68, 412.1, -18.51]);
    expect(p.fields).toMatchObject({ totalDeducted: 'printed', totalAdded: 'printed' });
  });
  it('a single-row total is printed only when the text has the figure once MORE than the rows explain', () => {
    expect(classifyTotalsProvenance({ totalAdded: 50 }, 'DEP 50.00', [50]).fields.totalAdded).toBe('not_in_text');
    expect(classifyTotalsProvenance({ totalAdded: 50 }, ['DEP 50.00', 'Total deposits 50.00'].join('\n'), [50]).fields.totalAdded).toBe('printed');
    expect(classifyTotalsProvenance({ totalAdded: 50 }, ['DEP 50.00', 'DEP 50.00', 'Total 100.00'].join('\n'), [50, 50]).fields.totalAdded).toBe('not_in_text');
  });

  it('the benchmark case: every total calculated by the model, none printed → nothing counts as printed', () => {
    const noTotalsText = 'Everyday Chequing\n2026-03-01 PAYROLL DEPOSIT ACME LTD 398.68 1,298.68\n2026-03-02 POS BLUEFIN FUEL 68.24 1,230.44';
    const p = classifyTotalsProvenance({ totalDeducted: 1077.14, totalAdded: 1487.5, openingBalance: 900, closingBalance: 1310.36 }, noTotalsText, [398.68, -68.24]);
    expect(p.printed).toEqual({});
    expect(Object.values(p.fields).every((f) => f === 'not_in_text')).toBe(true);
  });

  it('no statement text → fails closed (nothing can be shown to be printed)', () => {
    const p = classifyTotalsProvenance({ totalDeducted: 10, totalAdded: 20 }, '', []);
    expect(p.printed).toEqual({});
    expect(p.fields.totalDeducted).toBe('no_text');
    expect(p.textAvailable).toBe(false);
  });

  it('missing numbers are "absent", not zero', () => {
    const p = classifyTotalsProvenance({ totalDeducted: null }, TEXT, [-18.51]);
    expect(p.fields.totalDeducted).toBe('absent');
    expect(p.printed.totalDeducted).toBeUndefined();
  });
});
