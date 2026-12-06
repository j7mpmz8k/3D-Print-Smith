import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type ConsoleMessage, type Locator, type Page, type Response } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { createTestApp, resetDatabase, setupTestDatabase } from '../tests/testDatabase';

// Full-workflow browser E2E suite: real Express + Vite + headless Chromium
// (software WebGL) against TEST_DATABASE_URL, plus an in-process mock
// OpenAI-compatible server so AI Settings and AI generation run offline.

const RENDER_TIMEOUT_MS = 90000;
const STEP_TIMEOUT_MS = 15000;
const PNG_MAGIC_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const DESKTOP_VIEWPORT = { width: 1280, height: 800 };
const NARROW_VIEWPORT = { width: 390, height: 844 };

const PASSWORD = 'password123';
const PROJECT_TITLE = 'E2E Demo Bracket';
const PROJECT_DESCRIPTION = 'Parametric desk bracket with 10mm base.';
const STARTER_DIMENSIONS = '10.0 × 10.0 × 10.0 mm';
const MANUAL_CODE = 'cube([20, 15, 10]);';
const MANUAL_DIMENSIONS = '20.0 × 15.0 × 10.0 mm';
const BROKEN_SCAD = 'cube(10';
const FIXED_SCAD = 'cube([18, 18, 18]);';
const FIXED_DIMENSIONS = '18.0 × 18.0 × 18.0 mm';

const UPLOAD_FILENAME = 'e2e-contrast.png';
const EDITED_FILENAME = 'e2e-contrast-edited.png';
const LITHOPHANE_FILENAME = 'e2e-contrast-edited-lithophane.png';
const UPLOAD_WIDTH_PX = 160;
const UPLOAD_HEIGHT_PX = 100;
const LITHOPHANE_WIDTH_MM = 40;
const LITHOPHANE_MAX_THICKNESS_MM = 3;

const MOCK_MODEL = 'printsmith-e2e-mock';
const MOCK_API_KEY = 'sk-e2e-test-key-9876';
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
const AI_PROMPT = 'Make a 25mm tall cylinder';
const AI_DIMENSIONS = '20.0 × 20.0 × 25.0 mm';
const MOCK_CYLINDER_SCAD = [
  '// Mock AI output: a 25 mm tall cylinder with a 20 mm diameter',
  'height = 25; // mm',
  'radius = 10; // mm',
  'cylinder(h = height, r = radius, $fn = 64);',
].join('\n');

const SCREENSHOT_DIR =
  '/home/admin/.gemini/antigravity-cli/brain/d6ff670b-f206-4e81-9d2f-8169a7cb3438/scratch/screenshots';
const OBJ_FILENAME = 'box-20x15x10.obj';
const OBJ_BOX_20X15X10 = [
  '# 20x15x10 mm watertight box',
  'v 0 0 0',
  'v 20 0 0',
  'v 20 15 0',
  'v 0 15 0',
  'v 0 0 10',
  'v 20 0 10',
  'v 20 15 10',
  'v 0 15 10',
  'f 1 4 3',
  'f 1 3 2',
  'f 5 6 7',
  'f 5 7 8',
  'f 1 2 6',
  'f 1 6 5',
  'f 4 8 7',
  'f 4 7 3',
  'f 1 5 8',
  'f 1 8 4',
  'f 2 3 7',
  'f 2 7 6',
  '',
].join('\n');
const CAD_OBJ_DIMENSIONS = '20.0 × 15.0 × 10.0 mm';
const STEP_FILENAME = 'cube-10x10.step';
const STEP_FIXTURE_RELATIVE_PATH =
  'node_modules/occt-import-js/test/testfiles/cube-10x10mm/Cube 10x10.stp';
const SVG_FILENAME = 'square-20mm.svg';
const SVG_SQUARE_20MM = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="20mm" height="20mm" viewBox="0 0 20 20">',
  '  <rect x="0" y="0" width="20" height="20" fill="#000000" />',
  '</svg>',
].join('\n');
const CAD_SVG_DIMENSIONS = '20.0 × 20.0 × 5.0 mm';
const CAD_AI_PROMPT = 'Drill a 6mm through-hole in the center of the imported box';
const LATEST_ALICE_VERSION_NUMBER = 10;

interface MockContentPart {
  type: string;
  text: string | undefined;
  image_url: { url: string } | undefined;
}

interface MockChatMessage {
  role: string;
  content: string | MockContentPart[];
}

interface MockChatRequestBody {
  model: string;
  max_tokens: number | undefined;
  messages: MockChatMessage[];
}

interface RecordedLlmRequest {
  authorization: string | null;
  body: MockChatRequestBody;
}

interface AuditTarget {
  label: string;
  page: Page;
  path: string;
  waitUntilReady: () => Promise<void>;
}

class FailureTracker {
  private failures: string[] = [];
  private waiters: Array<(err: Error) => void> = [];

  record(message: string): void {
    this.failures.push(message);
    const error = new Error(message);
    for (const reject of this.waiters) {
      reject(error);
    }
    this.waiters = [];
  }

  throwIfFailed(): void {
    if (this.failures.length > 0) {
      throw new Error(this.failures.join('; '));
    }
  }

  async run<T>(stepName: string, action: () => Promise<T>): Promise<T> {
    this.throwIfFailed();
    const startedAt = Date.now();
    let activeReject: ((err: Error) => void) | null = null;
    const failurePromise = new Promise<never>((_resolve, reject) => {
      activeReject = reject;
      this.waiters.push(reject);
    });
    try {
      const result = await Promise.race([action(), failurePromise]);
      this.throwIfFailed();
      console.log(`  ✓ ${stepName} (${Date.now() - startedAt} ms)`);
      return result;
    } catch (caught) {
      console.error(`  ✗ ${stepName}`);
      if (this.failures.length > 0) {
        throw new Error(`${stepName}: ${this.failures.join('; ')}`);
      }
      throw caught;
    } finally {
      if (activeReject !== null) {
        const nextWaiters: Array<(err: Error) => void> = [];
        for (const waiter of this.waiters) {
          if (waiter !== activeReject) {
            nextWaiters.push(waiter);
          }
        }
        this.waiters = nextWaiters;
      }
    }
  }
}

function sendJson(res: http.ServerResponse, status: number, payload: object): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

async function closeHttpServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err !== undefined) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

async function listenOnEphemeralPort(server: http.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Failed to obtain an ephemeral server port');
  }
  return address.port;
}

function extractUserMessageText(messages: MockChatMessage[]): string {
  for (const message of messages) {
    if (message.role !== 'user') {
      continue;
    }
    if (typeof message.content === 'string') {
      return message.content;
    }
    const textParts: string[] = [];
    for (const part of message.content) {
      if (part.type === 'text' && part.text !== undefined) {
        textParts.push(part.text);
      }
    }
    return textParts.join('\n');
  }
  return '';
}

// Minimal OpenAI-compatible /chat/completions endpoint. Test Connection
// requests (max_tokens === 16) get "OK"; compile-error fix prompts get a
// repaired 18 mm cube; CAD CSG prompts get a Manifold difference() drilling a
// hole through the attached cad_<id>.stl; other generation requests get a
// fenced OpenSCAD cylinder. Every request is recorded for assertions.
class MockLlmServer {
  private server: http.Server;
  private port = 0;
  private requests: RecordedLlmRequest[] = [];

  constructor() {
    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res);
    });
  }

  async start(): Promise<void> {
    this.port = await listenOnEphemeralPort(this.server);
  }

  baseUrl(): string {
    return `http://127.0.0.1:${this.port}/v1`;
  }

  takeRequests(): RecordedLlmRequest[] {
    const taken = this.requests;
    this.requests = [];
    return taken;
  }

  async stop(): Promise<void> {
    await closeHttpServer(this.server);
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        sendJson(res, 404, { error: { message: `Unexpected mock route ${String(req.method)} ${String(req.url)}` } });
        return;
      }
      const body: MockChatRequestBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const authorization = req.headers.authorization === undefined ? null : req.headers.authorization;
      this.requests.push({ authorization, body });
      let content = 'OK';
      if (body.max_tokens !== 16) {
        const userText = extractUserMessageText(body.messages);
        if (userText.includes('OpenSCAD compile error')) {
          content = 'Fixed the syntax error:\n```openscad\n' + FIXED_SCAD + '\n```';
        } else if (userText.includes(CAD_AI_PROMPT)) {
          const cadMatch = /\b(cad_[1-9]\d*\.stl)\b/.exec(userText);
          if (cadMatch === null) {
            throw new Error(`CAD CSG prompt missing cad_<id>.stl in user text: ${userText}`);
          }
          const csgScad = [
            '// Mock AI CSG edit: 6 mm through-hole drilled in imported CAD box',
            'hole_diameter = 6; // mm',
            '',
            'difference() {',
            `  import("${cadMatch[1]}");`,
            '  translate([0, 0, -1])',
            '    cylinder(h = 12, d = hole_diameter, $fn = 32);',
            '}',
          ].join('\n');
          content = 'Drilled a 6 mm center hole:\n```openscad\n' + csgScad + '\n```';
        } else {
          content = 'Here is your part:\n```openscad\n' + MOCK_CYLINDER_SCAD + '\n```';
        }
      }
      sendJson(res, 200, {
        id: 'chatcmpl-e2e',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      });
    });
  }
}

