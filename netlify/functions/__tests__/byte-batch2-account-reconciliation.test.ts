/**
 * Batch 2 (owner "BYTE LIVE BENCHMARK ACCEPTANCE" 2026-11-28): account-specific reconciliation.
 * Synthetic statements only (fictional institutions; figures from the live benchmark's synthetic set).
 */
import { describe, it, expect } from 'vitest';
import { anchoredTo, buildReconciliationBasis, decideReconciliation, detectAccountClass } from '../_shared/accountReconciliation';

const LOC_TEXT = [
  'PRAIRIE TRUST', 'Personal Line of Credit   Limit $15,000.00', 'Statement for the period 01/03/2026 - 31/03/2026',
  'Opening balance owing 4,200.00', 'Total advances 1,224.36', 'Total payments 340.46', 'Closing balance owing 5,083.90',
  'Date Description Advances Payments Balance owing', '01/03/2026 ADVANCE TO CHEQUING 50.35 4,250.35',
].join('\n');
// What Claude returned in the benchmark: payments as "deducted" (they reduce what is owed).
const LOC_PRINTED = { openingBalance: 4200, closingBalance: 5083.9, totalDeducted: 340.46, totalAdded: 1224.36 };

const CARD_TEXT = [
  'MAPLEWOOD REWARDS MASTERCARD', 'Previous balance $640.00', 'Payments & credits -$424.20', 'Purchases & debits $1,651.03',
  'NEW BALANCE $1,866.83', 'Minimum payment due $56.00',
].join('\n');
const CARD_PRINTED = { openingBalance: 640, closingBalance: 1866.83, totalDeducted: 1651.03, totalAdded: 424.2 };

describe('account class (generic wording only)', () => {
  it('owed for card / line-of-credit wording; deposit otherwise', () => {
    expect(detectAccountClass(LOC_TEXT)).toBe('owed');
    expect(detectAccountClass(CARD_TEXT)).toBe('owed');
    expect(detectAccountClass('NORTHBRIDGE CREDIT UNION\nEveryday Chequing\nBalance forward 2,400.00\nMASTERCARD PAYMENT 120.00')).toBe('deposit');
    expect(detectAccountClass('', 'Personal Line of Credit')).toBe('owed');
  });
});

describe('orientation from the statement\'s own arithmetic', () => {
  it('line of credit: Claude\'s totals are swapped (payments as "deducted") → reconciles with correctly signed rows', () => {
    const basis = buildReconciliationBasis(LOC_PRINTED, LOC_PRINTED, LOC_TEXT);
    expect(basis).toMatchObject({ accountClass: 'owed', totalsOrientation: 'swapped', printedFiguresBalance: true });
    // Rows: advances negative (money out) 1,224.36; payments positive 340.46.
    expect(decideReconciliation(LOC_PRINTED, basis, 1224.36, 340.46)).toMatchObject({ state: 'reconciled', method: 'totals', expected: { out: 1224.36, in: 340.46 } });
  });

  it('line of credit with every row sign FLIPPED → held (orientation comes from printed figures, not from the rows)', () => {
    const basis = buildReconciliationBasis(LOC_PRINTED, LOC_PRINTED, LOC_TEXT);
    expect(decideReconciliation(LOC_PRINTED, basis, 340.46, 1224.36).state).toBe('failed');
  });

  it('card: totals as named (purchases = deducted) → reconciles', () => {
    const basis = buildReconciliationBasis(CARD_PRINTED, CARD_PRINTED, CARD_TEXT);
    expect(basis).toMatchObject({ accountClass: 'owed', totalsOrientation: 'as_named', printedFiguresBalance: true });
    expect(decideReconciliation(CARD_PRINTED, basis, 1651.03, 424.2).state).toBe('reconciled');
  });

  it('a deposit account is NEVER swapped: reversed rows are a mismatch and hold', () => {
    const text = 'Everyday Chequing\nBalance forward 900.00\nTotal withdrawals 300.00\nTotal deposits 200.00\nEnding balance 800.00';
    const printed = { openingBalance: 900, closingBalance: 800, totalDeducted: 300, totalAdded: 200 };
    const basis = buildReconciliationBasis(printed, printed, text);
    expect(basis).toMatchObject({ accountClass: 'deposit', totalsOrientation: 'as_named' });
    expect(decideReconciliation(printed, basis, 300, 200).state).toBe('reconciled');
    expect(decideReconciliation(printed, basis, 200, 300).state).toBe('failed');
  });
});

