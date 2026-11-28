/**
 * Owner decision 2026-11-27 (direct): the OCR and chat test pages are no longer routed in the
 * production app. Their OCR endpoints are retired (410), so the pages would only show errors.
 * /smart-import (used by notification links) now redirects to the Upload page.
 * The page files are kept for a later retirement.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const app = fs.readFileSync(path.resolve(__dirname, '../App.tsx'), 'utf8');

describe('test pages are not routed', () => {
  it.each(['/ocr-tester', '/ocr-test', '/test/ocr', '/local-ocr-test', '/byte-test', '/chat-test'])(
    'no route for %s',
    (p) => {
      expect(app).not.toContain(`path="${p}"`);
    },
  );
  it('does not import the test pages', () => {
    expect(app).not.toMatch(/OCRTesterPage|LocalOCRTester|ByteChatTest|pages\/ChatTest/);
  });
  it('/smart-import redirects to the Upload page', () => {
    expect(app).toContain('<Route path="/smart-import" element={<Navigate to="/dashboard/upload" replace />} />');
  });
});
