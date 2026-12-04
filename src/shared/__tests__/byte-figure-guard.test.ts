import { describe, it, expect } from 'vitest';
import { guardByteFigures, BYTE_FIGURE_LIMITATION } from '../byte-figure-guard';

const none = { engineFigures: [], recordFigures: [], recordCounts: [], userMessage: '' };

describe('Byte Batch 1 — interim figure guard (figures must be SUPPORTED by this turn\'s tool results)', () => {
  it('keeps "12 transactions committed" when byte_import_status returned 12 this turn', () => {
    const r = guardByteFigures('Your Harbourline statement is imported: 12 transactions committed.', { ...none, recordCounts: [12, 1] });
    expect(r.replacedSentences).toBe(0);
    expect(r.text).toContain('12 transactions committed');
  });

  it('replaces a count the tools did not return (a tool ran, but the figure is not in its result)', () => {
    const r = guardByteFigures('You have 30 transactions in March.', { ...none, recordCounts: [12] });
    expect(r.replacedSentences).toBe(1);
    expect(r.reasons.unsupportedCount).toBe(1);
    expect(r.text).toBe(BYTE_FIGURE_LIMITATION);
  });

  it('replaces "March spending" with no tool run at all (the live failure)', () => {
    const r = guardByteFigures('In March you spent $1,070.12 across 12 purchases.', none);
    expect(r.replacedSentences).toBe(1);
    expect(r.reasons.unsupportedMoney).toBe(1);
    expect(r.text).toBe(BYTE_FIGURE_LIMITATION);
  });

  it('keeps an engine figure matched to the cent, in $ or CAD form; replaces a one-cent mismatch', () => {
    const ev = { ...none, engineFigures: [1176.2, 1070.12] };
    expect(guardByteFigures('Money in for the period was CAD 1,176.20.', ev).replacedSentences).toBe(0);
    expect(guardByteFigures('Money out was $1,070.12.', ev).replacedSentences).toBe(0);
    expect(guardByteFigures('Money out was $1,070.13.', ev).replacedSentences).toBe(1);
  });

  it('replaces derived figures (sum/difference) — they are not in the evidence', () => {
    const r = guardByteFigures('Your net for the period was $106.08.', { ...none, engineFigures: [1176.2, 1070.12] });
    expect(r.replacedSentences).toBe(1);
  });

  it('"$1,369.58 came in" with only byte_import_status (no money evidence) → replaced', () => {
    const r = guardByteFigures('$1,369.58 came in.', { ...none, recordCounts: [18] });
    expect(r.replacedSentences).toBe(1);
    expect(r.reasons.unsupportedMoney).toBe(1);
  });

  it('statement scope: a statement-record figure must name its statement; "in total" framing is replaced', () => {
    const ev = { ...none, recordFigures: [1369.58] };
    const overall = guardByteFigures('You received $1,369.58 in total.', ev);
    expect(overall.replacedSentences).toBe(1);
    expect(overall.reasons.unscopedStatementFigure).toBe(1);
    const scoped = guardByteFigures('On your March 2026 statement (chequing), deposits were $1,369.58.', ev);
    expect(scoped.replacedSentences).toBe(0);
  });

  it('a year before a singular noun is not a count ("March 2026 statement"); "2026 statements" still is', () => {
    expect(guardByteFigures('Your March 2026 statement is imported.', none).replacedSentences).toBe(0);
    expect(guardByteFigures('You have 2026 statements.', none).replacedSentences).toBe(1);
  });

  it("allows a customer's own figure only when the sentence attributes it to them", () => {
    const um = 'I think I uploaded 3 statements and spent $500?';
    expect(guardByteFigures('You mentioned $500 and 3 statements — let me check.', { ...none, userMessage: um }).replacedSentences).toBe(0);
    expect(guardByteFigures('Let me check the $500 you asked about.', { ...none, userMessage: um }).replacedSentences).toBe(0);
  });

  it('AI Architecture HQ C2: a customer figure echoed AS FACT is not supported and is replaced', () => {
    const money = guardByteFigures('Yes, you spent $500 in March.', { ...none, userMessage: 'Did I spend $500 in March?' });
    expect(money.replacedSentences).toBe(1);
    expect(money.reasons.unsupportedMoney).toBe(1);
    const count = guardByteFigures('You have 3 statements on file.', { ...none, userMessage: 'Do I have 3 statements?' });
    expect(count.replacedSentences).toBe(1);
    expect(count.reasons.unsupportedCount).toBe(1);
  });

  it('leaves names, dates, ids and non-figure text alone; shows the limitation once for several bad sentences', () => {
    const ok = guardByteFigures('Your statement "10_hl-sav-scan (2).pdf" was uploaded Dec 2, 2026 and is imported. importId=a363176f-d2f6-403d-ae54-047c500775ea', none);
    expect(ok.replacedSentences).toBe(0);
    const many = guardByteFigures('You spent $50. You also had 7 payments. Your statement is imported.', none);
    expect(many.replacedSentences).toBe(2);
    expect(many.text.split(BYTE_FIGURE_LIMITATION).length - 1).toBe(1);
    expect(many.text).toContain('Your statement is imported.');
  });

  it('returns the reply unchanged when nothing is replaced', () => {
    const reply = 'Your Harbourline statement was read and is imported.';
    expect(guardByteFigures(reply, none).text).toBe(reply);
  });
});