describe('credit card interest, fees and refunds', () => {
  // Printed: previous 500.00, payments 200.00, purchases 300.00, interest 12.34, fees 5.00, new 617.34.
  const text = ['NORTH STAR VISA', 'Previous balance 500.00', 'Payments & credits 200.00', 'Purchases 300.00', 'Interest charges 12.34', 'Fees 5.00', 'New balance 617.34', 'Minimum payment due 25.00'].join('\n');
  // Claude put only purchases in totalDeducted (interest and fees printed separately).
  const printed = { openingBalance: 500, closingBalance: 617.34, totalDeducted: 300, totalAdded: 200 };
  const rowsOut = 300 + 12.34 + 5; // purchases + interest + fee rows
  const rowsIn = 200 - 0; // payment (a refund would be another positive row)

  it('totals miss interest/fees, the printed figures do not balance on their own → balances agree → LIMITED, never reconciled (owner: balances alone do not prove completeness)', () => {
    const basis = buildReconciliationBasis(printed, printed, text);
    expect(basis.printedFiguresBalance).toBe(false);
    expect(basis.anchoredOpening).toBe(500);
    expect(basis.anchoredClosing).toBe(617.34);
    expect(decideReconciliation(printed, basis, rowsOut, rowsIn)).toMatchObject({ state: 'limited', method: 'balance_identity', balancesAgree: true });
  });

  it('a missing interest row → the balance identity fails → held', () => {
    const basis = buildReconciliationBasis(printed, printed, text);
    expect(decideReconciliation(printed, basis, 300 + 5, rowsIn).state).toBe('failed');
  });

  it('a refund is money in (positive row) and is checked like a payment', () => {
    const t = ['NORTH STAR VISA', 'Previous balance 500.00', 'Payments & credits 230.00', 'Purchases & debits 300.00', 'New balance 570.00', 'Minimum payment due 25.00'].join('\n');
    const p = { openingBalance: 500, closingBalance: 570, totalDeducted: 300, totalAdded: 230 };
    const basis = buildReconciliationBasis(p, p, t);
    expect(decideReconciliation(p, basis, 300, 200 + 30).state).toBe('reconciled'); // payment 200 + refund 30
    expect(decideReconciliation(p, basis, 330, 200).state).toBe('failed'); // refund read as a purchase
  });

  it('when the printed figures DO balance but the rows do not match the totals → held (rows are wrong)', () => {
    const basis = buildReconciliationBasis(CARD_PRINTED, CARD_PRINTED, CARD_TEXT);
    expect(decideReconciliation(CARD_PRINTED, basis, 1600, 424.2)).toMatchObject({ state: 'failed', method: 'totals' });
  });
});