function attachPageMonitors(page: Page, tracker: FailureTracker, label: string): void {
  page.on('pageerror', (error: Error) => {
    tracker.record(`[${label}] Uncaught pageerror: ${error.message}`);
  });
  page.on('console', (message: ConsoleMessage) => {
    // 4xx resource logs are expected (e.g. 401 from /api/auth/me while logged
    // out, a deliberate wrong-password login); every other error is a bug.
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) {
      tracker.record(`[${label}] Console error: ${message.text()}`);
    }
  });
  page.on('response', (response: Response) => {
    const url = response.url();
    const status = response.status();
    if (url.includes('/api/') && status >= 500) {
      tracker.record(`[${label}] Unexpected ${status} API response from ${url}`);
    }
  });
}

function extractProjectIdFromUrl(urlString: string): number {
  const parsed = new URL(urlString);
  const match = /^\/projects\/(\d+)$/.exec(parsed.pathname);
  if (match === null) {
    throw new Error(`Expected /projects/:projectId URL, got ${urlString}`);
  }
  return Number(match[1]);
}

function verifyPngBytes(bytes: Buffer, label: string): void {
  assert.ok(bytes.length > PNG_MAGIC_BYTES.length, `${label} PNG body must not be empty`);
  for (const [index, expectedByte] of PNG_MAGIC_BYTES.entries()) {
    assert.equal(bytes[index], expectedByte, `${label} PNG header mismatch at byte ${index}`);
  }
}

function formatMm(value: number): string {
  return value.toFixed(1);
}

function expectedLithophaneDimensions(): string {
  const depthMm = (LITHOPHANE_WIDTH_MM * (UPLOAD_HEIGHT_PX - 1)) / (UPLOAD_WIDTH_PX - 1);
  return `${formatMm(LITHOPHANE_WIDTH_MM)} × ${formatMm(depthMm)} × ${formatMm(LITHOPHANE_MAX_THICKNESS_MM)} mm`;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForVisibleText(locator: Locator, expectedText: string, timeoutMs: number): Promise<void> {
  await locator.waitFor({ state: 'visible', timeout: timeoutMs });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await locator.textContent();
    if (text !== null && text.includes(expectedText)) {
      return;
    }
    await sleep(100);
  }
  const finalText = await locator.textContent();
  throw new Error(`Timed out waiting for "${expectedText}" in element text "${String(finalText)}"`);
}

async function waitForTextMatch(locator: Locator, pattern: RegExp, timeoutMs: number): Promise<string> {
  await locator.waitFor({ state: 'visible', timeout: timeoutMs });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await locator.textContent();
    if (text !== null && pattern.test(text.trim())) {
      return text.trim();
    }
    await sleep(100);
  }
  const finalText = await locator.textContent();
  throw new Error(`Timed out waiting for ${String(pattern)} in element text "${String(finalText)}"`);
}

async function waitForEnabledState(locator: Locator, enabled: boolean, timeoutMs: number): Promise<void> {
  await locator.waitFor({ state: 'visible', timeout: timeoutMs });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await locator.isEnabled()) === enabled) {
      return;
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for control to become ${enabled ? 'enabled' : 'disabled'}`);
}

async function assertAbsent(locator: Locator, message: string): Promise<void> {
  assert.equal(await locator.count(), 0, message);
}

async function pressRepeatedly(locator: Locator, key: string, count: number): Promise<void> {
  let remaining = count;
  while (remaining > 0) {
    await locator.press(key);
    remaining -= 1;
  }
}

// Waits for the preview to show exactly `expected` for the active version (no
// "(previous version)" suffix) and fails fast on an OpenSCAD compile error.
async function waitForDimensions(page: Page, expected: string): Promise<void> {
  const dimensions = page.locator('.model-preview-dimensions');
  const compileError = page.locator('.model-preview-error');
  await dimensions.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  const deadline = Date.now() + RENDER_TIMEOUT_MS;
  let lastText = '';
  while (Date.now() < deadline) {
    if ((await compileError.count()) > 0) {
      throw new Error(`3D preview error while waiting for ${expected}: ${String(await compileError.first().textContent())}`);
    }
    const text = await dimensions.textContent();
    lastText = text === null ? '' : text.replace(/\s+/g, ' ').trim();
    if (lastText === expected) {
      return;
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for 3D dimensions "${expected}", last saw "${lastText}"`);
}

async function waitForImageLoaded(image: Locator, label: string): Promise<void> {
  await image.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  const naturalWidth = await image.evaluate(async (element: HTMLImageElement) => {
    if (!element.complete) {
      await new Promise((resolve) => {
        element.addEventListener('load', resolve, { once: true });
        element.addEventListener('error', resolve, { once: true });
        setTimeout(resolve, 10000);
      });
    }
    return element.naturalWidth;
  });
  assert.ok(naturalWidth > 0, `${label} image failed to load`);
}

async function fetchAndVerifyPng(page: Page, baseUrl: string, src: string, label: string): Promise<void> {
  const response = await page.request.get(`${baseUrl}${src}`);
  assert.equal(response.status(), 200, `Expected 200 from GET ${src}`);
  const contentType = response.headers()['content-type'];
  assert.ok(
    contentType !== undefined && contentType.includes('image/png'),
    `Expected image/png content-type for ${label}, got ${String(contentType)}`,
  );
  verifyPngBytes(await response.body(), label);
}

function versionItem(page: Page, versionNumber: number): Locator {
  return page.locator('li.version-item').filter({
    has: page.locator('.version-number', { hasText: new RegExp(`^v${versionNumber}$`) }),
  });
}

async function verifyVersionEntry(page: Page, versionNumber: number, sourceLabel: string, isLatest: boolean): Promise<void> {
  const item = versionItem(page, versionNumber);
  await item.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  assert.equal(await item.locator('.version-source').textContent(), sourceLabel, `v${versionNumber} source label`);
  assert.equal(await item.locator('.version-latest-badge').count(), isLatest ? 1 : 0, `v${versionNumber} Latest badge`);
}

async function verifyVersionThumbnail(page: Page, baseUrl: string, versionNumber: number): Promise<void> {
  const thumb = page.locator(`img.timeline-thumb-img[alt="Version ${versionNumber} preview"]`);
  await thumb.waitFor({ state: 'visible', timeout: RENDER_TIMEOUT_MS });
  const src = await thumb.getAttribute('src');
  assert.ok(src !== null && /^\/api\/versions\/\d+\/thumbnail$/.test(src), `Unexpected thumbnail src: ${String(src)}`);
  await waitForImageLoaded(thumb, `Version ${versionNumber} thumbnail`);
  await fetchAndVerifyPng(page, baseUrl, src, `Version ${versionNumber} thumbnail`);
}

function verifyBinaryStlBytes(
  bytes: Buffer,
  label: string,
): { byteLength: number; triangleCount: number } {
  assert.ok(bytes.length >= 84, `${label}: binary STL must contain an 80-byte header and triangle count`);
  const triangleCount = bytes.readUInt32LE(80);
  assert.ok(triangleCount > 0, `${label}: binary STL must contain triangles`);
  assert.equal(bytes.length, 84 + triangleCount * 50, `${label}: binary STL size must match its triangle count`);
  return { byteLength: bytes.length, triangleCount };
}

async function downloadAndVerifyStl(page: Page): Promise<{ byteLength: number; triangleCount: number }> {
  const downloadButton = page.locator('.model-preview').getByRole('button', { name: 'Download STL' });
  await waitForEnabledState(downloadButton, true, STEP_TIMEOUT_MS);
  const downloadPromise = page.waitForEvent('download', { timeout: STEP_TIMEOUT_MS });
  await downloadButton.click();
  const download = await downloadPromise;
  assert.ok(download.suggestedFilename().endsWith('.stl'), `Unexpected STL filename ${download.suggestedFilename()}`);
  const bytes = await readFile(await download.path());
  return verifyBinaryStlBytes(bytes, 'Downloaded STL');
}

async function fetchAndVerifyBinaryStl(
  page: Page,
  baseUrl: string,
  href: string,
  label: string,
): Promise<{ byteLength: number; triangleCount: number }> {
  const response = await page.request.get(`${baseUrl}${href}`);
  assert.equal(response.status(), 200, `Expected 200 from GET ${href}`);
  const contentType = response.headers()['content-type'];
  assert.ok(
    contentType !== undefined && contentType.includes('application/octet-stream'),
    `Expected application/octet-stream content-type for ${label}, got ${String(contentType)}`,
  );
  return verifyBinaryStlBytes(await response.body(), label);
}

async function saveScreenshot(page: Page, filename: string): Promise<void> {
  await mkdir(SCREENSHOT_DIR, { recursive: true });
  await page.evaluate(() => {
    window.scrollTo(0, 0);
  });
  await page.screenshot({
    path: path.join(SCREENSHOT_DIR, filename),
    fullPage: true,
  });
}

