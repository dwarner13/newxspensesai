/**
 * TEST-ONLY copy of the PRE-AR-1c inflow purpose rule (financial-taxonomy.ts before 2026-11-27), used
 * solely by the before/after comparison the owner asked for ("report summary changes before release").
 * Never imported by product code.
 */
import { NON_SPEND_CATEGORY_PURPOSE, NON_SPEND_SUBCATEGORY_PURPOSE, NOT_A_REFUND_CATEGORIES } from '../../financial-taxonomy';

export function legacyInflowPurpose(category: string | null | undefined, subcategory: string | null | undefined): string {
  const cat = (category || '').trim().toLowerCase();
  const sub = (subcategory || '').trim().toLowerCase();
  const cp = NON_SPEND_CATEGORY_PURPOSE[cat];
  const sp = NON_SPEND_SUBCATEGORY_PURPOSE[sub];
  if (cp === 'transfer' || (!cp && sp === 'transfer')) return 'transfer_in';
  if (cp === 'debt_payment' || (!cp && sp === 'debt_payment')) return 'debt_repayment_in';
  const nonSpend = cp ?? sp;
  if (nonSpend && nonSpend !== 'income_category') return 'income';
  if (!nonSpend && !NOT_A_REFUND_CATEGORIES.has(cat)) return 'refund';
  return 'income';
}