describe('statements that print only opening and closing balances', () => {
  const text = ['Harbourline Bank', 'High Interest Savings Account', 'OPENING BALANCE 7,600.00', '05 Mar 2026 POS ORCHARD MARKET 40.00 7,560.00', '10 Mar 2026 INTEREST PAID 12.50 7,572.50', 'CLOSING BALANCE 7,572.50'].join('\n');
  it('anchored opening and closing that agree → LIMITED with balancesAgree (balances alone never establish complete extraction)', () => {
    const p = { openingBalance: 7600, closingBalance: 7572.5 };
    const basis = buildReconciliationBasis(p, p, text);
    expect(decideReconciliation({ totalDeducted: null, totalAdded: null }, basis, 40, 12.5)).toMatchObject({ state: 'limited', method: 'balance_identity', balancesAgree: true });
    // ...but balances that DISAGREE with the rows are evidence of an error → failed (held as a mismatch).
    expect(decideReconciliation({ totalDeducted: null, totalAdded: null }, basis, 40, 0)).toMatchObject({ state: 'failed', balancesAgree: false });
  });

  it('Prime P5 precondition: a closing balance calculated after a DROPPED last row equals a running balance, which is not anchored → never evidence → limited', () => {
    // Claude dropped the INTEREST PAID row and "calculated" closing 7,560.00 (the previous running balance).
    const p = { openingBalance: 7600, closingBalance: 7560 };
    expect(anchoredTo(text, 7560, /\b(closing|ending|new)\b[^\n]*\bbalance\b/i)).toBe(false);
    const basis = buildReconciliationBasis(p, p, text);
    expect(basis.anchoredClosing).toBeNull();
    expect(decideReconciliation({ totalDeducted: null, totalAdded: null }, basis, 40, 0).state).toBe('limited');
  });

  it('a label on its own line followed by the figure counts as anchored (common in PDF text)', () => {
    expect(anchoredTo('Closing balance\n1,234.56', 1234.56, /\bclosing\b[^\n]*\bbalance\b/i)).toBe(true);
    expect(anchoredTo('Closing balance\n1,111.11\n1,234.56', 1234.56, /\bclosing\b[^\n]*\bbalance\b/i)).toBe(false);
  });

  it('no totals and no anchored balances → limited (unchanged)', () => {
    expect(decideReconciliation({ totalDeducted: null, totalAdded: null }, null, 10, 0).state).toBe('limited');
  });
});

describe('the OCR ";" correction does not create false printed-total matches (owner check)', () => {
  it('";" is accepted only as a thousands separator before exactly three digits and two decimals', async () => {
    const { moneyCentsCounts } = await import('../_shared/totalsEvidence');
    const c = moneyCentsCounts(['Total debits : 1;070.12', 'ref 12;34.56', 'x 1;0701.20', 'qty 3;070', 'a 12.34;567.89', 'b 5;070.1'].join('\n'));
    expect(c.get(107012)).toBe(1); // the genuine OCR misread
    expect(c.has(123456)).toBe(false); // wrong group size: not one figure
    expect(c.has(107012 * 10)).toBe(false);
    expect(c.has(307000)).toBe(false); // no decimals: not money
    expect(c.has(1234567.89 * 100)).toBe(false); // two figures are never glued together
    expect(c.has(507010)).toBe(false); // one decimal: not money
  });

  it('a ";" reading only adds an occurrence: a calculated single-row total stays NOT printed', async () => {
    const { classifyTotalsProvenance } = await import('../_shared/totalsEvidence');
    // One row 1,070.12, OCR printed it as "1;070.12"; no total line. Still explained by the row.
    expect(classifyTotalsProvenance({ totalDeducted: 1070.12 }, 'POS STORE 1;070.12', [-1070.12]).fields.totalDeducted).toBe('not_in_text');
  });

  it('a false "printed" match can only hold: the rows must still add up to the figure', () => {
    const decision = decideReconciliation({ totalDeducted: 1070.12, totalAdded: 0 }, null, 1000, 0);
    expect(decision.state).toBe('failed');
  });
});

describe('Prime HQ P5 follow-up: a deposit statement printing "New balance" is never treated as owed', () => {
  const text = ['Coastline Savings Bank', 'Everyday Chequing', 'Previous balance 900.00', 'Total withdrawals 300.00', 'Total deposits 200.00', 'New balance 800.00'].join('\n');
  const printed = { openingBalance: 900, closingBalance: 800, totalDeducted: 300, totalAdded: 200 };

  it('"New balance" alone does not make an account owed', () => {
    expect(detectAccountClass(text)).toBe('deposit');
    expect(detectAccountClass('New balance 800.00\nMinimum payment due 25.00')).toBe('owed'); // with a strong cue
  });

  it('rows with EVERY direction inverted are never reconciled', () => {
    const basis = buildReconciliationBasis(printed, printed, text);
    expect(basis).toMatchObject({ accountClass: 'deposit', totalsOrientation: 'as_named' });
    expect(decideReconciliation(printed, basis, 200, 300).state).toBe('failed'); // inverted
    expect(decideReconciliation(printed, basis, 300, 200).state).toBe('reconciled'); // correct
  });
});
