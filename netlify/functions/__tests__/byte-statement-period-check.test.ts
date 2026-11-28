/**
 * Step 6 (E4), first check: the printed statement period from the statement's own text, and rows inside
 * it. Synthetic layouts from the benchmark collection (fictional institutions).
 */
import { describe, it, expect } from 'vitest';
import { checkRowsWithinPeriod, describePeriodCheck, readPrintedPeriodFromText } from '../_shared/statementPeriodCheck';

describe('reading the printed period (no guessing)', () => {
  it.each([
    ['ISO', 'NORTHBRIDGE CREDIT UNION\nStatement period 2026-03-01 to 2026-03-31', { start: '2026-03-01', end: '2026-03-31' }],
    ['day-month-name', 'Harbourline Bank\nFrom 01 Mar 2026 to 31 Mar 2026', { start: '2026-03-01', end: '2026-03-31' }],
    ['month-name-day', 'Statement period: Mar 1, 2026 - Mar 31, 2026', { start: '2026-03-01', end: '2026-03-31' }],
    ['numeric, order PROVEN by a day over 12', 'Statement for the period 01/03/2026 - 31/03/2026', { start: '2026-03-01', end: '2026-03-31' }],
    ['numeric month-first, proven', 'Statement period 03/01/2026 - 03/31/2026', { start: '2026-03-01', end: '2026-03-31' }],
  ])('%s', (_l, text, expected) => {
    expect(readPrintedPeriodFromText(text)).toMatchObject(expected);
  });

  it.each([
    ['numeric and undecidable (both parts ≤ 12)', 'Statement period 01/03/2026 - 02/04/2026'],
    ['two different periods on the statement', 'Statement period 2026-03-01 to 2026-03-31\nPrevious period 2026-02-01 to 2026-02-28'],
    ['span over 62 days', 'Statement period 2026-01-01 to 2026-06-30'],
    ['end before start', 'Statement period 2026-03-31 to 2026-03-01'],
    ['a transaction row with "from" and one date', '2026-03-02 E-TRANSFER FROM A FRIEND 25.00'],
    ['no text', ''],
  ])('%s → unavailable', (_l, text) => {
    expect(readPrintedPeriodFromText(text)).toBeNull();
  });
});

describe('only a statement / period-ending date printed (cards)', () => {
  it('reads the ending date and uses a bounded window (45 days back, 3 days grace)', () => {
    const p = readPrintedPeriodFromText('MAPLEWOOD REWARDS MASTERCARD\nStatement date MAR 31, 2026Card ending 0000');
    expect(p).toMatchObject({ kind: 'ending', end: '2026-03-31', start: '2026-02-14' });
    expect(checkRowsWithinPeriod(p, ['2026-03-01', '2026-03-30']).status).toBe('ok');
    expect(checkRowsWithinPeriod(p, ['2025-03-01']).status).toBe('rows_outside_period'); // wrong year
    expect(checkRowsWithinPeriod(p, ['2026-04-30']).status).toBe('rows_outside_period'); // wrong month
  });
  it('a printed range always wins over an ending date', () => {
    expect(readPrintedPeriodFromText('Statement date Mar 31, 2026\nStatement period 2026-03-01 to 2026-03-31')).toMatchObject({ kind: 'range', start: '2026-03-01' });
  });
  it('two different ending dates → unavailable', () => {
    expect(readPrintedPeriodFromText('Statement date Mar 31, 2026\nClosing date Apr 30, 2026')).toBeNull();
  });
});

describe('rows inside the period', () => {
  const period = { start: '2026-03-01', end: '2026-03-31', source: 'statement_text' as const };
  it('all inside, or within the 3-day grace → ok', () => {
    expect(checkRowsWithinPeriod(period, ['2026-03-01', '2026-03-31', '2026-04-03', '2026-02-26']).status).toBe('ok');
  });
  it('a row outside (beyond grace), or undated → rows_outside_period', () => {
    expect(checkRowsWithinPeriod(period, ['2026-03-05', '2026-04-10'])).toMatchObject({ status: 'rows_outside_period', outside: 1, undated: 0 });
    expect(checkRowsWithinPeriod(period, ['2026-03-05', null])).toMatchObject({ status: 'rows_outside_period', undated: 1 });
    expect(checkRowsWithinPeriod(period, ['2025-03-05'])).toMatchObject({ status: 'rows_outside_period', outside: 1 }); // wrong year
  });
  it('no period → unavailable (neither holds nor verifies)', () => {
    expect(checkRowsWithinPeriod(null, ['2026-03-05']).status).toBe('unavailable');
  });
});

describe('evidence wording and card grace (owner + Prime HQ P5)', () => {
  const range = { start: '2026-03-01', end: '2026-03-31', source: 'statement_text' as const, kind: 'range' as const };
  const ending = { start: '2026-02-14', end: '2026-03-31', source: 'statement_text' as const, kind: 'ending' as const };
  it('a printed period and the estimated window are described differently; unavailable is never a pass', () => {
    expect(describePeriodCheck(checkRowsWithinPeriod(range, ['2026-03-05']))).toBe('passed: printed statement period');
    expect(describePeriodCheck(checkRowsWithinPeriod(ending, ['2026-03-05']))).toBe('passed: estimated window from the printed statement date');
    expect(describePeriodCheck(checkRowsWithinPeriod(null, ['2026-03-05']))).toBe('unavailable (not checked; never counts as passed)');
  });
  it('owed accounts: a charge dated 8 days before the period start is not a hold; a deposit account holds it', () => {
    expect(checkRowsWithinPeriod(range, ['2026-02-21'], { owedAccount: true }).status).toBe('ok');
    expect(checkRowsWithinPeriod(range, ['2026-02-21']).status).toBe('rows_outside_period');
    expect(checkRowsWithinPeriod(range, ['2026-04-04'], { owedAccount: true }).status).toBe('rows_outside_period'); // end grace stays 3
  });
  it('a period with no year on one side is unavailable, never the current year', () => {
    expect(readPrintedPeriodFromText('Statement period Oct 1 - Oct 31, 2026')).toBeNull();
  });
});
