/** Spreadsheet eligibility rules (plan 9, joint review 9.8 / 9.9). Synthetic data only. */
import { describe, it, expect } from 'vitest';
import { evaluateSpreadsheetRules, maskedSamples, safeHeadersForModel, vocabularyMap } from '../_shared/spreadsheetRules';

const sheet = (matrix: unknown[][], name = 'Sheet1') => ({ name, matrix });
const H = ['Date', 'Description', 'Withdrawals', 'Deposits', 'Balance'];

describe('spreadsheet rules (S1–S8, C3, C4)', () => {
  it('a clean bank export (vocabulary headers, debit / credit columns) → rows + only transactions_reviewed and currency_confirmed', () => {
    const { rows, evidence } = evaluateSpreadsheetRules({ sheets: [sheet([H, ['2031-04-01', 'Synthetic Grocer', '42.10', '', '957.90'], ['2031-04-02', 'Synthetic Payroll', '', '1500.00', '2457.90']])] });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ amount: -42.1, type: 'Purchase' });
    expect(rows[1]).toMatchObject({ amount: 1500, type: 'Credit' });
    expect(evidence).toMatchObject({ kind: 'spreadsheet', mapping: { method: 'vocabulary' }, direction: { method: 'columns' }, holds: [] });
    expect(evidence.requiredConfirmations).toEqual(['currency_confirmed', 'transactions_reviewed']); // C3: CAD assumed
  });

  it('S1: headers outside the vocabulary need a model map, which always requires mapping_confirmed; without one → sheet_unparsed', () => {
    const m = [['When', 'What', 'How much'], ['2031-04-01', 'Synthetic Grocer', '-42.10'], ['2031-04-02', 'Synthetic Payroll', '1500.00']];
    expect(evaluateSpreadsheetRules({ sheets: [sheet(m)] }).evidence.holds).toContain('sheet_unparsed');
    const withModel = evaluateSpreadsheetRules({ sheets: [sheet(m)], modelMaps: { Sheet1: { date: 0, description: 1, amount: 2 } } });
    expect(withModel.evidence.mapping?.method).toBe('model');
    expect(withModel.evidence.requiredConfirmations).toContain('mapping_confirmed');
    expect(vocabularyMap(['Date', 'Desc', 'Amount'])).toBeNull(); // exact only: 'Desc' is not in the vocabulary
  });

  it('S2: an unparseable data row → rows_unparsed; excluded summary rows are LISTED with a reason', () => {
    const { evidence } = evaluateSpreadsheetRules({ sheets: [sheet([H, ['2031-04-01', 'Synthetic Grocer', '42.10', '', ''], ['n/a', '', '', '', ''], ['', '', '', '', ''], ['2031-04-30', 'Closing balance', '', '', '957.90']])] });
    expect(evidence.holds).toContain('rows_unparsed');
    expect(evidence.excluded.map((e) => e.reason).sort()).toEqual(['blank', 'summary_row']);
  });

  it('S2 / Prime note 3: an excluded "total" row with a valid date + amount adds excluded_rows_confirmed', () => {
    const { evidence } = evaluateSpreadsheetRules({ sheets: [sheet([H, ['2031-04-01', 'Synthetic Grocer', '42.10', '', ''], ['2031-04-02', 'TOTAL FEES SYNTHETIC', '5.00', '', '']])] });
    expect(evidence.excluded[0]).toMatchObject({ reason: 'summary_row', hasDateAmount: true });
    expect(evidence.requiredConfirmations).toContain('excluded_rows_confirmed');
  });

  it('S3: an impossible date or a zero amount → invalid_rows', () => {
    expect(evaluateSpreadsheetRules({ sheets: [sheet([H, ['2031-02-30', 'Synthetic Grocer', '42.10', '', '']])] }).evidence.holds).toContain('invalid_rows');
    expect(evaluateSpreadsheetRules({ sheets: [sheet([['Date', 'Description', 'Amount'], ['2031-04-01', 'Synthetic Grocer', '0.00'], ['2031-04-02', 'Synthetic Payroll', '-3']])] }).evidence.holds).toContain('invalid_rows');
  });

  it('S4: signed amounts with both signs → signed; ONE sign only → held direction_unconfirmed', () => {
    const both = evaluateSpreadsheetRules({ sheets: [sheet([['Date', 'Description', 'Amount'], ['2031-04-01', 'Synthetic Grocer', '-42.10'], ['2031-04-02', 'Synthetic Payroll', '1500.00']])] });
    expect(both.evidence.direction.method).toBe('signed');
    const one = evaluateSpreadsheetRules({ sheets: [sheet([['Date', 'Description', 'Amount'], ['2031-04-01', 'Synthetic Grocer', '42.10'], ['2031-04-02', 'Synthetic Cafe', '6.50']])] });
    expect(one.evidence.holds).toContain('direction_unconfirmed');
  });

  it('S4: a type column (DR / CR) sets the direction', () => {
    const r = evaluateSpreadsheetRules({ sheets: [sheet([['Date', 'Description', 'Amount', 'Type'], ['2031-04-01', 'Synthetic Grocer', '42.10', 'DR'], ['2031-04-02', 'Synthetic Payroll', '1500.00', 'CR']])] });
    expect(r.evidence.direction.method).toBe('type');
    expect(r.rows.map((x) => x.amount)).toEqual([-42.1, 1500]);
  });

  it('S5: exact in-file duplicates are listed and KEPT (never silently dropped)', () => {
    const r = evaluateSpreadsheetRules({ sheets: [sheet([H, ['2031-04-01', 'Synthetic Cafe', '6.50', '', ''], ['2031-04-01', 'Synthetic Cafe', '6.50', '', ''], ['2031-04-02', 'Synthetic Payroll', '', '1500', '']])] });
    expect(r.rows).toHaveLength(3);
    expect(r.evidence.duplicatesInFile).toEqual([{ sheet: 'Sheet1', rows: [2, 3] }]);
  });

  it('S6: mixed currency → currency_mixed; one non-CAD currency → currency_not_supported; a stated CAD column → no currency confirmation', () => {
    const cur = (a: string, b: string) => [['Date', 'Description', 'Amount', 'Currency'], ['2031-04-01', 'Synthetic Grocer', '-42.10', a], ['2031-04-02', 'Synthetic Payroll', '1500', b]];
    expect(evaluateSpreadsheetRules({ sheets: [sheet(cur('CAD', 'USD'))] }).evidence.holds).toContain('currency_mixed');
    expect(evaluateSpreadsheetRules({ sheets: [sheet(cur('USD', 'USD'))] }).evidence.holds).toContain('currency_not_supported');
    const cad = evaluateSpreadsheetRules({ sheets: [sheet(cur('CAD', 'CAD'))] }).evidence;
    expect(cad.currency).toEqual({ code: 'CAD', basis: 'column' });
    expect(cad.requiredConfirmations).not.toContain('currency_confirmed');
  });

  it('S7: a totals row that matches → passed (never verification); one that does not → file_totals_mismatch', () => {
    const ok = evaluateSpreadsheetRules({ sheets: [sheet([['Date', 'Description', 'Amount'], ['2031-04-01', 'Synthetic Grocer', '-42.10'], ['2031-04-02', 'Synthetic Payroll', '1500'], ['', 'Total', '1457.90']])] });
    expect(ok.evidence.internalTotals).toBe('passed');
    const bad = evaluateSpreadsheetRules({ sheets: [sheet([['Date', 'Description', 'Amount'], ['2031-04-01', 'Synthetic Grocer', '-42.10'], ['2031-04-02', 'Synthetic Payroll', '1500'], ['', 'Total', '9999.00']])] });
    expect(bad.evidence.holds).toContain('file_totals_mismatch');
  });

  it('C4: every data sheet counts; an unmappable data sheet → sheet_unparsed; an empty sheet is ignored', () => {
    const good = sheet([H, ['2031-04-01', 'Synthetic Grocer', '42.10', '', '']], 'Chequing');
    const other = sheet([['Notes', 'Owner'], ['some', 'text']], 'Notes');
    const empty = sheet([], 'Empty');
    const r = evaluateSpreadsheetRules({ sheets: [good, other, empty] });
    expect(r.evidence.holds).toContain('sheet_unparsed');
    expect(r.evidence.sheets.map((s) => s.name)).toEqual(['Chequing', 'Notes']);
  });

  it('dates: ambiguous day / month order across the whole file → not guessed (invalid_rows); a day > 12 settles it', () => {
    expect(evaluateSpreadsheetRules({ sheets: [sheet([['Date', 'Description', 'Amount'], ['04/05/2031', 'Synthetic Grocer', '-42.10'], ['04/06/2031', 'Synthetic Payroll', '1500']])] }).evidence.holds).toContain('invalid_rows');
    const dmy = evaluateSpreadsheetRules({ sheets: [sheet([['Date', 'Description', 'Amount'], ['25/04/2031', 'Synthetic Grocer', '-42.10'], ['04/05/2031', 'Synthetic Payroll', '1500']])] });
    expect(dmy.rows.map((x) => x.date)).toEqual(['2031-04-25', '2031-05-04']);
  });

  it('masked samples for the model: only dates and amounts survive; text cells and headers are masked; 5 rows', () => {
    const m = [['Account holder name', 'When', 'Amount'], ...Array.from({ length: 8 }, (_, i) => [`Synthetic Person ${i}`, `2031-04-0${i + 1}`, `${i}.50`])];
    const s = maskedSamples(m, 0);
    expect(s.headers).toEqual(['col1', 'col2', 'col3']);
    expect(s.rows).toHaveLength(5);
    expect(JSON.stringify(s)).not.toMatch(/Synthetic|holder|When/);
    expect(s.rows[0][1]).toBe('2031-04-01');
  });

  it('Q2: a single-sign file with the classification\'s convention (expense report) → applied by the server, direction_confirmed required; categories kept', () => {
    const m = [['Date', 'Description', 'Amount', 'Category'], ['2031-04-01', 'Synthetic Supplies', '42.10', 'Office'], ['2031-04-02', 'Synthetic Courier', '9.00', 'Shipping']];
    const r = evaluateSpreadsheetRules({ sheets: [sheet(m)], conventions: { Sheet1: 'all_out' } });
    expect(r.evidence.holds).toEqual([]);
    expect(r.evidence.direction).toEqual({ method: 'convention', convention: 'all_out' });
    expect(r.evidence.requiredConfirmations).toContain('direction_confirmed');
    expect(r.rows.map((x) => [x.amount, x.category])).toEqual([[-42.1, 'Office'], [-9, 'Shipping']]);
    // Without a convention the same file stays held.
    expect(evaluateSpreadsheetRules({ sheets: [sheet(m)] }).evidence.holds).toContain('direction_unconfirmed');
  });

  it('headings for the model (Arch rule): only generic words are sent; names, companies, account numbers and digits → colN', () => {
    const r = safeHeadersForModel(['Jane Doe', 'Synthetic Widgets Inc', 'Account 4520 1234', 'John Smith Visa 4520', 'FY2031', 'Date', 'Client', 'Invoice Number', 'Amount', 'Payment Method']);
    expect(r.headers).toEqual(['col1', 'col2', 'col3', 'col4', 'col5', 'Date', 'Client', 'Invoice Number', 'Amount', 'Payment Method']);
    expect(r).toMatchObject({ sent: 5, masked: 5 });
    expect(safeHeadersForModel(['A'.repeat(41)]).headers).toEqual(['col1']); // longer than 40 characters
  });

  it('card text from the file: matched headings and excluded-row descriptions are PII-masked and lose digit runs of 4+', () => {
    const m = [['Date', 'Description', 'Amount'], ['2031-04-01', 'Synthetic Grocer', '-42.10'], ['2031-04-02', 'Synthetic Payroll', '1500'], ['2031-04-03', 'Total fees card 45201234', '-5']];
    const r = evaluateSpreadsheetRules({ sheets: [sheet(m)] });
    expect(r.evidence.mapping?.headers).toEqual({ date: 'Date', description: 'Description', amount: 'Amount' });
    const ex = r.evidence.excluded.find((e) => e.reason === 'summary_row')!;
    expect(ex).toMatchObject({ date: '2031-04-03', amount: -5 });
    expect(ex.description).not.toMatch(/45201234/);
  });

  it('masked samples (Prime + Arch, required): card / account / SIN digit runs are NEVER sent; amounts and dates are', () => {
    const m = [['When', 'Card', 'Account', 'SIN', 'Amount', 'Whole'], ['2031-04-01', '4520123412341234', '00123-4567890123', '046454286', '42.10', '1500'], ['2031-04-02', '4520 1234 1234 1234', '12345678', '123456789', '(6.50)', '7']];
    const s = maskedSamples(m, 0);
    const payload = JSON.stringify(s);
    expect(payload).not.toMatch(/4520123412341234|4520 1234|4567890123|12345678|046454286|123456789/);
    expect(s.rows[0][1]).toBe('<number 16>');
    expect(s.rows[0][4]).toBe('42.10');
    expect(s.rows[0][5]).toBe('1500');
    expect(s.rows[1][4]).toBe('(6.50)');
    expect(s.rows[0][0]).toBe('2031-04-01');
    // Arch: more than 10 integer digits is never an amount, even with '.00'.
    const big = maskedSamples([['A'], ['4520123412341234.00'], ['1,234,567,890.12']], 0);
    expect(big.rows[0][0]).toBe('<number 18>');
    expect(big.rows[1][0]).toBe('1,234,567,890.12');
  });

  it('a DATED purchase whose description contains "total" (TOTAL WINE & MORE) is a transaction, not a summary row', () => {
    const r = evaluateSpreadsheetRules({ sheets: [sheet([['Date', 'Description', 'Amount'], ['2031-04-01', 'TOTAL WINE & MORE', '-42.10'], ['2031-04-02', 'Synthetic Payroll', '1500'], ['2031-04-03', 'Subtotal fees', '-5']])] });
    expect(r.rows.map((x) => x.description)).toEqual(['TOTAL WINE & MORE', 'Synthetic Payroll']);
    expect(r.evidence.excluded.map((e) => e.reason)).toEqual(['summary_row']); // only the row BEGINNING with subtotal
    expect(r.evidence.holds).not.toContain('file_totals_mismatch');
  });
});
