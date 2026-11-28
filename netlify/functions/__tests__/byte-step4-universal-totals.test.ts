/**
 * Step 4 (owner GO 2026-11-28): universal printed-totals reader, from the statement's own text and
 * independent of Claude. Synthetic statements only (fictional institutions), including the embedded text
 * shapes the live benchmark produced (labels glued to figures) and the OCR column-dump shape.
 */
import { describe, it, expect } from 'vitest';
import { readPrintedTotalsUniversal } from '../_shared/universalTotalsReader';

const lines = (...l: string[]) => l.join('\n');

describe('reads printed summaries in unfamiliar layouts', () => {
  it('deposit account, summary at the top, labels glued to figures (embedded PDF text)', () => {
    const t = lines('NORTHBRIDGE CREDIT UNION', 'Everyday Chequing | Member 000-SYNTH', 'Balance forward2,400.00', 'Total withdrawals1,177.60', 'Total deposits1,369.58', 'Ending balance2,591.98',
      'DateTransaction detailsWithdrawalsDepositsBalance', '2026-03-01PAYROLL DEPOSIT ACME LTD398.682,798.68');
    expect(readPrintedTotalsUniversal(t)).toMatchObject({ accountClass: 'deposit', openingBalance: 2400, totalDeducted: 1177.6, totalAdded: 1369.58, closingBalance: 2591.98, method: { out: 'total', in: 'total' } });
  });

  it('credit card ("Payments & credits" / "Purchases & debits", $ and minus signs)', () => {
    const t = lines('MAPLEWOOD REWARDS MASTERCARD', 'Previous balance$640.00', 'Payments & credits-$424.20', 'Purchases & debits$1,651.03', 'NEW BALANCE$1,866.83', 'Minimum payment due$56.00');
    expect(readPrintedTotalsUniversal(t)).toMatchObject({ accountClass: 'owed', openingBalance: 640, totalAdded: 424.2, totalDeducted: 1651.03, closingBalance: 1866.83 });
  });

  it('line of credit: advances are money OUT, payments money IN (labels, not field names)', () => {
    const t = lines('PRAIRIE TRUST', 'Personal Line of Credit   Limit $15,000.00', 'Opening balance owing4,200.00', 'Total advances1,224.36', 'Total payments340.46', 'Closing balance owing5,083.90');
    expect(readPrintedTotalsUniversal(t)).toMatchObject({ accountClass: 'owed', totalDeducted: 1224.36, totalAdded: 340.46, openingBalance: 4200, closingBalance: 5083.9 });
  });

  it('card with interest and fees printed separately: out = purchases + interest + fees (components)', () => {
    const t = lines('NORTH STAR VISA', 'Previous balance 500.00', 'Payments 200.00', 'Purchases 300.00', 'Interest charges 12.34', 'Fees 5.00', 'New balance 617.34', 'Minimum payment due 25.00', 'Annual interest rate 19.99%');
    const r = readPrintedTotalsUniversal(t);
    expect(r).toMatchObject({ accountClass: 'owed', totalDeducted: 317.34, totalAdded: 200, closingBalance: 617.34, method: { out: 'components', in: 'components' } });
  });

  it('label on one line, figure alone on the next line', () => {
    const t = lines('Statement summary', 'Total debits', ': 1;070.12', 'Total credits 1,176.20', 'Opening balance', '7,600.00', 'Closing balance', '7,706.08');
    expect(readPrintedTotalsUniversal(t)).toMatchObject({ totalDeducted: 1070.12, totalAdded: 1176.2, openingBalance: 7600, closingBalance: 7706.08 });
  });
});

describe('never misreads', () => {
  it('an OCR column dump (label followed by two figure-only lines) is ambiguous and not taken', () => {
    // From the live benchmark's savings scan: "CLOSING BALANCE" is followed by total credits, then closing.
    const t = lines('Total debits', ': 1;070.12', 'Total credits', 'CLOSING BALANCE', '1,176.20', '7,706.08');
    const r = readPrintedTotalsUniversal(t);
    expect(r?.closingBalance ?? null).toBeNull();
    expect(r?.totalAdded ?? null).toBeNull();
  });

  it('transaction rows are never totals, even when their description looks like a label', () => {
    const t = lines('2026-03-05 PAYMENT RECEIVED - THANK YOU 300.00', 'MAR 07 INTEREST CHARGES 12.34', '05 Mar 2026 TOTAL DEPOSIT TRANSFER 80.00');
    expect(readPrintedTotalsUniversal(t)).toBeNull();
  });

  it('rate, limit and due-date lines are not totals', () => {
    const t = lines('Credit limit 5,000.00', 'Minimum payment due 25.00', 'Interest rate 19.99%', 'Available credit 4,382.66');
    expect(readPrintedTotalsUniversal(t)).toBeNull();
  });

  it('a role read twice with different values is dropped (conflict)', () => {
    const t = lines('Total withdrawals 300.00', 'Total deposits 200.00', 'Total withdrawals 310.00');
    const r = readPrintedTotalsUniversal(t);
    expect(r?.totalDeducted ?? null).toBeNull();
    expect(r?.totalAdded).toBe(200);
  });

  it('all four read but inconsistent (a misread) → nothing is returned', () => {
    const t = lines('Opening balance 900.00', 'Total withdrawals 300.00', 'Total deposits 200.00', 'Closing balance 850.00');
    expect(readPrintedTotalsUniversal(t)).toBeNull();
  });

  it('a statement that prints no summary → null (limited verification stays limited)', () => {
    const t = lines('Everyday Chequing', '2026-03-01 PAYROLL DEPOSIT ACME LTD 398.68 1,298.68', '2026-03-02 POS BLUEFIN FUEL 68.24 1,230.44');
    expect(readPrintedTotalsUniversal(t)).toBeNull();
  });

  it('components are never summed for a deposit account', () => {
    const t = lines('Everyday Chequing', 'Payments 200.00', 'Fees 5.00');
    expect(readPrintedTotalsUniversal(t)).toBeNull();
  });
});