function cadItem(page: Page, filename: string): Locator {
  return page.locator('li.cad-item').filter({
    has: page.locator('.cad-filename', { hasText: new RegExp(`^${filename.replace(/\./g, '\\.')}$`) }),
  });
}

function extractImportedStlId(scadCode: string): number {
  const match = /import\("cad_([1-9]\d*)\.stl"\)/.exec(scadCode);
  if (match === null) {
    throw new Error(`Expected import("cad_<id>.stl") in OpenSCAD code, got:\n${scadCode}`);
  }
  return Number(match[1]);
}

async function createContrastPng(page: Page): Promise<Buffer> {
  const dataUrl = await page.evaluate((size: { width: number; height: number }) => {
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext('2d');
    if (context === null) {
      throw new Error('2D canvas is unavailable');
    }
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, size.width, size.height);
    context.fillStyle = '#000000';
    context.fillRect(10, 10, 60, size.height - 20);
    context.beginPath();
    context.arc(size.width - 45, size.height / 2, 30, 0, Math.PI * 2);
    context.fill();
    return canvas.toDataURL('image/png');
  }, { width: UPLOAD_WIDTH_PX, height: UPLOAD_HEIGHT_PX });
  const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
  verifyPngBytes(bytes, 'Generated upload');
  return bytes;
}

async function signUpUser(page: Page, baseUrl: string, username: string): Promise<void> {
  await page.goto(`${baseUrl}/signup`, { waitUntil: 'domcontentloaded' });
  await page.locator('#signup-username').fill(username);
  await page.locator('#signup-password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign Up' }).click();
  await page.waitForURL(`${baseUrl}/`, { timeout: STEP_TIMEOUT_MS });
  await page.getByRole('heading', { name: 'My Projects' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  await waitForVisibleText(page.locator('.navbar-username'), username, STEP_TIMEOUT_MS);
}

async function openOwnProjectFromDashboard(page: Page, baseUrl: string, projectId: number): Promise<void> {
  await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
  await page.waitForURL(`${baseUrl}/`, { timeout: STEP_TIMEOUT_MS });
  await page.locator('a.project-card-link', { hasText: PROJECT_TITLE }).click();
  await page.waitForURL(`${baseUrl}/projects/${projectId}`, { timeout: STEP_TIMEOUT_MS });
  await page.getByRole('heading', { name: PROJECT_TITLE }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
}

function imageItem(page: Page, filename: string): Locator {
  return page.locator('li.image-item').filter({
    has: page.locator('.image-filename', { hasText: new RegExp(`^${filename.replace(/\./g, '\\.')}$`) }),
  });
}

async function startExpressServer(app: ReturnType<typeof createTestApp>): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(app);
  const port = await listenOnEphemeralPort(server);
  return { server, port };
}

async function startViteServer(apiPort: number): Promise<{ viteServer: ViteDevServer; baseUrl: string }> {
  const viteServer = await createServer({
    configFile: path.resolve(process.cwd(), 'vite.config.ts'),
    logLevel: 'warn',
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: false,
      proxy: {
        '/api': `http://127.0.0.1:${apiPort}`,
      },
    },
  });
  await viteServer.listen();
  const httpServer = viteServer.httpServer;
  if (httpServer === null) {
    throw new Error('Vite dev server did not expose an HTTP server');
  }
  const address = httpServer.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Failed to obtain ephemeral Vite server port');
  }
  return { viteServer, baseUrl: `http://127.0.0.1:${address.port}` };
}

