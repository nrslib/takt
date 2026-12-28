import { expect } from 'vitest';
import type { Page } from 'playwright';
import { renderSummaryHtml } from '../../infra/pr-summary/content.js';

export function summaryBrowserFixture(): string {
  return renderSummaryHtml({
    objective: 'Inspect the saved HTML',
    criteria: [],
    head: 'a'.repeat(40),
    diff: { files: [], untracked: [], excerpt: '', excerptTruncated: false },
    tests: [],
    review: '',
    evidence: [],
    gherkin: 'Feature: Summary\n  Scenario: Open result\n    Given Verification complete\n',
  });
}

export async function verifySummaryWithBrowser(
  origin: string,
  pathname: string,
  openSummary: (page: Page) => Promise<void>,
  iframe: string,
): Promise<void> {
  const executablePath = process.env.TAKT_TEST_CHROMIUM_EXECUTABLE;
  if (executablePath === undefined || executablePath === '') return;
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const response = await page.goto(new URL(pathname, origin).href);
    expect(response?.headers()['content-security-policy']).toContain("script-src 'self'; style-src 'self'");
    await openSummary(page);
    const frame = page.locator(iframe);
    expect(await frame.getAttribute('sandbox')).toBe('');
    const document = page.frameLocator(iframe);
    await document.getByRole('heading', { name: 'TAKT Result Summary' }).waitFor({ state: 'visible' });
    await document.locator('svg text').filter({ hasText: /^Verification complete$/u }).waitFor({ state: 'visible' });
  } finally {
    await browser.close();
  }
}
