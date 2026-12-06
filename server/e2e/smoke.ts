import assert from 'node:assert/strict';
import type http from 'node:http';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Locator, type Page, type Response } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { createTestApp, resetDatabase, setupTestDatabase } from '../tests/testDatabase';

const RENDER_TIMEOUT_MS = 60000;
const STEP_TIMEOUT_MS = 15000;
const PNG_MAGIC_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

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
    let activeReject: ((err: Error) => void) | null = null;
    const failurePromise = new Promise<never>((_resolve, reject) => {
      activeReject = reject;
      this.waiters.push(reject);
    });
    try {
      const result = await Promise.race([action(), failurePromise]);
      this.throwIfFailed();
      return result;
    } catch (caught) {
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

function attachPageMonitors(page: Page, tracker: FailureTracker, label: string): void {
  page.on('pageerror', (error: Error) => {
    tracker.record(`[${label}] Uncaught pageerror: ${error.message}`);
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

function verifyPngBytes(bytes: Buffer): void {
  assert.ok(bytes.length > PNG_MAGIC_BYTES.length, 'Thumbnail PNG body must not be empty');
  for (const [index, expectedByte] of PNG_MAGIC_BYTES.entries()) {
    assert.equal(
      bytes[index],
      expectedByte,
      `Thumbnail PNG header mismatch at byte ${index}`,
    );
  }
}

async function waitForVisibleText(locator: Locator, expectedText: string, timeoutMs: number): Promise<void> {
  await locator.waitFor({ state: 'visible', timeout: timeoutMs });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await locator.textContent();
    if (text !== null && text.includes(expectedText)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const finalText = await locator.textContent();
  throw new Error(`Timed out waiting for "${expectedText}" in element text "${String(finalText)}"`);
}

async function waitForEnabled(locator: Locator, timeoutMs: number): Promise<void> {
  await locator.waitFor({ state: 'visible', timeout: timeoutMs });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await locator.isEnabled()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for button to become enabled');
}

async function signUpUser(
  page: Page,
  baseUrl: string,
  username: string,
  password: string,
): Promise<void> {
  await page.goto(`${baseUrl}/signup`, { waitUntil: 'domcontentloaded' });
  await page.locator('#signup-username').fill(username);
  await page.locator('#signup-password').fill(password);
  await page.getByRole('button', { name: 'Sign Up' }).click();
  await page.waitForURL(`${baseUrl}/`, { timeout: STEP_TIMEOUT_MS });
  await page.getByRole('heading', { name: 'My Projects' }).waitFor({
    state: 'visible',
    timeout: STEP_TIMEOUT_MS,
  });
}

async function verifyRenderedPreviewAndThumbnail(
  page: Page,
  baseUrl: string,
  verifyThumbnail: boolean,
): Promise<void> {
  const dimensions = page.locator('.model-preview-dimensions');
  await waitForVisibleText(dimensions, '10.0 × 10.0 × 10.0 mm', RENDER_TIMEOUT_MS);

  const downloadButton = page.getByRole('button', { name: 'Download STL' });
  await waitForEnabled(downloadButton, STEP_TIMEOUT_MS);

  if (verifyThumbnail) {
    const thumbImg = page.locator('img.timeline-thumb-img').first();
    await thumbImg.waitFor({ state: 'visible', timeout: RENDER_TIMEOUT_MS });
    const thumbSrc = await thumbImg.getAttribute('src');
    assert.ok(thumbSrc !== null && thumbSrc.startsWith('/api/versions/'), `Unexpected thumbnail src: ${String(thumbSrc)}`);
    const thumbResponse = await page.request.get(`${baseUrl}${thumbSrc}`);
    assert.equal(thumbResponse.status(), 200, `Expected 200 from GET ${thumbSrc}`);
    const contentType = thumbResponse.headers()['content-type'];
    assert.ok(
      contentType !== undefined && contentType.includes('image/png'),
      `Expected image/png content-type, got ${String(contentType)}`,
    );
    verifyPngBytes(await thumbResponse.body());
  }
}

async function startExpressServer(app: ReturnType<typeof createTestApp>): Promise<{ server: http.Server; port: number }> {
  const server = await new Promise<http.Server>((resolve, reject) => {
    const listening = app.listen(0, '127.0.0.1', () => {
      resolve(listening);
    });
    listening.on('error', reject);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Failed to obtain ephemeral Express server port');
  }
  return { server, port: address.port };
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

async function runSmokeTest(): Promise<void> {
  const pool = await setupTestDatabase();
  let expressServer: http.Server | null = null;
  let viteServer: ViteDevServer | null = null;
  let browser: Browser | null = null;
  let aliceContext: BrowserContext | null = null;
  let bobContext: BrowserContext | null = null;

  try {
    await resetDatabase(pool);
    const app = createTestApp(pool);

    const api = await startExpressServer(app);
    expressServer = api.server;

    const vite = await startViteServer(api.port);
    viteServer = vite.viteServer;
    const baseUrl = vite.baseUrl;

    browser = await chromium.launch({
      headless: true,
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl'],
    });

    const tracker = new FailureTracker();

    // 1. Signup User 1 (alice_e2e)
    aliceContext = await browser.newContext();
    const alicePage = await aliceContext.newPage();
    attachPageMonitors(alicePage, tracker, 'alice_e2e');

    await tracker.run('Signup alice_e2e', async () => {
      await signUpUser(alicePage, baseUrl, 'alice_e2e', 'password123');
    });

    // 2. Create project "E2E Demo Bracket"
    const aliceProjectId = await tracker.run('Create project', async () => {
      await alicePage.getByLabel('New project title').fill('E2E Demo Bracket');
      await alicePage.getByRole('button', { name: 'New Project' }).click();
      await alicePage.waitForURL(/\/projects\/\d+$/, { timeout: STEP_TIMEOUT_MS });
      await alicePage.getByRole('heading', { name: 'E2E Demo Bracket' }).waitFor({
        state: 'visible',
        timeout: STEP_TIMEOUT_MS,
      });
      return extractProjectIdFromUrl(alicePage.url());
    });

    // 3. 3D render & automatic thumbnail upload
    await tracker.run('3D render & thumbnail', async () => {
      await verifyRenderedPreviewAndThumbnail(alicePage, baseUrl, true);
    });

    // 4. Publish & search Explore
    await tracker.run('Publish & Explore', async () => {
      await alicePage.getByRole('button', { name: 'Make Public' }).click();
      await alicePage.getByRole('button', { name: 'Make Private' }).waitFor({
        state: 'visible',
        timeout: STEP_TIMEOUT_MS,
      });

      await alicePage.getByRole('link', { name: 'Explore', exact: true }).click();
      await alicePage.waitForURL(`${baseUrl}/explore`, { timeout: STEP_TIMEOUT_MS });
      await alicePage.getByLabel('Search public projects').fill('Bracket');
      await alicePage.getByRole('button', { name: 'Search' }).click();

      const exploreCard = alicePage.locator('article.explore-card', {
        hasText: 'E2E Demo Bracket',
      });
      await exploreCard.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      await waitForVisibleText(exploreCard, 'by alice_e2e', STEP_TIMEOUT_MS);
    });

    // 5. Second user signup & remix (bob_e2e)
    bobContext = await browser.newContext();
    const bobPage = await bobContext.newPage();
    attachPageMonitors(bobPage, tracker, 'bob_e2e');

    await tracker.run('Signup bob_e2e', async () => {
      await signUpUser(bobPage, baseUrl, 'bob_e2e', 'password123');
    });

    await tracker.run('Open public project & verify read-only', async () => {
      await bobPage.getByRole('link', { name: 'Explore', exact: true }).click();
      await bobPage.waitForURL(`${baseUrl}/explore`, { timeout: STEP_TIMEOUT_MS });

      const projectLink = bobPage.locator('a.explore-card-link', {
        hasText: 'E2E Demo Bracket',
      });
      await projectLink.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      await projectLink.click();

      await bobPage.waitForURL(`${baseUrl}/projects/${aliceProjectId}`, {
        timeout: STEP_TIMEOUT_MS,
      });
      await bobPage.getByRole('heading', { name: 'E2E Demo Bracket' }).waitFor({
        state: 'visible',
        timeout: STEP_TIMEOUT_MS,
      });
      await waitForVisibleText(bobPage.locator('.project-header-sub'), 'by alice_e2e', STEP_TIMEOUT_MS);

      assert.equal(
        await bobPage.getByRole('button', { name: 'Make Private' }).count(),
        0,
        'Non-owner should not see Make Private button',
      );
      assert.equal(
        await bobPage.getByRole('button', { name: 'Make Public' }).count(),
        0,
        'Non-owner should not see Make Public button',
      );
      assert.equal(
        await bobPage.locator('.prompt-panel').count(),
        0,
        'Non-owner should not see PromptPanel',
      );
    });

    await tracker.run('Remix project & verify 3D preview', async () => {
      await bobPage.getByRole('button', { name: 'Remix' }).click();
      await bobPage.waitForURL(
        (url: URL) => {
          const match = /^\/projects\/(\d+)$/.exec(url.pathname);
          return match !== null && Number(match[1]) !== aliceProjectId;
        },
        { timeout: STEP_TIMEOUT_MS },
      );

      const remixedProjectId = extractProjectIdFromUrl(bobPage.url());
      assert.notEqual(remixedProjectId, aliceProjectId, 'Remix should navigate to a new project');

      await waitForVisibleText(bobPage.locator('.project-header-sub'), 'Your project', STEP_TIMEOUT_MS);
      await waitForVisibleText(
        bobPage.locator('.project-header-remix'),
        'Remixed from E2E Demo Bracket by alice_e2e',
        STEP_TIMEOUT_MS,
      );

      await verifyRenderedPreviewAndThumbnail(bobPage, baseUrl, false);
    });

    console.log('Playwright browser E2E smoke test passed.');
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
    await pool.end();
  }
}

runSmokeTest().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
