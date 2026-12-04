/**
 * B4.8 (owner GO BATCH 1): while Byte is replying, the empty assistant placeholder the chat hook adds
 * shows Prime's shared ThinkingIndicator ("Byte is thinking…"), never a blank bubble; the first
 * token replaces the indicator with the reply. Renders the REAL ByteChatPanel and the real
 * ThinkingIndicator; the chat hook is a controllable stub, heavy neighbours are simple stubs.
 * Layouts: the panel (desktop 1280 px, iPhone 390 px) and the full-screen workspace (the installed
 * PWA uses the same iPhone layout).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

await vi.hoisted(async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of Object.entries({
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Element: dom.window.Element,
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0),
  })) Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
});

type Msg = { id: string; role: 'user' | 'assistant'; content: string; meta?: Record<string, unknown> };
const chat = vi.hoisted(() => ({ messages: [] as Msg[], isStreaming: false }));

vi.mock('@/hooks/useEmployeeChat', () => ({
  useEmployeeChat: () => ({
    messages: chat.messages, isStreaming: chat.isStreaming, sendMessage: async () => {},
    sessionId: 's1', history: { items: [], loading: false, load: () => {} },
    openConversation: () => {}, startNewConversation: () => {},
  }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ userId: 'u1', session: { access_token: 't' } }) }));
vi.mock('@/components/chat/ConversationControls', () => ({ ConversationControls: () => null, UnsavedReplyNotice: () => null }));
vi.mock('@/components/chat/ChatHeader', () => ({ ChatIdentity: () => null }));
vi.mock('@/lib/employeeChat', () => ({ isUnsavedReply: () => false }));
vi.mock('../../PrimeChatV2/PrimeChatInput', () => ({ PrimeChatInput: () => null }));
vi.mock('@/lib/smartImport/runSmartImportPipeline', () => ({ runSmartImportPipeline: async () => ({}) }));
vi.mock('@/components/upload/StatementApprovalCard', () => ({ ImportApprovalCard: () => null }));

import { createElement as h, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { ByteChatPanel } from '../ByteChatPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

async function render(width: number, mode: 'panel' | 'workspace' = 'panel') {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(h(MemoryRouter, null, h(ByteChatPanel, { mode }))); });
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}
async function rerender(mode: 'panel' | 'workspace' = 'panel') {
  await act(async () => { root!.render(h(MemoryRouter, null, h(ByteChatPanel, { mode }))); });
}
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  host?.remove();
  root = null; host = null;
});

/** Message bubbles: the only elements styled with pre-wrap text. */
const bubbles = () => [...host!.querySelectorAll<HTMLElement>('div')].filter(d => d.style.whiteSpace === 'pre-wrap');
const indicators = () => [...host!.querySelectorAll('[role="status"]')].filter(e => /Byte is thinking…/.test(e.textContent || ''));

const LAYOUTS: Array<[string, number, 'panel' | 'workspace']> = [
  ['desktop panel (1280 px)', 1280, 'panel'],
  ['iPhone panel (390 px)', 390, 'panel'],
  ['desktop workspace', 1280, 'workspace'],
  ['iPhone / installed PWA workspace (390 px)', 390, 'workspace'],
];

describe('Byte is thinking… replaces the empty reply while streaming', () => {
  for (const [name, width, mode] of LAYOUTS) {
    it(`${name}: empty streaming reply shows the indicator, no empty bubble; the first token replaces it`, async () => {
      chat.isStreaming = true;
      chat.messages = [
        { id: 'u-1', role: 'user', content: 'Which statements are waiting?' },
        { id: 'a-1', role: 'assistant', content: '', meta: { is_streaming: true } },
      ];
      await render(width, mode);
      expect(indicators()).toHaveLength(1);
      expect(bubbles().map(b => b.textContent)).toEqual(['Which statements are waiting?']); // no blank bubble

      chat.messages = [chat.messages[0], { ...chat.messages[1], content: 'Two' }];
      await rerender(mode);
      expect(indicators()).toHaveLength(0);
      expect(bubbles().map(b => b.textContent)).toEqual(['Which statements are waiting?', 'Two']);
    });
  }

  it('before the placeholder exists (last message is the customer\'s), the indicator shows once', async () => {
    chat.isStreaming = true;
    chat.messages = [{ id: 'u-1', role: 'user', content: 'Hi' }];
    await render(1280);
    expect(indicators()).toHaveLength(1);
  });

  it('never shows the indicator when nothing is in flight, and only for the LAST reply', async () => {
    chat.isStreaming = false;
    chat.messages = [
      { id: 'u-1', role: 'user', content: 'Hi' },
      { id: 'a-1', role: 'assistant', content: '' },
    ];
    await render(1280);
    expect(indicators()).toHaveLength(0);
    await act(async () => { root?.unmount(); });
    host?.remove();

    chat.isStreaming = true;
    chat.messages = [
      { id: 'u-1', role: 'user', content: 'Hi' },
      { id: 'a-1', role: 'assistant', content: '' }, // an older empty reply
      { id: 'u-2', role: 'user', content: 'And now?' },
      { id: 'a-2', role: 'assistant', content: '' },
    ];
    await render(390);
    expect(indicators()).toHaveLength(1);
  });

  it('the indicator is the shared one: teal, labelled, announced to screen readers', async () => {
    chat.isStreaming = true;
    chat.messages = [{ id: 'u-1', role: 'user', content: 'Hi' }, { id: 'a-1', role: 'assistant', content: '' }];
    await render(390);
    const status = indicators()[0] as HTMLElement;
    expect(status.getAttribute('role')).toBe('status');
    const dot = status.querySelector<HTMLElement>('.xai-think-dot')!;
    expect(dot.style.background).toMatch(/45, 212, 191|#2dd4bf/i); // BYTE_TEAL
  });
});
