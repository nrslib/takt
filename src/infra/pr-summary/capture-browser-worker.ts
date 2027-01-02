import { once } from 'node:events';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { launchCaptureBrowser, takeScreenshots, type BrowserLauncher, type ScreenshotSettings } from './capture-browser.js';

async function serve(): Promise<void> {
  if (process.send === undefined) throw new Error('Capture worker requires IPC');
  const [project, proxy] = process.argv.slice(2);
  if (project === undefined || proxy === undefined) throw new Error('Capture worker parameters missing');
  let launcher: BrowserLauncher;
  try {
    const require = createRequire(join(project, 'package.json'));
    const playwright: typeof import('playwright') = require('playwright');
    launcher = playwright.chromium;
  } catch {
    process.send({ kind: 'unavailable' });
    return;
  }
  const browser = await launchCaptureBrowser(launcher, proxy, process.env).catch(() => undefined);
  if (browser === undefined) {
    process.send({ kind: 'browser-unavailable' });
    return;
  }
  const disconnect = () => { void browser.close().catch(() => {}); };
  process.once('disconnect', disconnect);
  let response: { kind: 'screenshots'; screenshots: string[] } | { kind: 'failed' };
  try {
    const incoming = once(process, 'message');
    process.send({ kind: 'ready' });
    const [pages] = await incoming as [ScreenshotSettings['pages'] | null];
    if (pages === null) return;
    response = { kind: 'screenshots', screenshots: await takeScreenshots(browser, pages) };
  } catch {
    response = { kind: 'failed' };
  } finally {
    process.removeListener('disconnect', disconnect);
    await browser.close();
  }
  if (process.connected) process.send(response);
}

void serve().catch(() => { process.exitCode = 1; }).finally(() => {
  if (process.connected) process.disconnect();
});
