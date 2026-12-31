import { expect } from 'vitest';
import type { Page } from 'playwright';
import { RED_PIXEL_PNG, TIMED_RECORDING } from './summary-media-fixture.js';
import { renderSummaryHtml } from '../../infra/pr-summary/content.js';

// The shared test setup clears TAKT environment variables before each test.
const chromiumExecutable = process.env.TAKT_TEST_CHROMIUM_EXECUTABLE;
const reportImageUrl = 'https://example.test/fixture.png';
const reportImageTag = `<img src="${reportImageUrl}">`;

export function summaryBrowserFixture(): string {
  return renderSummaryHtml({
    objective: 'Inspect the saved HTML',
    criteria: [],
    head: 'a'.repeat(40),
    diff: { files: [], untracked: [], excerpt: '', excerptTruncated: false },
    tests: [],
    review: '',
    evidence: [reportImageTag],
    gherkin: 'Feature: Summary\n  Scenario: Open result\n    Given Verification complete\n',
  }, { screenshots: [RED_PIXEL_PNG], recordings: { cli: TIMED_RECORDING }, skipped: [] });
}

export async function verifySummaryWithBrowser(
  origin: string,
  pathname: string,
  openSummary: (page: Page) => Promise<void>,
  iframe: string,
): Promise<void> {
  if (chromiumExecutable === undefined || chromiumExecutable === '') return;
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: chromiumExecutable });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const reportImageRequests: string[] = [];
    await page.route(reportImageUrl, async (route) => {
      reportImageRequests.push(route.request().url());
      await route.abort();
    });
    const response = await page.goto(new URL(pathname, origin).href);
    expect(response?.headers()['content-security-policy']).toContain("script-src 'self'; style-src 'self'");
    await openSummary(page);
    const frame = page.locator(iframe);
    expect(await frame.getAttribute('sandbox')).toBe('');
    const document = page.frameLocator(iframe);
    await document.getByRole('heading', { name: 'TAKT Result Summary' }).waitFor({ state: 'visible' });
    await document.locator('svg text').filter({ hasText: /^Verification complete$/u }).waitFor({ state: 'visible' });
    expect(await document.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content')).toBe("default-src 'none'");
    expect(await document.getByText(reportImageTag, { exact: true }).isVisible()).toBe(true);
    expect(await document.locator('img, canvas').count()).toBe(0);
    const summaryContainer = frame.locator('..');
    const screenshot = summaryContainer.getByRole('img', { name: 'Screenshot 1' });
    await screenshot.waitFor({ state: 'visible' });
    expect(await screenshot.evaluate((element) => {
      const canvas = element as unknown as {
        getContext(kind: '2d'): { getImageData(x: number, y: number, width: number, height: number): { data: Uint8ClampedArray } };
      };
      return Array.from(canvas.getContext('2d').getImageData(0, 0, 1, 1).data);
    })).toEqual([255, 0, 0, 255]);
    expect(await summaryContainer.locator('img, canvas').count()).toBe(1);
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      summaryContainer.getByRole('button', { name: 'CLI recording' }).click(),
    ]);
    expect(download.suggestedFilename()).toBe('cli.cast');
    expect(reportImageRequests).toEqual([]);
  } finally {
    await browser.close();
  }
}
