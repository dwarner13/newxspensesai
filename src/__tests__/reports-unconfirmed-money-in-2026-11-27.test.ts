/**
 * Owner GO 2026-11-27 (direct): Reports shows "Money in — purpose not confirmed" from the served
 * figure only (Prime HQ f4734a9b, owner O-C7-1). Deposits stay distinct from Actual Income. The UI
 * never computes the figure and never re-words the served label.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const root = path.resolve(__dirname, '../..');
const hook = fs.readFileSync(path.join(root, 'src/hooks/useReportsData.ts'), 'utf8');
const page = fs.readFileSync(path.join(root, 'src/pages/ReportsV2/ReportsPageV2.tsx'), 'utf8');

describe('Reports: money in, purpose not confirmed', () => {
  it('takes the grand figure and label from the served summary', () => {
    expect(hook).toMatch(/summary\?\.unconfirmedMoneyIn\s*\n?\s*\?\s*\{ amount: summary\.unconfirmedMoneyIn\.amount, count: summary\.unconfirmedMoneyIn\.count, label: summary\.unconfirmedMoneyIn\.label \}/);
  });
  it('takes the per-statement figure from perStatement, never a sum', () => {
    expect(hook).toMatch(/unconfirmedMoneyIn: p && typeof p\.unconfirmedMoneyIn === 'number' \? p\.unconfirmedMoneyIn : null/);
    expect(hook).not.toMatch(/unconfirmedMoneyIn[^\n]*(reduce|\+=|deposits\s*-|- *actualIncome)/);
  });
  it('shows Deposits separately from Actual Income', () => {
    expect(page).toMatch(/<StatCard label=\{FINANCIAL_LABELS\.deposits\} value=\{fmtCAD\(data\.deposits\)\}/);
    expect(page).toMatch(/<StatCard label=\{FINANCIAL_LABELS\.actualIncome\} value=\{fmtCAD\(data\.grandTotalIncome\)\}/);
  });
  it('renders the served label, hides the card when not served, and says it is not income', () => {
    expect(page).toMatch(/label=\{data\.unconfirmedMoneyIn\.label\}/);
    expect(page).toMatch(/data\.unconfirmedMoneyIn && data\.unconfirmedMoneyIn\.count > 0 &&/);
    expect(page).toMatch(/part of \$\{FINANCIAL_LABELS\.deposits\}, not counted as \$\{FINANCIAL_LABELS\.actualIncome\}/);
    expect(page).not.toMatch(/Money in — purpose not confirmed/);
  });
});
