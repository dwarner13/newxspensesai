/**
 * Owner AR-1c engine review, two tiers (Prime HQ cd54ebd5); rendering approved by the owner directly
 * to UI/UX on 2026-11-27: Actual Income is confirmed only, and the served "Income suggested by
 * category — not confirmed" line is shown beside it on every screen that shows Actual Income, only
 * when served and above zero, never added in.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { suggestedIncomeAmount, suggestedIncomeText } from '../components/finance/SuggestedIncome';
import { FINANCIAL_LABELS } from '../lib/financialLabels';

const root = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');
type Labels = Parameters<typeof suggestedIncomeAmount>[0];
const withSuggested = (amount: number) => ({ labels: { incomeSuggested: { amount, cents: amount * 100, count: 3 } } }) as unknown as Labels;

describe('suggested income helper', () => {
  it('uses the served amount and wording', () => {
    expect(suggestedIncomeAmount(withSuggested(1240))).toBe(1240);
    expect(suggestedIncomeText(withSuggested(1240), 'CAD')).toContain(FINANCIAL_LABELS.incomeSuggested);
    expect(FINANCIAL_LABELS.incomeSuggested).toBe('Income suggested by category — not confirmed');
  });
  it('shows nothing when not served or zero', () => {
    expect(suggestedIncomeAmount(null)).toBeNull();
    expect(suggestedIncomeAmount({ labels: {} } as unknown as Labels)).toBeNull();
    expect(suggestedIncomeAmount(withSuggested(0))).toBeNull();
    expect(suggestedIncomeText(withSuggested(0))).toBeNull();
  });
});

const SCREENS = [
  'src/pages/DashboardV2/DashboardHomeV2.tsx',
  'src/pages/dashboard/TransactionsPageV2.tsx',
  'src/pages/ReportsV2/ReportsPageV2.tsx',
  'src/pages/CategoriesV2/CategoriesPageV2.tsx',
  'src/pages/dashboard/SmartCategoriesPage.tsx',
  'src/pages/MyStoryV2/MyFinancialStoryV2.tsx',
  'src/pages/PrimeChatV2/PrimeChatV2.tsx',
  'src/pages/PrimeChatV2/usePrimeBriefingData.ts',
];

describe('Tax Summary (tax-summary engine, Prime HQ efe750b3)', () => {
  const tax = read('src/pages/dashboard/TaxWorkspacePage.tsx');
  it('shows the served suggestion beside confirmed Actual Income, never added in', () => {
    expect(tax).toMatch(/tax\.engine\.incomeSuggestedCents \/ 100/);
    expect(tax).toMatch(/\$\{FINANCIAL_LABELS\.incomeSuggested\} \$\$\{fmt\(incomeSuggested\)\}/);
    expect(tax).not.toMatch(/incomeCents\s*\+\s*[\w.?]*incomeSuggestedCents|incomeSuggestedCents\s*\+\s*[\w.?]*incomeCents/);
  });
});

describe('every screen showing Actual Income shows the suggested line', () => {
  it.each(SCREENS)('%s', (p) => {
    const s = read(p);
    expect(s).toMatch(/from ["']@\/components\/finance\/SuggestedIncome["']/);
    expect(s).toMatch(/suggestedIncomeText\(|<SuggestedIncomeLine /);
  });
  it.each([...SCREENS, 'src/hooks/useReportsData.ts', 'src/components/finance/SuggestedIncome.tsx'])('%s never adds suggested into Actual Income', (p) => {
    const s = read(p);
    expect(s).not.toMatch(/actualIncome[\w.]*\s*\+\s*[\w.?]*incomeSuggested|incomeSuggested[\w.]*\s*\+\s*[\w.?]*actualIncome/);
  });
});
