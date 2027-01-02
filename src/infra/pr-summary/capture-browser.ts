import { randomUUID } from 'node:crypto';
import type { PrSummaryConfig } from '../../core/models/config-types.js';
import { isSummaryPng } from './media.js';

export type ScreenshotSettings = NonNullable<PrSummaryConfig['screenshot']>;
export type BrowserLauncher = typeof import('playwright').chromium;
type Browser = Awaited<ReturnType<BrowserLauncher['launch']>>;
interface CaptureStylesheet { replaceSync(css: string): void }
interface CaptureStyleRoot { adoptedStyleSheets: CaptureStylesheet[] }
interface ScreenshotElement {
  style?: { setProperty(name: string, value: string, priority: string): void };
  ownerDocument: { defaultView: {
    CSSStyleSheet: new () => CaptureStylesheet;
    getComputedStyle(element: ScreenshotElement, pseudo?: string): { opacity: string; display: string };
  } | null };
  children: ArrayLike<ScreenshotElement>;
  shadowRoot?: { children: ArrayLike<ScreenshotElement> } | null;
  assignedElements?(): ScreenshotElement[];
  matches(selector: string): boolean;
  getRootNode(): CaptureStyleRoot;
  setAttribute(name: string, value: string): void;
}

function concealElements(elements: readonly unknown[], options: { marker: string; apply: boolean }): boolean {
  if (elements.length === 0) return false;
  const targets = elements as readonly ScreenshotElement[];
  const hidden = new Set(targets);
  const topLayer = new Set<ScreenshotElement>();
  const visited = new Set<ScreenshotElement>();
  const pending = [...targets];
  for (const element of pending) {
    if (visited.has(element)) continue;
    visited.add(element);
    if (element.matches(':modal, :popover-open, :fullscreen')) {
      hidden.add(element);
      topLayer.add(element);
    }
    pending.push(...Array.from(element.children));
    if (element.shadowRoot != null) pending.push(...Array.from(element.shadowRoot.children));
    if (element.assignedElements !== undefined) pending.push(...element.assignedElements());
  }
  const roots = new Set<CaptureStyleRoot>();
  for (const element of hidden) {
    const view = element.ownerDocument.defaultView;
    if (view === null || element.style === undefined) return false;
    if (options.apply) {
      element.style.setProperty('transition', 'none', 'important');
      element.style.setProperty('opacity', '0', 'important');
      if (topLayer.has(element)) {
        element.setAttribute(options.marker, '');
        const root = element.getRootNode();
        if (!roots.has(root)) {
          const sheet = new view.CSSStyleSheet();
          sheet.replaceSync('[' + options.marker + ']::backdrop { display: none !important; }');
          root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
          roots.add(root);
        }
      }
    }
  }
  return [...hidden].every((element) => {
    const view = element.ownerDocument.defaultView;
    return view?.getComputedStyle(element).opacity === '0'
      && (!topLayer.has(element) || view.getComputedStyle(element, '::backdrop').display === 'none');
  });
}

export const browserUnavailable = 'Screenshots skipped: Chromium is unavailable or could not start.';
export const playwrightUnavailable = 'Screenshots skipped: Playwright is unavailable.';

export async function launchCaptureBrowser(launcher: BrowserLauncher, proxy: string, env: NodeJS.ProcessEnv) {
  return launcher.launch({ env, timeout: 5_000, handleSIGINT: false,
    proxy: { server: proxy }, args: ['--proxy-bypass-list=<-loopback>'] });
}

export async function takeScreenshots(browser: Browser, pages: ScreenshotSettings['pages'], signal?: AbortSignal): Promise<string[]> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, serviceWorkers: 'block' });
  const origins = new Set(pages.map(({ url }) => new URL(url).origin));
  await context.route('**/*', (route) => origins.has(new URL(route.request().url()).origin) ? route.continue() : route.abort());
  const page = await context.newPage();
  const screenshots: string[] = [];
  for (const target of pages) {
    signal?.throwIfAborted();
    const response = await page.goto(target.url, { timeout: 5_000 });
    signal?.throwIfAborted();
    if (response?.ok() !== true || new URL(page.url()).origin !== new URL(target.url).origin) {
      throw new Error('Screenshot page unavailable');
    }
    const mask = (target.mask ?? []).map((selector) => page.locator(selector));
    const marker = 'data-takt-capture-' + randomUUID();
    const hidden = await Promise.all(mask.map(async (locator) => {
      await locator.first().waitFor({ state: 'attached', timeout: 2_000 });
      return locator.evaluateAll(concealElements, { marker, apply: true });
    }));
    if (hidden.some((succeeded) => !succeeded)) throw new Error('Cannot conceal element');
    const png = await page.screenshot({ mask, maskColor: '#000000', animations: 'disabled', timeout: 5_000 });
    signal?.throwIfAborted();
    for (const locator of mask) {
      const stillHidden = await locator.evaluateAll(concealElements, { marker, apply: false });
      if (!stillHidden) throw new Error('Cannot confirm concealed element');
    }
    if (!isSummaryPng(png)) throw new Error('Invalid screenshot');
    screenshots.push(png.toString('base64'));
  }
  return screenshots;
}