// Journey 1: sign up, dashboard, log out (redirect to /login), log back in.
async function runAuthJourney(tracker: FailureTracker, page: Page, baseUrl: string): Promise<void> {
  await tracker.run('Auth: sign up alice_e2e & see empty dashboard', async () => {
    await signUpUser(page, baseUrl, 'alice_e2e');
    await page.getByRole('heading', { name: 'No projects yet' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  });

  await tracker.run('Auth: log out redirects to /login and guards /', async () => {
    await page.getByRole('button', { name: 'Log Out' }).click();
    await page.waitForURL(`${baseUrl}/login`, { timeout: STEP_TIMEOUT_MS });
    await page.getByRole('heading', { name: 'Welcome back' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await assertAbsent(page.locator('.navbar-username'), 'Logged-out navbar must not show a username');
    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForURL(`${baseUrl}/login`, { timeout: STEP_TIMEOUT_MS });
  });

  await tracker.run('Auth: wrong password rejected, correct password logs in', async () => {
    await page.locator('#login-username').fill('alice_e2e');
    await page.locator('#login-password').fill('wrong-password');
    await page.getByRole('button', { name: 'Log In' }).click();
    await page.locator('.error-banner').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    assert.equal(new URL(page.url()).pathname, '/login', 'Failed login must stay on /login');

    await page.locator('#login-password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Log In' }).click();
    await page.waitForURL(`${baseUrl}/`, { timeout: STEP_TIMEOUT_MS });
    await page.getByRole('heading', { name: 'My Projects' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(page.locator('.navbar-username'), 'alice_e2e', STEP_TIMEOUT_MS);
  });
}

// Journey 2: create project, starter render + thumbnail, manual CodeMirror
// edit saved as v2, restore v1 as v3 (thumbnail carried over).
async function runVersionJourney(tracker: FailureTracker, page: Page, baseUrl: string): Promise<number> {
  const projectId = await tracker.run('Project: create "E2E Demo Bracket"', async () => {
    await page.getByLabel('New project title').fill(PROJECT_TITLE);
    await page.getByRole('button', { name: 'New Project' }).click();
    await page.waitForURL(/\/projects\/\d+$/, { timeout: STEP_TIMEOUT_MS });
    await page.getByRole('heading', { name: PROJECT_TITLE }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(page.locator('.project-header-sub'), 'Your project', STEP_TIMEOUT_MS);
    return extractProjectIdFromUrl(page.url());
  });

  await tracker.run('Project: starter 10mm cube renders & auto-thumbnail uploads', async () => {
    await waitForDimensions(page, STARTER_DIMENSIONS);
    await waitForEnabledState(page.getByRole('button', { name: 'Download STL' }), true, STEP_TIMEOUT_MS);
    await verifyVersionEntry(page, 1, 'Blank', true);
    await verifyVersionThumbnail(page, baseUrl, 1);
  });

  await tracker.run('Project: add description & verify viewer controls + Copy Code', async () => {
    await page.getByRole('button', { name: 'Add description' }).click();
    const descInput = page.getByLabel('Project description', { exact: true });
    await descInput.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await descInput.fill(PROJECT_DESCRIPTION);
    await page.locator('.project-header-desc-form').getByRole('button', { name: 'Save' }).click();
    await waitForVisibleText(page.locator('.project-header-desc'), PROJECT_DESCRIPTION, STEP_TIMEOUT_MS);
    await page.getByRole('button', { name: 'Edit description' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    const wireframeButton = page.getByRole('button', { name: 'Wireframe' });
    await waitForEnabledState(wireframeButton, true, STEP_TIMEOUT_MS);
    assert.equal(await wireframeButton.getAttribute('aria-pressed'), 'false', 'Wireframe must start inactive');
    await wireframeButton.click();
    assert.equal(await wireframeButton.getAttribute('aria-pressed'), 'true', 'Wireframe must toggle active');
    await wireframeButton.click();
    assert.equal(await wireframeButton.getAttribute('aria-pressed'), 'false', 'Wireframe must toggle back off');

    const resetViewButton = page.getByRole('button', { name: 'Reset View' });
    await waitForEnabledState(resetViewButton, true, STEP_TIMEOUT_MS);
    await resetViewButton.click();

    const copyButton = page.locator('button.code-panel-copy');
    await waitForVisibleText(copyButton, 'Copy Code', STEP_TIMEOUT_MS);
    await copyButton.click();
    await waitForVisibleText(copyButton, 'Copied!', STEP_TIMEOUT_MS);
    await assertAbsent(page.locator('.code-panel-copy-error'), 'Copy Code must succeed without clipboard error');
  });

  await tracker.run('Project: edit code in CodeMirror & save as v2', async () => {
    const saveButton = page.getByRole('button', { name: 'Save as version' });
    await waitForEnabledState(saveButton, false, STEP_TIMEOUT_MS);
    await page.locator('.cm-content').click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.insertText(MANUAL_CODE);
    await waitForVisibleText(page.locator('.cm-content'), MANUAL_CODE, STEP_TIMEOUT_MS);
    await waitForEnabledState(saveButton, true, STEP_TIMEOUT_MS);
    await saveButton.click();

    await verifyVersionEntry(page, 2, 'Manual', true);
    await verifyVersionEntry(page, 1, 'Blank', false);
    await waitForDimensions(page, MANUAL_DIMENSIONS);
    await waitForEnabledState(saveButton, false, STEP_TIMEOUT_MS);
    assert.equal(await page.locator('.cm-content').textContent(), MANUAL_CODE, 'Saved code must stay in the editor');
    await downloadAndVerifyStl(page);
    await verifyVersionThumbnail(page, baseUrl, 2);
  });

  await tracker.run('Project: select v1 shows a read-only historical preview', async () => {
    await versionItem(page, 1).locator('.version-item-main').click();
    await waitForDimensions(page, STARTER_DIMENSIONS);
    await page.locator('.code-panel-readonly').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await assertAbsent(page.getByRole('button', { name: 'Save as version' }), 'Historical versions must not offer Save as version');
    await waitForEnabledState(page.getByRole('button', { name: 'Generate with AI' }), false, STEP_TIMEOUT_MS);
  });

  await tracker.run('Project: restore v1 creates v3 with starter geometry & thumbnail', async () => {
    await versionItem(page, 1).getByRole('button', { name: 'Restore' }).click();
    await verifyVersionEntry(page, 3, 'Restore', true);
    await verifyVersionEntry(page, 2, 'Manual', false);
    await waitForDimensions(page, STARTER_DIMENSIONS);
    await page.getByRole('button', { name: 'Save as version' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(page.locator('.cm-content'), 'cube(', STEP_TIMEOUT_MS);
    await waitForEnabledState(page.getByRole('button', { name: 'Download STL' }), true, STEP_TIMEOUT_MS);
    await verifyVersionThumbnail(page, baseUrl, 3);
  });

  return projectId;
}

// Journey 3: upload a generated PNG, edit it non-destructively in the canvas
// editor, then turn the derived PNG into a WASM-rendered lithophane.
async function runImageJourney(tracker: FailureTracker, page: Page, baseUrl: string): Promise<void> {
  await tracker.run('Images: upload high-contrast PNG', async () => {
    const pngBytes = await createContrastPng(page);
    await page.locator('input.image-panel-file-input').setInputFiles({
      name: UPLOAD_FILENAME,
      mimeType: 'image/png',
      buffer: pngBytes,
    });
    const uploaded = imageItem(page, UPLOAD_FILENAME);
    await uploaded.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(uploaded.locator('.image-dimensions'), `${UPLOAD_WIDTH_PX} × ${UPLOAD_HEIGHT_PX}`, STEP_TIMEOUT_MS);
    await waitForImageLoaded(uploaded.locator('img.image-thumb'), 'Uploaded image');
    const src = await uploaded.locator('img.image-thumb').getAttribute('src');
    assert.ok(src !== null, 'Uploaded image must have a src');
    await fetchAndVerifyPng(page, baseUrl, src, 'Uploaded image');
  });

  await tracker.run('Images: brightness, grayscale & eraser stroke saved as derived PNG', async () => {
    await imageItem(page, UPLOAD_FILENAME).getByRole('button', { name: 'Edit' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit Image' });
    await dialog.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    const canvas = dialog.locator('canvas.image-editor-canvas');
    await canvas.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    const brightness = dialog.getByRole('slider', { name: /Brightness/ });
    await brightness.focus();
    await pressRepeatedly(brightness, 'ArrowRight', 20);
    await waitForVisibleText(dialog.locator('label.field', { hasText: 'Brightness' }).locator('.image-editor-readout'), '20', STEP_TIMEOUT_MS);
    await dialog.getByLabel('Grayscale').check();

    const undoButton = dialog.getByRole('button', { name: 'Undo' });
    await waitForEnabledState(undoButton, false, STEP_TIMEOUT_MS);
    const box = await canvas.boundingBox();
    assert.ok(box !== null && box.width > 0 && box.height > 0, 'Editor canvas must have a visible size');
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.5, { steps: 8 });
    await page.mouse.up();
    await waitForEnabledState(undoButton, true, STEP_TIMEOUT_MS);

    await dialog.getByRole('button', { name: 'Save as new image' }).click();
    await dialog.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });
    const edited = imageItem(page, EDITED_FILENAME);
    await edited.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await edited.locator('.image-derived-badge').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForImageLoaded(edited.locator('img.image-thumb'), 'Edited image');
    assert.equal(await imageItem(page, UPLOAD_FILENAME).count(), 1, 'Original image must be kept (non-destructive edit)');
  });

  await tracker.run('Images: 40mm lithophane compiles surface() in WASM & renders', async () => {
    await imageItem(page, EDITED_FILENAME).getByRole('button', { name: 'Lithophane' }).click();
    const dialog = page.getByRole('dialog', { name: 'Generate Lithophane' });
    await dialog.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await dialog.getByLabel('Width (mm)', { exact: true }).fill(String(LITHOPHANE_WIDTH_MM));
    await waitForVisibleText(dialog.locator('.lithophane-estimate'), `Estimated footprint: ${LITHOPHANE_WIDTH_MM} ×`, STEP_TIMEOUT_MS);
    await dialog.getByRole('button', { name: 'Generate Lithophane' }).click();
    await dialog.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });

    await verifyVersionEntry(page, 4, 'Lithophane', true);
    await waitForVisibleText(versionItem(page, 4).locator('.version-prompt'), `Lithophane from ${EDITED_FILENAME} (${LITHOPHANE_WIDTH_MM}mm)`, STEP_TIMEOUT_MS);
    await imageItem(page, LITHOPHANE_FILENAME).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(page.locator('.cm-content'), 'surface(', STEP_TIMEOUT_MS);
    await waitForDimensions(page, expectedLithophaneDimensions());
    await downloadAndVerifyStl(page);
    await verifyVersionThumbnail(page, baseUrl, 4);
  });
}

// Journey 4: AI Settings presets, keyed save, dirty-state guard, Test
// Connection against the mock, Remove Key, keyless test, re-save keyed.
async function runSettingsJourney(tracker: FailureTracker, page: Page, baseUrl: string, llm: MockLlmServer): Promise<void> {
  const baseUrlInput = page.locator('#settings-base-url');
  const modelInput = page.locator('#settings-model');
  const apiKeyInput = page.locator('#settings-api-key');
  const testButton = page.getByRole('button', { name: 'Test Connection' });
  const statusNote = page.locator('p.action-note');
  const keyBadge = page.locator('.key-badge');

  await tracker.run('Settings: Gemini preset shows hint, Test disabled while unsaved', async () => {
    await page.getByRole('link', { name: 'Settings', exact: true }).click();
    await page.waitForURL(`${baseUrl}/settings`, { timeout: STEP_TIMEOUT_MS });
    await page.getByRole('heading', { name: 'AI Settings' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForEnabledState(testButton, false, STEP_TIMEOUT_MS);
    await page.getByRole('button', { name: 'Gemini (Free Key)' }).click();
    assert.equal(await baseUrlInput.inputValue(), GEMINI_BASE_URL, 'Gemini preset must fill the base URL');
    assert.equal(await modelInput.inputValue(), 'gemini-2.5-flash', 'Gemini preset must fill the model');
    await waitForVisibleText(page.locator('.preset-note'), 'aistudio.google.com', STEP_TIMEOUT_MS);
    await waitForEnabledState(testButton, false, STEP_TIMEOUT_MS);
  });

  await tracker.run('Settings: save mock provider with API key (key masked)', async () => {
    await baseUrlInput.fill(llm.baseUrl());
    await page.locator('.preset-note').waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });
    await modelInput.fill(MOCK_MODEL);
    await apiKeyInput.fill(MOCK_API_KEY);
    await page.getByRole('button', { name: 'Save Settings' }).click();
    await waitForVisibleText(statusNote, 'Settings saved.', STEP_TIMEOUT_MS);
    await waitForVisibleText(keyBadge, 'Saved (ends in ••••9876)', STEP_TIMEOUT_MS);
    assert.equal(await apiKeyInput.inputValue(), '', 'API key input must clear after saving');
    assert.equal(await apiKeyInput.getAttribute('placeholder'), 'Leave blank to keep existing key');

    const summaryResponse = await page.request.get(`${baseUrl}/api/settings/ai`);
    const summaryText = await summaryResponse.text();
    assert.ok(!summaryText.includes(MOCK_API_KEY), 'GET /api/settings/ai must never return the plaintext key');
    const summary: { settings: { hasKey: boolean; keyLast4: string; baseUrl: string } } = JSON.parse(summaryText);
    assert.equal(summary.settings.hasKey, true);
    assert.equal(summary.settings.keyLast4, '9876');
    assert.equal(summary.settings.baseUrl, llm.baseUrl());
  });

  await tracker.run('Settings: unsaved edits disable Test Connection', async () => {
    await modelInput.fill('some-other-model');
    await page.locator('.test-hint').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForEnabledState(testButton, false, STEP_TIMEOUT_MS);
    await modelInput.fill(MOCK_MODEL);
    await page.locator('.test-hint').waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });
    await waitForEnabledState(testButton, true, STEP_TIMEOUT_MS);
  });

  await tracker.run('Settings: Test Connection reaches mock with Bearer key', async () => {
    llm.takeRequests();
    await testButton.click();
    await waitForTextMatch(statusNote, new RegExp(`^Connected to ${MOCK_MODEL} in \\d+ ms\\.$`), STEP_TIMEOUT_MS);
    const requests = llm.takeRequests();
    assert.equal(requests.length, 1, 'Test Connection must send exactly one LLM request');
    assert.equal(requests[0].authorization, `Bearer ${MOCK_API_KEY}`);
    assert.equal(requests[0].body.model, MOCK_MODEL);
    assert.equal(requests[0].body.max_tokens, 16);
  });

  await tracker.run('Settings: Remove Key (confirm) then keyless Test Connection', async () => {
    page.once('dialog', (dialog) => {
      assert.ok(dialog.message().includes('Remove the stored API key'), `Unexpected dialog: ${dialog.message()}`);
      void dialog.accept();
    });
    await page.getByRole('button', { name: 'Remove Key' }).click();
    await waitForVisibleText(statusNote, 'API key removed.', STEP_TIMEOUT_MS);
    await keyBadge.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });

    await waitForEnabledState(testButton, true, STEP_TIMEOUT_MS);
    await testButton.click();
    await waitForTextMatch(statusNote, new RegExp(`^Connected to ${MOCK_MODEL} in \\d+ ms\\.$`), STEP_TIMEOUT_MS);
    const requests = llm.takeRequests();
    assert.equal(requests.length, 1, 'Keyless Test Connection must send exactly one LLM request');
    assert.equal(requests[0].authorization, null, 'Keyless requests must not send an Authorization header');
  });

  await tracker.run('Settings: re-save key for AI generation', async () => {
    await apiKeyInput.fill(MOCK_API_KEY);
    await page.getByRole('button', { name: 'Save Settings' }).click();
    await waitForVisibleText(keyBadge, 'Saved (ends in ••••9876)', STEP_TIMEOUT_MS);
    assert.equal(await apiKeyInput.inputValue(), '', 'API key input must clear after re-saving');
  });
}

// Journey 5: multimodal AI generation through PromptPanel with a reference image.
async function runAiJourney(
  tracker: FailureTracker,
  page: Page,
  baseUrl: string,
  llm: MockLlmServer,
  projectId: number,
): Promise<void> {
  await tracker.run('AI: generate cylinder from prompt + reference image', async () => {
    await openOwnProjectFromDashboard(page, baseUrl, projectId);
    await waitForDimensions(page, expectedLithophaneDimensions());

    const promptPanel = page.locator('.prompt-panel');
    await promptPanel.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await promptPanel.getByLabel(`Attachment role for ${UPLOAD_FILENAME}`, { exact: true }).selectOption('reference');
    await waitForVisibleText(promptPanel.locator('.prompt-caps'), 'Reference 1/6 · Geometry 0/10', STEP_TIMEOUT_MS);
    await page.locator('#prompt-textarea').fill(AI_PROMPT);
    llm.takeRequests();
    await promptPanel.getByRole('button', { name: 'Generate with AI' }).click();

    await verifyVersionEntry(page, 5, 'AI', true);
    await waitForVisibleText(versionItem(page, 5).locator('.version-prompt'), AI_PROMPT, STEP_TIMEOUT_MS);
    await waitForDimensions(page, AI_DIMENSIONS);
    await waitForVisibleText(page.locator('.cm-content'), 'cylinder(h = height, r = radius, $fn = 64);', STEP_TIMEOUT_MS);
    assert.equal(await page.locator('#prompt-textarea').inputValue(), '', 'Prompt must clear after a successful generation');
    await waitForEnabledState(page.getByRole('button', { name: 'Download STL' }), true, STEP_TIMEOUT_MS);
    await verifyVersionThumbnail(page, baseUrl, 5);
  });

  await tracker.run('AI: mock received multimodal request with image_url data URL', async () => {
    const requests = llm.takeRequests();
    assert.equal(requests.length, 1, 'AI generation must send exactly one LLM request');
    const request = requests[0];
    assert.equal(request.authorization, `Bearer ${MOCK_API_KEY}`);
    assert.equal(request.body.model, MOCK_MODEL);
    assert.equal(request.body.messages.length, 2);
    assert.equal(request.body.messages[0].role, 'system');
    const userContent = request.body.messages[1].content;
    assert.ok(Array.isArray(userContent), 'Reference images must produce multimodal content parts');
    let promptText = '';
    const imageUrls: string[] = [];
    for (const part of userContent) {
      if (part.type === 'text' && part.text !== undefined) {
        promptText = part.text;
      }
      if (part.type === 'image_url' && part.image_url !== undefined) {
        imageUrls.push(part.image_url.url);
      }
    }
    assert.ok(promptText.includes(`User request:\n${AI_PROMPT}`), 'User text must carry the trimmed prompt');
    assert.ok(promptText.includes('surface('), 'User text must carry the current (lithophane) OpenSCAD code');
    assert.equal(imageUrls.length, 1, 'Exactly one reference image must be attached');
    const dataUrlPrefix = 'data:image/png;base64,';
    assert.ok(imageUrls[0].startsWith(dataUrlPrefix), `Unexpected reference image URL prefix: ${imageUrls[0].slice(0, 40)}`);
    verifyPngBytes(Buffer.from(imageUrls[0].slice(dataUrlPrefix.length), 'base64'), 'Reference image data URL');
  });

  await tracker.run('AI: 1-click "Fix with AI" repairs broken OpenSCAD syntax', async () => {
    const saveButton = page.getByRole('button', { name: 'Save as version' });
    await page.locator('.cm-content').click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.insertText(BROKEN_SCAD);
    await waitForVisibleText(page.locator('.cm-content'), BROKEN_SCAD, STEP_TIMEOUT_MS);
    await waitForEnabledState(saveButton, true, STEP_TIMEOUT_MS);
    await saveButton.click();

    await verifyVersionEntry(page, 6, 'Manual', true);
    const compileError = page.locator('.model-preview-error');
    await compileError.waitFor({ state: 'visible', timeout: RENDER_TIMEOUT_MS });
    await waitForVisibleText(compileError.locator('.model-preview-error-title'), 'OpenSCAD compile error', STEP_TIMEOUT_MS);
    const stderrText = await compileError.locator('.model-preview-stderr').textContent();
    assert.ok(stderrText !== null && stderrText.trim().length > 0, 'Compile error must include OpenSCAD stderr output');

    const fixButton = compileError.getByRole('button', { name: 'Fix with AI' });
    await waitForEnabledState(fixButton, true, STEP_TIMEOUT_MS);
    llm.takeRequests();
    await fixButton.click();

    await verifyVersionEntry(page, 7, 'AI', true);
    await compileError.waitFor({ state: 'hidden', timeout: RENDER_TIMEOUT_MS });
    await waitForDimensions(page, FIXED_DIMENSIONS);
    await waitForVisibleText(page.locator('.cm-content'), FIXED_SCAD, STEP_TIMEOUT_MS);
    await waitForEnabledState(page.getByRole('button', { name: 'Download STL' }), true, STEP_TIMEOUT_MS);
    await verifyVersionThumbnail(page, baseUrl, 7);

    const requests = llm.takeRequests();
    assert.equal(requests.length, 1, 'Fix with AI must send exactly one LLM request');
    const request = requests[0];
    assert.equal(request.authorization, `Bearer ${MOCK_API_KEY}`);
    assert.equal(request.body.model, MOCK_MODEL);
    const userText = extractUserMessageText(request.body.messages);
    assert.ok(userText.includes('OpenSCAD compile error'), 'Fix prompt must mention the OpenSCAD compile error');
    assert.ok(userText.includes(BROKEN_SCAD), 'Fix prompt must carry the broken OpenSCAD code');
  });
}

// Journey 6: CAD upload, OBJ -> STL direct conversion & download, STEP B-Rep
// triangulation via occt-import-js Web Worker, SVG 2D extrusion, and AI
// Manifold CSG edit against an attached CAD asset.
async function runCadJourney(
  tracker: FailureTracker,
  page: Page,
  baseUrl: string,
  llm: MockLlmServer,
): Promise<{ objCadAssetId: number }> {
  const cadTab = page.getByRole('tab', { name: /CAD Files/ });
  const fileInput = page.locator('input.cad-file-input');
  const stagedCard = page.locator('section.cad-staged-card');

  await tracker.run('CAD: switch to CAD Files tab & verify dropzone', async () => {
    await cadTab.click();
    assert.equal(await cadTab.getAttribute('aria-selected'), 'true', 'CAD Files tab must become selected');
    await page.locator('.cad-dropzone').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(page.locator('.cad-formats-hint'), 'STEP', STEP_TIMEOUT_MS);
    await waitForVisibleText(page.locator('.cad-formats-hint'), 'OBJ', STEP_TIMEOUT_MS);
    await waitForVisibleText(page.locator('.cad-formats-hint'), 'SVG', STEP_TIMEOUT_MS);
  });

  const objCadAssetId = await tracker.run(
    'CAD: convert .obj to binary STL, download staged STL, and import into model',
    async () => {
      await fileInput.setInputFiles({
        name: OBJ_FILENAME,
        mimeType: 'text/plain',
        buffer: Buffer.from(OBJ_BOX_20X15X10, 'utf8'),
      });
      await stagedCard.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      await waitForVisibleText(stagedCard.locator('.cad-format-badge'), 'OBJ → STL', STEP_TIMEOUT_MS);
      await waitForVisibleText(stagedCard.locator('.cad-metrics'), '20 × 15 × 10 mm', STEP_TIMEOUT_MS);
      await waitForVisibleText(stagedCard.locator('.cad-metrics'), '12 tris', STEP_TIMEOUT_MS);

      await saveScreenshot(page, 'm7-cad-staged-desktop.png');

      const stagedDownloadButton = stagedCard.getByRole('button', { name: 'Download STL' });
      await waitForEnabledState(stagedDownloadButton, true, STEP_TIMEOUT_MS);
      const downloadPromise = page.waitForEvent('download', { timeout: STEP_TIMEOUT_MS });
      await stagedDownloadButton.click();
      const download = await downloadPromise;
      assert.equal(download.suggestedFilename(), 'box-20x15x10.stl', 'Staged STL download must replace extension');
      const stagedBytes = await readFile(await download.path());
      const stagedStats = verifyBinaryStlBytes(stagedBytes, 'Staged OBJ->STL download');
      assert.equal(stagedStats.byteLength, 684, '12-triangle binary STL must be 684 bytes');
      assert.equal(stagedStats.triangleCount, 12, '12-triangle box must have 12 triangles');

      await stagedCard.getByRole('button', { name: 'Import into Model' }).click();
      await stagedCard.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });

      await verifyVersionEntry(page, 8, 'CAD Import', true);
      await waitForVisibleText(page.locator('.cm-content'), 'import("cad_', STEP_TIMEOUT_MS);
      const codeText = await page.locator('.cm-content').textContent();
      assert.ok(codeText !== null, 'CodePanel must show imported CAD OpenSCAD code');
      const importedAssetId = extractImportedStlId(codeText);
      await waitForDimensions(page, CAD_OBJ_DIMENSIONS);
      await verifyVersionThumbnail(page, baseUrl, 8);
      return importedAssetId;
    },
  );

  await tracker.run(
    'CAD: triangulate real .step B-Rep via occt-import-js worker & save file only',
    async () => {
      const stepBytes = await readFile(path.resolve(process.cwd(), STEP_FIXTURE_RELATIVE_PATH));
      await fileInput.setInputFiles({
        name: STEP_FILENAME,
        mimeType: 'application/step',
        buffer: stepBytes,
      });
      await stagedCard.waitFor({ state: 'visible', timeout: RENDER_TIMEOUT_MS });
      await waitForVisibleText(stagedCard.locator('.cad-format-badge'), 'STEP → STL', STEP_TIMEOUT_MS);
      const metricsText = await waitForTextMatch(
        stagedCard.locator('.cad-metrics'),
        /^([1-9]\d*(?:\.\d+)?|0\.\d*[1-9]\d*) × ([1-9]\d*(?:\.\d+)?|0\.\d*[1-9]\d*) × ([1-9]\d*(?:\.\d+)?|0\.\d*[1-9]\d*) mm · ([1-9][\d,]*) tris$/,
        STEP_TIMEOUT_MS,
      );
      assert.ok(metricsText.includes('10 × 10 × 10 mm'), `Unexpected STEP box dimensions: ${metricsText}`);

      await stagedCard.getByRole('button', { name: 'Save File Only' }).click();
      await stagedCard.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });

      await verifyVersionEntry(page, 8, 'CAD Import', true);
      await waitForVisibleText(cadTab, 'CAD Files (2)', STEP_TIMEOUT_MS);

      const objRow = cadItem(page, OBJ_FILENAME);
      const stepRow = cadItem(page, STEP_FILENAME);
      await objRow.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      await stepRow.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

      const objHref = await objRow.locator('a.cad-download-link').getAttribute('href');
      const stepHref = await stepRow.locator('a.cad-download-link').getAttribute('href');
      assert.ok(objHref !== null && /^\/api\/cad-assets\/\d+$/.test(objHref), `Unexpected OBJ asset href: ${String(objHref)}`);
      assert.ok(stepHref !== null && /^\/api\/cad-assets\/\d+$/.test(stepHref), `Unexpected STEP asset href: ${String(stepHref)}`);

      const objStats = await fetchAndVerifyBinaryStl(page, baseUrl, objHref, 'Saved OBJ STL asset');
      assert.equal(objStats.triangleCount, 12);
      const stepStats = await fetchAndVerifyBinaryStl(page, baseUrl, stepHref, 'Saved STEP STL asset');
      assert.ok(stepStats.triangleCount > 0, 'Saved STEP STL asset must contain triangles');
    },
  );

  await tracker.run('CAD: upload .svg 2D vector, verify extrude/DPI controls & render extruded solid', async () => {
    await fileInput.setInputFiles({
      name: SVG_FILENAME,
      mimeType: 'image/svg+xml',
      buffer: Buffer.from(SVG_SQUARE_20MM, 'utf8'),
    });
    await stagedCard.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(stagedCard.locator('.cad-format-badge'), 'SVG', STEP_TIMEOUT_MS);

    const extrudeInput = stagedCard.getByLabel('Extrude height (mm)', { exact: true });
    const dpiInput = stagedCard.getByLabel('DPI', { exact: true });
    await extrudeInput.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await dpiInput.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    assert.equal(await extrudeInput.inputValue(), '5', 'Default SVG extrude height must be 5 mm');
    assert.equal(await dpiInput.inputValue(), '96', 'Default SVG DPI must be 96');

    await stagedCard.getByRole('button', { name: 'Import into Model' }).click();
    await stagedCard.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });

    await verifyVersionEntry(page, 9, 'CAD Import', true);
    await waitForVisibleText(page.locator('.cm-content'), 'linear_extrude(height = extrude_height)', STEP_TIMEOUT_MS);
    await waitForVisibleText(page.locator('.cm-content'), '.svg"', STEP_TIMEOUT_MS);
    await waitForDimensions(page, CAD_SVG_DIMENSIONS);
    await verifyVersionThumbnail(page, baseUrl, 9);
  });

  await tracker.run('CAD: AI Manifold CSG edit with attached CAD file & desktop visual capture', async () => {
    const promptPanel = page.locator('.prompt-panel');
    const objCheckbox = promptPanel.getByLabel(`Attach CAD file ${OBJ_FILENAME}`, { exact: true });
    await objCheckbox.check();
    await waitForVisibleText(promptPanel.locator('.prompt-caps').last(), 'CAD 1/6', STEP_TIMEOUT_MS);

    await page.locator('#prompt-textarea').fill(CAD_AI_PROMPT);
    llm.takeRequests();
    await promptPanel.getByRole('button', { name: 'Generate with AI' }).click();

    await verifyVersionEntry(page, LATEST_ALICE_VERSION_NUMBER, 'AI', true);
    await waitForVisibleText(
      versionItem(page, LATEST_ALICE_VERSION_NUMBER).locator('.version-prompt'),
      CAD_AI_PROMPT,
      STEP_TIMEOUT_MS,
    );
    await waitForVisibleText(page.locator('.cm-content'), `import("cad_${objCadAssetId}.stl")`, STEP_TIMEOUT_MS);
    await waitForVisibleText(page.locator('.cm-content'), 'difference()', STEP_TIMEOUT_MS);
    await waitForDimensions(page, CAD_OBJ_DIMENSIONS);
    const csgStl = await downloadAndVerifyStl(page);
    assert.ok(
      csgStl.triangleCount > 12,
      `Manifold CSG hole must increase triangle count above 12, got ${csgStl.triangleCount}`,
    );
    await verifyVersionThumbnail(page, baseUrl, LATEST_ALICE_VERSION_NUMBER);

    const requests = llm.takeRequests();
    assert.equal(requests.length, 1, 'CAD AI CSG edit must send exactly one LLM request');
    const userText = extractUserMessageText(requests[0].body.messages);
    assert.ok(userText.includes(`cad_${objCadAssetId}.stl`), 'AI prompt must include attached cad_<id>.stl filename');
    assert.ok(userText.includes('20x15x10 mm'), `AI prompt must include CAD dimensions, got:\n${userText}`);

    await saveScreenshot(page, 'm7-cad-list-desktop.png');
  });

  return { objCadAssetId };
}

