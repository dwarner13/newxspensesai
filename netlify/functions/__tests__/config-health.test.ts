/* eslint-disable @typescript-eslint/no-explicit-any -- fake clients */
/** config-health: admin only; never returns a value (owner CONFIGURATION CONSISTENCY, 2026-11-28). */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state: { userId: string | null; isAdmin: boolean } = { userId: null, isAdmin: false };
vi.mock('../_shared/verifyAuth.js', () => ({ verifyAuth: async () => ({ userId: state.userId }) }));
vi.mock('../_shared/supabase.js', () => ({
  serverSupabase: () => ({ from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: { is_admin: state.isAdmin } }) }) }) }) }),
}));
const { handler } = await import('../config-health');
const call = () => handler({ httpMethod: 'GET', headers: {} } as any, {} as any) as Promise<any>;

beforeEach(() => { state.userId = null; state.isAdmin = false; });

describe('config-health', () => {
  it('401 without sign-in; 403 for a signed-in customer who is not an admin', async () => {
    expect((await call()).statusCode).toBe(401);
    state.userId = 'u1';
    expect((await call()).statusCode).toBe(403);
  });
  it('admin: effective states and mismatches, never any value', async () => {
    state.userId = 'admin'; state.isAdmin = true;
    const secret = 'AIzaSyFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00';
    process.env.OCR_ENABLE_DIRECT_PDF_VISION = 'true';
    process.env.GOOGLE_VISION_API_KEY = secret;
    process.env.CHAT_DOCUMENT_MODE_ENABLED = secret;
    try {
      const r = await call();
      expect(r.statusCode).toBe(200);
      expect(r.body).not.toContain(secret);
      expect(r.body).not.toContain('GOOGLE_VISION_API_KEY');
      const body = JSON.parse(r.body);
      const pdf = body.flags.find((f: any) => f.name === 'OCR_ENABLE_DIRECT_PDF_VISION');
      expect(pdf).toMatchObject({ effective: 'off', stored: 'on', mismatch: true });
      const chat = body.flags.find((f: any) => f.name === 'CHAT_DOCUMENT_MODE_ENABLED');
      expect(chat).toMatchObject({ effective: 'off', stored: 'unrecognised' });
      expect(body.summary.mismatches).toContain('OCR_ENABLE_DIRECT_PDF_VISION');
    } finally {
      delete process.env.OCR_ENABLE_DIRECT_PDF_VISION; delete process.env.GOOGLE_VISION_API_KEY; delete process.env.CHAT_DOCUMENT_MODE_ENABLED;
    }
  });
});
