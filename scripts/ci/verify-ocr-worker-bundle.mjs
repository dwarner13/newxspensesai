// BUILD GATE for scanned-statement rendering (B1, 2026-12-02; AI Architecture HQ condition C2a).
// On Linux x64 (the Netlify/Lambda platform), after `pnpm install --frozen-lockfile`:
//   1. bundles netlify/functions/smart-import-ocr-background.ts with Netlify's own bundler
//      (@netlify/zip-it-and-ship-it), using the [functions] settings read from netlify.toml;
//   2. asserts the WORKER archive contains the Linux canvas binding and stays under the size limits;
//   3. unzips it and RENDERS page 1 of the committed synthetic scanned fixture from inside the unzipped archive
//      (canvas + pdfjs resolved from the bundle, exactly as the deployed function resolves them).
// Function loading alone is not enough: it must render. Fails (exit 1) on any miss.
// Needs ZISI_DIR: a folder with @netlify/zip-it-and-ship-it and smol-toml installed (kept out of the lockfile).
// Run: ZISI_DIR=/tmp/zisi node scripts/ci/verify-ocr-worker-bundle.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const ZISI_DIR = process.env.ZISI_DIR;
const BINDING = 'node_modules/@napi-rs/canvas-linux-x64-gnu/skia.linux-x64-gnu.node';
const FIXTURE = path.join(ROOT, 'scripts/ci/fixtures/ocr-selftest-scan.pdf');
const MAX_ZIP_BYTES = 50 * 1024 * 1024; // Netlify/Lambda zipped limit
const fail = (msg) => { console.error(`FAIL: ${msg}`); process.exit(1); };

if (process.platform !== 'linux' || process.arch !== 'x64') fail(`must run on linux-x64 (got ${process.platform}-${process.arch})`);
if (!ZISI_DIR) fail('ZISI_DIR not set');
const toolRequire = createRequire(path.join(path.resolve(ZISI_DIR), 'index.js'));
const { zipFunction } = await import(pathToFileURL(toolRequire.resolve('@netlify/zip-it-and-ship-it')).href);
const { parse } = await import(pathToFileURL(toolRequire.resolve('smol-toml')).href);

const toml = parse(fs.readFileSync(path.join(ROOT, 'netlify.toml'), 'utf8'));
const fn = toml.functions || {};
const config = {
  '*': {
    nodeBundler: fn.node_bundler || 'esbuild',
    includedFiles: fn.included_files || [],
    externalNodeModules: fn.external_node_modules || [],
    nodeVersion: '22.x',
  },
};
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-bundle-'));
const result = await zipFunction(path.join(ROOT, 'netlify/functions/smart-import-ocr-background.ts'), out, {
  archiveFormat: 'zip', basePath: ROOT, repositoryRoot: ROOT, config,
});
if (!result?.path) fail('bundler produced no archive');
const zipBytes = fs.statSync(result.path).size;
console.log(`worker archive: ${(zipBytes / 1048576).toFixed(1)} MB (${result.bundler})`);
if (zipBytes > MAX_ZIP_BYTES) fail(`worker archive ${zipBytes} bytes exceeds ${MAX_ZIP_BYTES}`);

const unz = path.join(out, 'unzipped');
fs.mkdirSync(unz);
execFileSync('python3', ['-m', 'zipfile', '-e', result.path, unz]);
if (!fs.existsSync(path.join(unz, BINDING))) fail(`${BINDING} missing from the worker archive`);
console.log(`binding present: ${BINDING}`);

// Render from INSIDE the unzipped archive (resolution anchored in the bundled function directory).
const req = createRequire(path.join(unz, 'netlify', 'functions', 'anchor.js'));
const canvasMod = await import(pathToFileURL(req.resolve('@napi-rs/canvas')).href);
const createCanvas = canvasMod.createCanvas ?? canvasMod.default?.createCanvas;
for (const k of ['DOMMatrix', 'ImageData', 'Path2D']) {
  const v = canvasMod[k] ?? canvasMod.default?.[k];
  if (!globalThis[k] && v) globalThis[k] = v;
}
const pdfjs = await import(pathToFileURL(req.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(FIXTURE)), isEvalSupported: false, disableFontFace: true }).promise;
const page = await doc.getPage(1);
const viewport = page.getViewport({ scale: 300 / 72 }); // the production SCANNED_PDF_RENDER_DPI default
const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
await page.render({ canvasContext: canvas.getContext('2d'), viewport, canvas }).promise;
const png = canvas.toBuffer('image/png');
if (!(canvas.width > 0 && canvas.height > 0 && png.length > 1000)) fail('render produced no image');
console.log(JSON.stringify({ rendered: true, width: canvas.width, height: canvas.height, pngBytes: png.length, node: process.version }));
console.log('PASS: the OCR worker archive renders a synthetic scanned page on linux-x64');
