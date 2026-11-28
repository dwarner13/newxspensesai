/**
 * Owner gap 2 (2026-11-27): explicit statement currency detection. Synthetic statement text only.
 */
import { describe, it, expect } from 'vitest';
import { detectStatementCurrency, currencyHold } from '../_shared/statementCurrency';

describe('detectStatementCurrency', () => {
  it('a Canadian statement that never says "CAD" is an explicit ASSUMPTION of CAD, not a detection', () => {
    const t = 'Synthetic Bank\nEveryday Banking\nOpening balance $1,000.00\nMar 05 POS PURCHASE $12.50';
    expect(detectStatementCurrency(t)).toEqual({ code: 'CAD', basis: 'assumed_default', evidence: [] });
  });

  it('a US-dollar account statement is detected as USD from statement-level wording', () => {
    const t = 'Synthetic Bank\nUS Dollar Account\nAll amounts are shown in U.S. dollars\nOpening balance 1,000.00';
    const c = detectStatementCurrency(t);
    expect(c.code).toBe('USD');
    expect(c.basis).toBe('printed');
    expect(c.evidence.length).toBeGreaterThan(0);
  });

  it('a CAD card statement listing US-dollar purchases stays CAD (per-transaction FX lines are ignored)', () => {
    const t = [
      'Synthetic Card Statement',
      'Mar 03 SYNTHETIC STORE NY 15.80',
      'Foreign Currency - USD 11.50 @ exchange rate 1.3739',
      'Converted from USD',
    ].join('\n');
    expect(detectStatementCurrency(t)).toMatchObject({ code: 'CAD', basis: 'assumed_default' });
  });

  it('an explicit "Currency: USD" label counts; "amounts in Canadian dollars" counts as printed CAD', () => {
    expect(detectStatementCurrency('Statement currency: USD')).toMatchObject({ code: 'USD', basis: 'printed' });
    expect(detectStatementCurrency('All amounts in Canadian dollars')).toMatchObject({ code: 'CAD', basis: 'printed' });
  });

  it('euros and pounds are recognised', () => {
    expect(detectStatementCurrency('All amounts are in euros').code).toBe('EUR');
    expect(detectStatementCurrency('Amounts shown in pounds sterling').code).toBe('GBP');
  });

  it('two different stated currencies → conflicting, never guessed', () => {
    const c = detectStatementCurrency('Canadian Dollar Account\nUSD Account summary');
    expect(c).toMatchObject({ code: null, basis: 'conflicting' });
  });

  it('empty or missing text → assumed CAD', () => {
    expect(detectStatementCurrency('').basis).toBe('assumed_default');
    expect(detectStatementCurrency(null).basis).toBe('assumed_default');
  });
});

describe('normalize-transactions uses the detection', () => {
  it('records statementCurrency on the import and stages rows with it (no hard-coded CAD left)', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const src = fs.readFileSync(path.join(__dirname, '../normalize-transactions.ts'), 'utf8');
    expect(src).toMatch(/const statementCurrency = detectStatementCurrency\(guardedOcrInputText\);/);
    expect(src).toMatch(/statement_breakdown_json: \{ \.\.\.existingSbdCur, statementCurrency \}/);
    expect(src).not.toMatch(/currency: 'CAD'/);
    expect(src).not.toMatch(/\|\| 'CAD',/);
  });
});

describe('currencyHold', () => {
  it('holds a stated non-CAD currency with a plain message', () => {
    expect(currencyHold({ code: 'USD', basis: 'printed', evidence: ['x'] })).toEqual({
      reason: 'currency_not_supported',
      message: "This statement is in US dollars (USD), so it wasn't imported. Only statements in Canadian dollars can be imported right now.",
    });
  });
  it('holds conflicting currencies', () => {
    expect(currencyHold({ code: null, basis: 'conflicting', evidence: [] })?.reason).toBe('currency_unclear');
  });
  it('does not hold CAD, stated or assumed, or a missing record (today\'s behaviour)', () => {
    expect(currencyHold({ code: 'CAD', basis: 'printed', evidence: [] })).toBeNull();
    expect(currencyHold({ code: 'CAD', basis: 'assumed_default', evidence: [] })).toBeNull();
    expect(currencyHold(undefined)).toBeNull();
  });
});
