/**
 * Owner P0 privacy decision (2026-12-01; Arch C2 / T-B5-P): no chat tool sends a customer's document (file, page
 * image, signed link or stored text) to an undisclosed provider. 'vision_ocr_light' (signed image link → OpenAI) and
 * the legacy 'ocr' are unreachable by every route:
 *   - not registered in the tool registry (no executor can resolve them);
 *   - not in Byte's authorization table;
 *   - stripped in chat.ts for every employee (turn start AND after a handoff), whatever tools_allowed says;
 *   - refused by executeTool even if a module with that id were resolved.
 * Built from the PRODUCTION employee_profiles.tools_allowed export (owner-supplied, 69 assignments, 2026-11-27;
 * configuration names only — xspensesai-security-evidence/EMPLOYEE_TOOL_ASSIGNMENTS_RAW.md).
 */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { DOCUMENT_PROVIDER_RESTRICTED_TOOLS, stripDocumentProviderTools, stripTransactionMutationTools } from '../../../src/shared/ai-action-safety';
import { pickTools, toOpenAIToolDefs, executeTool } from '../../../src/agent/tools/index';
import { effectiveEmployeeTools, EMPLOYEE_TOOLS } from '../../../src/shared/employee-tool-authorization';

const PRODUCTION_TOOLS_ALLOWED: Record<string, string[]> = {
  'prime-boss': ['delegate', 'sheet_export', 'bank_match', 'request_employee_handoff', 'account_balances_query', 'goalie_list_goals'],
  'tag-ai': ['request_employee_handoff', 'sheet_export', 'tag_category_brain', 'tag_explain_category', 'tag_merchant_insights', 'transactions_query', 'tag_update_transaction_category', 'tag_bulk_recategorize'],
  'byte-docs': ['get_document_by_id', 'transaction_category_totals', 'vision_ocr_light', 'sheet_export', 'get_recent_import_summary', 'get_recent_imports', 'transactions_query', 'ocr', 'request_employee_handoff', 'get_recent_documents', 'byte_rename_import'],
  crystal: ['crystal_summarize_income', 'crystal_summarize_expenses'],
  custodian: [],
  'finley-ai': ['transactions_query', 'account_balances_query', 'goals_query', 'forecast_payoff', 'forecast_savings', 'forecast_timeline', 'forecast_growth', 'forecast_cashflow', 'finley_loan_forecast'],
  'goalie-ai': ['goalie_create_goal', 'goalie_list_goals', 'goalie_update_goal_progress', 'goalie_summarize_goals', 'goalie_suggest_actions', 'crystal_summarize_expenses', 'crystal_summarize_income', 'finley_savings_forecast', 'finley_debt_payoff_forecast', 'transactions_query', 'request_employee_handoff'],
  'goalie-coach': ['delegate'],
  'liberty-ai': ['tag_explain_category', 'request_employee_handoff', 'goalie_suggest_actions', 'finley_savings_forecast', 'finley_debt_payoff_forecast', 'crystal_summarize_income', 'finley_loan_forecast', 'tag_merchant_insights', 'goalie_list_goals', 'goalie_summarize_goals', 'crystal_summarize_expenses', 'goalie_create_goal', 'transactions_query'],
  'ledger-tax': ['sheet_export'],
  'blitz-debt': ['sheet_export'],
  'chime-ai': ['chime_list_obligations', 'chime_list_upcoming_notifications', 'chime_draft_notification_copy', 'chime_summarize_upcoming_obligations', 'chime_generate_notification'],
};
const RESTRICTED = ['vision_ocr_light', 'ocr'];

