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

// AI Architecture HQ condition: promotional or insert text must never refuse a CAD statement.
describe('no false holds from promotional text', () => {
  const header = [
    'Bank of Montreal', 'Everyday Banking', 'Primary Chequing Account', 'Account number 1234 5678-901',
    'For the period ending March 31, 2026', 'Summary of your account', 'Opening balance 2,500.00',
  ];
  const body = Array.from({ length: 30 }, (_, i) => `Mar ${String(1 + (i % 28)).padStart(2, '0')} POS PURCHASE SYNTHETIC STORE ${10 + i}.00 ${2400 - i}.00`);

  it('(a) CAD statement + a USD-account promo line → CAD assumed, imports', () => {
    const t = [...header, ...body, 'Open a US dollar account today and save on exchange fees', 'Ask about our USD savings account'].join('\n');
    const c = detectStatementCurrency(t);
    expect(c).toMatchObject({ code: 'CAD', basis: 'assumed_default' });
    expect(currencyHold(c)).toBeNull();
  });

  it('(b) CAD statement saying "Canadian dollars" + a USD promo → CAD, not conflicting', () => {
    const t = [...header, 'All amounts are in Canadian dollars', ...body, 'US Dollar Visa: apply now at www.example.com'].join('\n');
    const c = detectStatementCurrency(t);
    expect(c).toMatchObject({ code: 'CAD', basis: 'printed' });
    expect(currencyHold(c)).toBeNull();
  });

  it('(c) a real USD account header → held', () => {
    const t = ['Bank of Montreal', 'US Dollar Account', 'Account number 1234 5678-901', ...body].join('\n');
    expect(currencyHold(detectStatementCurrency(t))?.reason).toBe('currency_not_supported');
  });

  it('a promo inside the header region is still ignored', () => {
    const t = ['Bank of Montreal', 'Introducing the US Dollar Visa: apply today', ...header.slice(1), ...body].join('\n');
    expect(detectStatementCurrency(t)).toMatchObject({ code: 'CAD', basis: 'assumed_default' });
  });

  it('account-type wording deep in the body (an insert, not the account) is ignored', () => {
    const t = [...header, ...body, 'USD account holders: see page 4'].join('\n');
    expect(detectStatementCurrency(t).basis).toBe('assumed_default');
  });

  it('existing BMO golden fixtures (synthetic) stay CAD and are never held', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const dir = path.join(__dirname, 'fixtures/pdf-parse-golden');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.txt'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const c = detectStatementCurrency(fs.readFileSync(path.join(dir, f), 'utf8'));
      expect(currencyHold(c), f).toBeNull();
      expect(c.code, f).toBe('CAD');
    }
  });

  // AI Architecture HQ: the worse error is a USD statement silently imported as CAD. Header lines
  // routinely share space with a URL, a phone number or service text; these must still be HELD.
  it.each([
    ['USD header + URL', 'U.S. Dollar Account Statement   www.example.com'],
    ['USD header + phone', 'US Dollar Account   Questions? 1-800-555-0100'],
    ['USD header + "visit us"', 'USD Chequing Account. Visit us at any branch'],
    ['explicit amounts + service text', 'All amounts in US dollars. Visit us at www.example.com'],
    ['Currency label + phone', 'Currency: USD   Questions? 1-800-555-0100'],
  ])('%s → held as currency_not_supported', (_label, headerLine) => {
    const t = ['Synthetic Bank', headerLine, 'Account number 1234 5678-901', ...body].join('\n');
    expect(currencyHold(detectStatementCurrency(t))?.reason).toBe('currency_not_supported');
  });

  it('an explicit "amounts in US dollars" deep in the body is still evidence (never suppressed)', () => {
    const t = [...header, ...body, 'Note: all amounts are shown in U.S. dollars'].join('\n');
    expect(detectStatementCurrency(t)).toMatchObject({ code: 'USD', basis: 'printed' });
  });

  // AI Architecture HQ: per-transaction FX rows phrased as "amount in US dollars" must not count.
  it.each([
    'Amount in U.S. dollars 11.50 converted at 1.3712',
    'Original amount in US dollars: 11.50',
    'Amount in US dollars $11.50',
  ])('CAD card row "%s" stays CAD', (row) => {
    const t = [...header, 'MAR 03 SYNTHETIC STORE NY 15.80', row].join('\n');
    expect(detectStatementCurrency(t)).toMatchObject({ code: 'CAD', basis: 'assumed_default' });
  });

  it('a CAD card that says "Canadian dollars" and has a USD FX row is CAD, not conflicting', () => {
    const t = [...header, 'All amounts are in Canadian dollars', 'Amount in U.S. dollars 11.50 converted at 1.3712'].join('\n');
    expect(detectStatementCurrency(t)).toMatchObject({ code: 'CAD', basis: 'printed' });
  });

  it.each([
    'All amounts are in US dollars',
    'Amounts shown in U.S. dollars',
    'All amounts in US dollars.',
    'Amount is stated in US dollars',
  ])('statement-level "%s" is still held', (line) => {
    const t = ['Synthetic Bank', line, ...body].join('\n');
    expect(currencyHold(detectStatementCurrency(t))?.reason).toBe('currency_not_supported');
  });

  it('"Foreign currency: USD 11.50" on a CAD card is a purchase line, not a currency label', () => {
    const t = [...header, 'MAR 03 SYNTHETIC STORE NY 15.80', 'Foreign currency: USD 11.50', 'Currency - USD 11.50'].join('\n');
    expect(detectStatementCurrency(t)).toMatchObject({ code: 'CAD', basis: 'assumed_default' });
  });

  it('typical RBC Visa / card text with USD purchase lines stays CAD', () => {
    const t = [
      'RBC Avion Visa Infinite', 'STATEMENT FROM MAR 01 TO MAR 31, 2026', 'New balance $1,234.56', 'Account number 4500 **** **** 1234',
      'MAR 03 MAR 04 SYNTHETIC STORE NEW YORK NY $15.80', 'Foreign Currency - USD 11.50 Exchange rate 1.373913',
      'MAR 09 MAR 10 PAYMENT - THANK YOU / PAIEMENT - MERCI -$500.00',
    ].join('\n');
    expect(detectStatementCurrency(t)).toMatchObject({ code: 'CAD', basis: 'assumed_default' });
  });
});

describe('normalize-transactions uses the detection', () => {
  it('records statementCurrency on the import and stages rows with it (no hard-coded CAD left)', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const src = fs.readFileSync(path.join(__dirname, '../normalize-transactions.ts'), 'utf8');
    expect(src).toMatch(/const statementCurrency = detectStatementCurrency\(guardedOcrInputText\);/);
    // Arch HQ: evidence keys come from normalize's memory (memBase), never from the read-back.
    expect(src).toMatch(/const currencyPayload = \{ \.\.\.memBase\(existingSbdCur\), statementCurrency \};[\s\S]*statement_breakdown_json: currencyPayload/);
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
