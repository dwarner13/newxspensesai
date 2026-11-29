/**
 * Owner FINAL DATE CORRECTION (2026-11-28): Byte's statement breakdown never labels a date "posted" unless the
 * statement printed a posting date. posted_at is every committed row's primary date (commit-import writes it
 * equal to `date`), so it must not produce "(posted …)".
 */
import { describe, it, expect } from 'vitest';
import { renderStatementBreakdownMarkdown } from '../_lib/renderStatementBreakdown';

const render = (tx: Record<string, unknown>) =>
  renderStatementBreakdownMarkdown({ transactions: [tx] } as never, { includeNextActions: false });

describe('renderStatementBreakdown posting-date label', () => {
  it('posted_at alone (the primary date) is never shown as a posting date', () => {
    const out = render({ date: '2026-10-05', posted_at: '2026-10-05', merchant: 'PETRO-CANADA', amount: -16.26 });
    expect(out).toContain('2026-10-05');
    expect(out).not.toContain('(posted');
  });

  it('an explicitly printed posting date is still shown', () => {
    const out = render({ date: '2026-10-05', posting_date: '2026-10-07', merchant: 'PETRO-CANADA', amount: -16.26 });
    expect(out).toContain('(posted 2026-10-07)');
  });
});