describe('T-B5-P: no document-to-undisclosed-provider tool reaches any employee', () => {
  it('the production export: 12 profiles; byte-docs lists both restricted tools today (the DB is not edited)', () => {
    // The evidence file's header says 69; its per-row counts and lists sum to 68 (copied exactly as listed).
    expect(Object.keys(PRODUCTION_TOOLS_ALLOWED)).toHaveLength(12);
    expect(Object.values(PRODUCTION_TOOLS_ALLOWED).flat()).toHaveLength(68);
    expect(PRODUCTION_TOOLS_ALLOWED['byte-docs']).toEqual(expect.arrayContaining(RESTRICTED));
    expect([...DOCUMENT_PROVIDER_RESTRICTED_TOOLS].sort()).toEqual([...RESTRICTED].sort());
  });

  it.each(Object.entries(PRODUCTION_TOOLS_ALLOWED))('%s: after chat\'s strips, no restricted tool in the list, the picked modules or the OpenAI tool definitions', (slug, allowed) => {
    const afterMutation = stripTransactionMutationTools(slug, allowed).tools;
    const final = stripDocumentProviderTools(slug, afterMutation).tools;
    for (const t of RESTRICTED) expect(final).not.toContain(t);
    expect(Object.keys(pickTools(final)).filter((t) => RESTRICTED.includes(t))).toEqual([]);
    expect(toOpenAIToolDefs(final).map((d) => d.function.name).filter((n) => RESTRICTED.includes(n))).toEqual([]);
  });

  it('even WITHOUT the strip, the registry cannot resolve them (unregistered → no executor can run them)', () => {
    expect(pickTools(RESTRICTED)).toEqual({});
    expect(toOpenAIToolDefs(RESTRICTED)).toEqual([]);
    expect(pickTools(PRODUCTION_TOOLS_ALLOWED['byte-docs'])).not.toHaveProperty('vision_ocr_light');
  });

  it('executeTool refuses a restricted id even if a module were resolved; its run never executes', async () => {
    const run = vi.fn(async () => ({ text: 'must not run' }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a forged module shape for the guard test
    const forged: any = { id: 'vision_ocr_light', run, inputSchema: { parse: (x: unknown) => x }, outputSchema: { parse: (x: unknown) => x }, meta: {} };
    const out = await executeTool(forged, { documentId: '00000000-0000-4000-8000-000000000000' }, { userId: 'u1' } as never);
    expect(out).toMatchObject({ error: 'tool_not_permitted' });
    expect(run).not.toHaveBeenCalled();
  });

  it('code authorization: Byte no longer lists vision_ocr_light; no employee does', () => {
    for (const slug of Object.keys(EMPLOYEE_TOOLS)) {
      for (const t of RESTRICTED) expect(effectiveEmployeeTools(slug, { chatDocuments: true }), slug).not.toContain(t);
    }
    // Byte keeps its legitimate document tools (metadata / status, extracted results).
    expect(effectiveEmployeeTools('byte-docs', { chatDocuments: true })).toEqual(expect.arrayContaining(['get_document_by_id', 'get_recent_documents', 'byte_import_status', 'statement_coverage', 'transactions_query']));
  });

  it('chat.ts applies the document strip at turn start (just before the transaction strip, which then reloads the modules) AND after a handoff (before load)', () => {
    const chat = fs.readFileSync(path.resolve(__dirname, '../chat.ts'), 'utf8');
    const startDoc = chat.indexOf('const docSafe = stripDocumentProviderTools(finalEmployeeSlug, employeeTools);');
    const start = chat.indexOf('const safe = stripTransactionMutationTools(finalEmployeeSlug, employeeTools);');
    expect(startDoc).toBeGreaterThan(0);
    expect(start).toBeGreaterThan(startDoc);
    expect(start - startDoc).toBeLessThan(1200);
    // the transaction strip's block reloads the modules whenever EITHER strip removed something
    expect(chat.slice(start, start + 300)).toMatch(/if \(safe\.removed\.length > 0 \|\| docSafe\.removed\.length > 0\) \{\s*employeeTools = safe\.tools;\s*toolModules = pickTools\(employeeTools\);/);
    const hand = chat.indexOf('stripTransactionMutationTools(targetSlug, newProfile.tools_allowed)');
    const handDoc = chat.indexOf('stripDocumentProviderTools(targetSlug, newEmployeeTools)');
    const handPick = chat.indexOf('newToolModules = pickTools(newEmployeeTools);');
    expect(hand).toBeGreaterThan(0);
    expect(handDoc).toBeGreaterThan(hand);
    expect(handPick).toBeGreaterThan(handDoc);
  });

  it("Byte chat route: every tool Byte keeps works from approved data only (no provider SDK, no provider host, no signed file link, no stored text returned)", () => {
    const byteTools = effectiveEmployeeTools('byte-docs', { chatDocuments: true });
    expect(byteTools.sort()).toEqual(['byte_import_status', 'byte_rename_import', 'get_document_by_id', 'get_recent_documents', 'request_employee_handoff', 'statement_coverage', 'transaction_category_totals', 'transactions_query']);
    for (const t of byteTools) {
      const src = fs.readFileSync(path.resolve(__dirname, `../../../src/agent/tools/impl/${t}.ts`), 'utf8');
      expect(src, t).not.toMatch(/from 'openai'|api\.openai\.com|api\.ocr\.space|createSignedUrl\(|image_url/);
      // every Byte tool is registered and resolvable (legitimate functionality preserved)
      expect(Object.keys(pickTools([t])), t).toEqual([t]);
    }
  });

  it('no server route sends a document to OpenAI: the tool registry no longer imports the vision tool', () => {
    const idx = fs.readFileSync(path.resolve(__dirname, '../../../src/agent/tools/index.ts'), 'utf8');
    expect(idx).not.toMatch(/from '\.\/impl\/vision_ocr_light'/);
    expect(idx).not.toMatch(/\['vision_ocr_light', \{/);
  });
});
