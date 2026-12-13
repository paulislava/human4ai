import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { authenticatedRequest, readSettings, serviceOrigin } from './config.mjs';

function presentationUrl(raw, origin) {
  let url;
  if (typeof raw === 'string') {
    try { url = new URL(raw, origin); } catch { /* Reject invalid URLs below. */ }
  }
  if (!url || url.origin !== origin || url.username || url.password || url.hash ||
      url.pathname !== '/dashboard/codex/open' || url.searchParams.size !== 1 || !url.searchParams.get('ticket')) {
    throw new Error('Invalid Codex presentation URL');
  }
  return url.href;
}

export function pollOffice(settings, browser, fetchCommand = fetch) {
  if (settings.source !== 'desktop') throw new Error('Office polling requires the desktop source');
  const origin = serviceOrigin(settings.endpoint);
  let appliedRevision;
  return async () => {
    const target = new URL('/api/codex/presentations/office/command', origin);
    if (appliedRevision) target.searchParams.set('after', appliedRevision);
    const response = await fetchCommand(target, authenticatedRequest(settings.token));
    if (response.status === 204) return;
    if (!response.ok) throw new Error('Office polling returned HTTP ' + response.status);
    const command = await response.json();
    if (!command || typeof command.revision !== 'string' || !/^[\w-]{1,100}$/.test(command.revision)) {
      throw new Error('Invalid Codex presentation command');
    }
    if (appliedRevision === command.revision) return;
    switch (command.action) {
      case 'open': await browser.open(presentationUrl(command.url, origin)); break;
      case 'close': await browser.close(); break;
      default: throw new Error('Invalid Codex presentation command');
    }
    appliedRevision = command.revision;
  };
}

function windowsBrowser(browserPath, browserProfile) {
  if (typeof browserPath !== 'string' || !isAbsolute(browserPath) || !isAbsolute(browserProfile)) {
    throw new Error('Invalid Windows browser settings');
  }
  const command = promisify(execFile);
  const script = fileURLToPath(new URL('./stop-office-browser.ps1', import.meta.url));
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const close = async () => {
    await command(powershell, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-BrowserPath', browserPath, '-BrowserProfile', browserProfile,
    ], { windowsHide: true, timeout: 12_000 });
  };
  return {
    close,
    async open(url) {
      await close();
      const browser = spawn(browserPath, [
        '--user-data-dir=' + browserProfile,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-mode',
        '--disable-sync',
        '--app=' + url,
      ], { stdio: 'ignore' });
      await once(browser, 'spawn');
      await delay(500);
      if (browser.exitCode !== null) throw new Error('Codex presentation browser closed during launch');
    },
  };
}

async function run(settingsPath) {
  if (process.platform !== 'win32') throw new Error('Office polling requires Windows');
  const settings = readSettings(settingsPath);
  const browserProfile = fileURLToPath(new URL('./office-browser-profile', import.meta.url));
  const browser = windowsBrowser(settings.browserPath, browserProfile);
  await browser.close();
  const poll = pollOffice(settings, browser);
  let failed = false;
  while (true) {
    try {
      await poll();
      failed = false;
    } catch {
      if (!failed) console.error('Codex office presentation polling failed');
      failed = true;
    }
    await delay(failed ? 5000 : 2500);
  }
}

function mainModule() {
  try { return process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]); } catch { return false; }
}

if (mainModule()) {
  run(process.argv[2]).catch(() => {
    console.error('Codex office presentation worker could not start');
    process.exitCode = 1;
  });
}
