import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export function serviceOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid Human4AI endpoint'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Invalid Human4AI endpoint');
  }
  return url.origin;
}

export function readSettings(path) {
  if (!path) throw new Error('A local settings file is required');
  let settings;
  try { settings = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Error('Invalid local settings file'); }
  if (!settings || !['mac', 'desktop'].includes(settings.source) ||
      !Array.isArray(settings.profileRoots) || !settings.profileRoots.length ||
      settings.profileRoots.some(root => typeof root !== 'string' || !isAbsolute(root)) ||
      typeof settings.token !== 'string' || !/^[!-~]+$/.test(settings.token)) {
    throw new Error('Invalid local settings file');
  }
  return { ...settings, endpoint: serviceOrigin(settings.endpoint) };
}

export function authenticatedRequest(token, timeout = 15_000) {
  return {
    headers: { Authorization: 'Bearer ' + token },
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
  };
}