// Journey 7a: publish and find the project (thumbnail + owner) on Explore.
async function runPublishJourney(tracker: FailureTracker, page: Page, baseUrl: string): Promise<void> {
  await tracker.run('Publish: make public & find via Explore search', async () => {
    await page.getByRole('button', { name: 'Make Public' }).click();
    await page.getByRole('button', { name: 'Make Private' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(page.locator('.project-header-sub .visibility-badge'), 'public', STEP_TIMEOUT_MS);

    await page.getByRole('link', { name: 'Explore', exact: true }).click();
    await page.waitForURL(`${baseUrl}/explore`, { timeout: STEP_TIMEOUT_MS });
    const searchInput = page.getByLabel('Search public projects');
    await searchInput.fill('NoSuchProjectXyz');
    await page.getByRole('button', { name: 'Search' }).click();
    await page.getByText('No public projects found.').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    await searchInput.fill('Bracket');
    await page.getByRole('button', { name: 'Search' }).click();
    const exploreCard = page.locator('article.explore-card', { hasText: PROJECT_TITLE });
    await exploreCard.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(exploreCard.locator('.explore-card-desc'), PROJECT_DESCRIPTION, STEP_TIMEOUT_MS);
    await waitForVisibleText(exploreCard, 'by alice_e2e', STEP_TIMEOUT_MS);
    await waitForVisibleText(exploreCard, `v${LATEST_ALICE_VERSION_NUMBER}`, STEP_TIMEOUT_MS);
    const thumb = exploreCard.locator('img.explore-card-thumb-image');
    await waitForImageLoaded(thumb, 'Explore card thumbnail');
    const src = await thumb.getAttribute('src');
    assert.ok(src !== null, 'Explore thumbnail must have a src');
    await fetchAndVerifyPng(page, baseUrl, src, 'Explore card thumbnail');
  });
}

// Journey 7b: second user sees a read-only project, remixes both the lithophane
// version and the CAD CSG version into their own projects.
async function runSecondUserJourney(
  tracker: FailureTracker,
  page: Page,
  baseUrl: string,
  aliceProjectId: number,
  aliceObjCadAssetId: number,
): Promise<{ lithophaneRemixProjectId: number; cadRemixProjectId: number }> {
  await tracker.run('Bob: sign up bob_e2e', async () => {
    await signUpUser(page, baseUrl, 'bob_e2e');
  });

  await tracker.run('Bob: open public project read-only', async () => {
    await page.getByRole('link', { name: 'Explore', exact: true }).click();
    await page.waitForURL(`${baseUrl}/explore`, { timeout: STEP_TIMEOUT_MS });
    const projectLink = page.locator('a.explore-card-link', { hasText: PROJECT_TITLE });
    await projectLink.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await projectLink.click();
    await page.waitForURL(`${baseUrl}/projects/${aliceProjectId}`, { timeout: STEP_TIMEOUT_MS });
    await page.getByRole('heading', { name: PROJECT_TITLE }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(page.locator('.project-header-sub'), 'by alice_e2e', STEP_TIMEOUT_MS);
    await waitForVisibleText(page.locator('.project-header-desc'), PROJECT_DESCRIPTION, STEP_TIMEOUT_MS);
    await waitForDimensions(page, CAD_OBJ_DIMENSIONS);
    await page.locator('.code-panel-readonly').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await imageItem(page, UPLOAD_FILENAME).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    await assertAbsent(page.getByRole('button', { name: 'Make Private' }), 'Non-owner must not see Make Private');
    await assertAbsent(page.getByRole('button', { name: 'Make Public' }), 'Non-owner must not see Make Public');
    await assertAbsent(page.getByRole('button', { name: 'Rename' }), 'Non-owner must not see Rename');
    await assertAbsent(page.getByRole('button', { name: 'Edit description' }), 'Non-owner must not see Edit description');
    await assertAbsent(page.getByRole('button', { name: 'Add description' }), 'Non-owner must not see Add description');
    await assertAbsent(page.locator('.prompt-panel'), 'Non-owner must not see PromptPanel');
    await assertAbsent(page.getByRole('button', { name: 'Save as version' }), 'Non-owner must not see Save as version');
    await assertAbsent(page.locator('.image-panel-upload-btn'), 'Non-owner must not see Upload');
    await assertAbsent(page.locator('.image-actions'), 'Non-owner must not see image actions');
    await assertAbsent(page.locator('.version-restore'), 'Non-owner must not see Restore buttons');

    await page.getByRole('tab', { name: /CAD Files/ }).click();
    await cadItem(page, OBJ_FILENAME).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await assertAbsent(page.locator('.cad-dropzone'), 'Non-owner must not see CAD upload dropzone');
    await assertAbsent(page.getByRole('button', { name: 'Use in model' }), 'Non-owner must not see Use in model');
    await page.getByRole('tab', { name: /Images/ }).click();

    await page.getByRole('button', { name: 'Remix' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  });

  const lithophaneRemixProjectId = await tracker.run('Bob: remix the lithophane version', async () => {
    await versionItem(page, 4).locator('.version-item-main').click();
    await waitForDimensions(page, expectedLithophaneDimensions());
    await page.getByRole('button', { name: 'Remix' }).click();
    await page.waitForURL(
      (url: URL) => {
        const match = /^\/projects\/(\d+)$/.exec(url.pathname);
        return match !== null && Number(match[1]) !== aliceProjectId;
      },
      { timeout: STEP_TIMEOUT_MS },
    );
    const newProjectId = extractProjectIdFromUrl(page.url());
    await page.getByRole('heading', { name: `${PROJECT_TITLE} (Remix)` }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(page.locator('.project-header-sub'), 'Your project', STEP_TIMEOUT_MS);
    await waitForVisibleText(page.locator('.project-header-remix'), `Remixed from ${PROJECT_TITLE} by alice_e2e`, STEP_TIMEOUT_MS);
    await verifyVersionEntry(page, 1, 'Remix', true);
    await waitForDimensions(page, expectedLithophaneDimensions());
    await downloadAndVerifyStl(page);
    const copiedImage = page.locator('li.image-item').first();
    await waitForImageLoaded(copiedImage.locator('img.image-thumb'), 'Remix-copied geometry image');
    await page.getByRole('button', { name: 'Save as version' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await page.locator('.prompt-panel').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await verifyVersionThumbnail(page, baseUrl, 1);
    return newProjectId;
  });

  await tracker.run('Bob: Explore shows 1 remix on the original', async () => {
    await page.getByRole('link', { name: 'Explore', exact: true }).click();
    await page.waitForURL(`${baseUrl}/explore`, { timeout: STEP_TIMEOUT_MS });
    const card = page.locator('article.explore-card', { hasText: PROJECT_TITLE }).filter({ hasNotText: '(Remix)' });
    await waitForVisibleText(card.locator('.remix-badge'), '1 remix', STEP_TIMEOUT_MS);
    await assertAbsent(page.locator('article.explore-card', { hasText: '(Remix)' }), 'Private remix must not appear on Explore');
  });

  const cadRemixProjectId = await tracker.run('Bob: remix CAD CSG version preserves & rewrites cad_<id>.stl', async () => {
    const projectLink = page.locator('a.explore-card-link', { hasText: PROJECT_TITLE });
    await projectLink.click();
    await page.waitForURL(`${baseUrl}/projects/${aliceProjectId}`, { timeout: STEP_TIMEOUT_MS });
    await waitForDimensions(page, CAD_OBJ_DIMENSIONS);

    await page.getByRole('button', { name: 'Remix' }).click();
    await page.waitForURL(
      (url: URL) => {
        const match = /^\/projects\/(\d+)$/.exec(url.pathname);
        if (match === null) {
          return false;
        }
        const id = Number(match[1]);
        return id !== aliceProjectId && id !== lithophaneRemixProjectId;
      },
      { timeout: STEP_TIMEOUT_MS },
    );
    const newProjectId = extractProjectIdFromUrl(page.url());
    await verifyVersionEntry(page, 1, 'Remix', true);
    await waitForVisibleText(page.locator('.cm-content'), 'import("cad_', STEP_TIMEOUT_MS);
    const remixedCode = await page.locator('.cm-content').textContent();
    assert.ok(remixedCode !== null, 'Remixed CAD project must display OpenSCAD code');
    const copiedCadAssetId = extractImportedStlId(remixedCode);
    assert.notEqual(copiedCadAssetId, aliceObjCadAssetId, 'Remixed project must rewrite cad_<id>.stl to a new copied asset ID');

    await waitForDimensions(page, CAD_OBJ_DIMENSIONS);
    const remixedStl = await downloadAndVerifyStl(page);
    assert.ok(remixedStl.triangleCount > 12, 'Remixed CSG STL must preserve the drilled hole geometry');

    const cadTab = page.getByRole('tab', { name: /CAD Files/ });
    await waitForVisibleText(cadTab, 'CAD Files (1)', STEP_TIMEOUT_MS);
    await cadTab.click();
    const copiedRow = cadItem(page, OBJ_FILENAME);
    await copiedRow.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(copiedRow.locator('.cad-format-badge'), 'OBJ → STL', STEP_TIMEOUT_MS);
    const copiedHref = await copiedRow.locator('a.cad-download-link').getAttribute('href');
    assert.equal(copiedHref, `/api/cad-assets/${copiedCadAssetId}`, 'Copied CAD download link must point to new asset ID');
    const copiedStats = await fetchAndVerifyBinaryStl(page, baseUrl, copiedHref, 'Remixed copied CAD STL');
    assert.equal(copiedStats.triangleCount, 12);
    await verifyVersionThumbnail(page, baseUrl, 1);

    await page.getByRole('link', { name: 'Explore', exact: true }).click();
    await page.waitForURL(`${baseUrl}/explore`, { timeout: STEP_TIMEOUT_MS });
    const card = page.locator('article.explore-card', { hasText: PROJECT_TITLE }).filter({ hasNotText: '(Remix)' });
    await waitForVisibleText(card.locator('.remix-badge'), '2 remixes', STEP_TIMEOUT_MS);
    return newProjectId;
  });

  return { lithophaneRemixProjectId, cadRemixProjectId };
}

async function auditPageLayout(target: AuditTarget, viewportLabel: string): Promise<void> {
  const report = await target.page.evaluate(async () => {
    const brokenImages: string[] = [];
    const images = Array.from(document.querySelectorAll('img'));
    for (const image of images) {
      image.loading = 'eager';
      if (!image.complete) {
        await new Promise((resolve) => {
          image.addEventListener('load', resolve, { once: true });
          image.addEventListener('error', resolve, { once: true });
          setTimeout(resolve, 10000);
        });
      }
      if (image.isConnected && image.naturalWidth === 0) {
        brokenImages.push(String(image.getAttribute('src')));
      }
    }
    const root = document.documentElement;
    // Name the widest offenders so an overflow failure points at the CSS.
    const overflowingElements: string[] = [];
    for (const element of Array.from(document.body.querySelectorAll('*'))) {
      const rect = element.getBoundingClientRect();
      if (rect.right > root.clientWidth + 1 && overflowingElements.length < 6) {
        overflowingElements.push(`${element.tagName.toLowerCase()}.${String(element.getAttribute('class'))} right=${Math.round(rect.right)}`);
      }
    }
    return {
      brokenImages,
      horizontalOverflowPx: root.scrollWidth - root.clientWidth,
      overflowingElements,
    };
  });
  const where = `${target.label} @ ${viewportLabel}`;
  assert.deepEqual(report.brokenImages, [], `Broken images on ${where}`);
  assert.ok(
    report.horizontalOverflowPx <= 1,
    `${where} overflows horizontally by ${report.horizontalOverflowPx}px: ${report.overflowingElements.join(', ')}`,
  );
}

// Journey 8: revisit every screen at desktop and phone widths; monitors stay
// armed for pageerrors, console errors and >=500 responses throughout.
async function runResponsiveAudit(tracker: FailureTracker, baseUrl: string, targets: AuditTarget[]): Promise<void> {
  const viewports = [
    { label: 'desktop 1280×800', size: DESKTOP_VIEWPORT },
    { label: 'narrow 390×844', size: NARROW_VIEWPORT },
  ];
  for (const viewport of viewports) {
    await tracker.run(`Audit: ${viewport.label}`, async () => {
      for (const target of targets) {
        await target.page.setViewportSize(viewport.size);
        await target.page.goto(`${baseUrl}${target.path}`, { waitUntil: 'domcontentloaded' });
        await target.waitUntilReady();
        await auditPageLayout(target, viewport.label);
      }
    });
  }
}

function buildAuditTargets(
  alicePage: Page,
  bobPage: Page,
  aliceProjectId: number,
  lithophaneRemixProjectId: number,
  cadRemixProjectId: number,
): AuditTarget[] {
  return [
    {
      label: 'alice dashboard',
      page: alicePage,
      path: '/',
      waitUntilReady: async () => {
        await alicePage.locator('a.project-card-link', { hasText: PROJECT_TITLE }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      },
    },
    {
      label: 'alice project',
      page: alicePage,
      path: `/projects/${aliceProjectId}`,
      waitUntilReady: async () => {
        await waitForDimensions(alicePage, CAD_OBJ_DIMENSIONS);
        await versionItem(alicePage, LATEST_ALICE_VERSION_NUMBER).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
        const canvasBox = await alicePage.locator('.model-preview-viewport canvas').boundingBox();
        assert.ok(canvasBox !== null && canvasBox.width > 0 && canvasBox.height > 0, '3D canvas must be visible');
      },
    },
    {
      label: 'alice explore',
      page: alicePage,
      path: '/explore',
      waitUntilReady: async () => {
        await alicePage.locator('article.explore-card', { hasText: PROJECT_TITLE }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      },
    },
    {
      label: 'alice settings',
      page: alicePage,
      path: '/settings',
      waitUntilReady: async () => {
        await waitForVisibleText(alicePage.locator('.key-badge'), 'Saved (ends in ••••9876)', STEP_TIMEOUT_MS);
      },
    },
    {
      label: 'bob lithophane remixed project',
      page: bobPage,
      path: `/projects/${lithophaneRemixProjectId}`,
      waitUntilReady: async () => {
        await waitForDimensions(bobPage, expectedLithophaneDimensions());
        await versionItem(bobPage, 1).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      },
    },
    {
      label: 'bob cad remixed project',
      page: bobPage,
      path: `/projects/${cadRemixProjectId}`,
      waitUntilReady: async () => {
        await waitForDimensions(bobPage, CAD_OBJ_DIMENSIONS);
        await versionItem(bobPage, 1).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      },
    },
    {
      label: 'bob viewing alice project',
      page: bobPage,
      path: `/projects/${aliceProjectId}`,
      waitUntilReady: async () => {
        await waitForDimensions(bobPage, CAD_OBJ_DIMENSIONS);
        await bobPage.locator('.code-panel-readonly').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      },
    },
  ];
}

async function runMobileCadAudit(
  tracker: FailureTracker,
  page: Page,
  baseUrl: string,
  projectId: number,
): Promise<void> {
  await tracker.run('Audit: mobile 390×844 CAD Files tab overflow check & screenshot', async () => {
    await page.setViewportSize(NARROW_VIEWPORT);
    await page.goto(`${baseUrl}/projects/${projectId}`, { waitUntil: 'domcontentloaded' });
    await waitForDimensions(page, CAD_OBJ_DIMENSIONS);
    await page.getByRole('tab', { name: /CAD Files/ }).click();
    await cadItem(page, OBJ_FILENAME).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await cadItem(page, STEP_FILENAME).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await cadItem(page, SVG_FILENAME).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    assert.ok(
      overflow.scrollWidth <= overflow.innerWidth,
      `Mobile CAD panel overflows horizontally: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`,
    );
    await auditPageLayout(
      {
        label: 'alice project CAD tab',
        page,
        path: `/projects/${projectId}`,
        waitUntilReady: async () => {},
      },
      'narrow 390×844',
    );
    await saveScreenshot(page, 'm7-cad-mobile.png');
  });
}

async function runE2eSuite(): Promise<void> {
  const pool = await setupTestDatabase();
  const llm = new MockLlmServer();
  let llmStarted = false;
  let expressServer: http.Server | null = null;
  let viteServer: ViteDevServer | null = null;
  let browser: Browser | null = null;
  let aliceContext: BrowserContext | null = null;
  let bobContext: BrowserContext | null = null;

  try {
    await resetDatabase(pool);
    await llm.start();
    llmStarted = true;

    const api = await startExpressServer(createTestApp(pool));
    expressServer = api.server;
    const vite = await startViteServer(api.port);
    viteServer = vite.viteServer;
    const baseUrl = vite.baseUrl;

    browser = await chromium.launch({
      headless: true,
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl'],
    });
    const tracker = new FailureTracker();

    aliceContext = await browser.newContext({ viewport: DESKTOP_VIEWPORT, acceptDownloads: true });
    await aliceContext.grantPermissions(['clipboard-write', 'clipboard-read'], { origin: baseUrl });
    const alicePage = await aliceContext.newPage();
    attachPageMonitors(alicePage, tracker, 'alice_e2e');

    console.log('Journey 1: Auth & Dashboard');
    await runAuthJourney(tracker, alicePage, baseUrl);
    console.log('Journey 2: Project creation, manual edit & restore');
    const aliceProjectId = await runVersionJourney(tracker, alicePage, baseUrl);
    console.log('Journey 3: Images, canvas editor & lithophane');
    await runImageJourney(tracker, alicePage, baseUrl);
    console.log('Journey 4: AI Settings & Test Connection');
    await runSettingsJourney(tracker, alicePage, baseUrl, llm);
    console.log('Journey 5: Multimodal AI generation');
    await runAiJourney(tracker, alicePage, baseUrl, llm, aliceProjectId);
    console.log('Journey 6: CAD upload, STL conversion, OpenCASCADE WASM & AI CSG');
    const cadResult = await runCadJourney(tracker, alicePage, baseUrl, llm);
    console.log('Journey 7: Publish, Explore & second-user remixes (lithophane + CAD)');
    await runPublishJourney(tracker, alicePage, baseUrl);

    bobContext = await browser.newContext({ viewport: DESKTOP_VIEWPORT, acceptDownloads: true });
    const bobPage = await bobContext.newPage();
    attachPageMonitors(bobPage, tracker, 'bob_e2e');
    const remixes = await runSecondUserJourney(
      tracker,
      bobPage,
      baseUrl,
      aliceProjectId,
      cadResult.objCadAssetId,
    );

    console.log('Journey 8: Responsive, mobile CAD & console cleanliness audit');
    await runResponsiveAudit(
      tracker,
      baseUrl,
      buildAuditTargets(
        alicePage,
        bobPage,
        aliceProjectId,
        remixes.lithophaneRemixProjectId,
        remixes.cadRemixProjectId,
      ),
    );
    await runMobileCadAudit(tracker, alicePage, baseUrl, aliceProjectId);

    assert.deepEqual(llm.takeRequests(), [], 'No unexpected LLM requests may be sent');
    tracker.throwIfFailed();
    console.log('Playwright full-workflow browser E2E suite passed (8 journeys).');
  } finally {
    if (bobContext !== null) {
      await bobContext.close();
    }
    if (aliceContext !== null) {
      await aliceContext.close();
    }
    if (browser !== null) {
      await browser.close();
    }
    if (viteServer !== null) {
      await viteServer.close();
    }
    if (expressServer !== null) {
      await closeHttpServer(expressServer);
    }
    if (llmStarted) {
      await llm.stop();
    }
    await pool.end();
  }
}

runE2eSuite().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
