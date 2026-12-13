import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { collectSnapshot, discoverProfiles, uploadSnapshot } from './collect.mjs';
import { authenticatedRequest, readSettings } from './config.mjs';

const interval = 5 * 3_600_000;
const pollInterval = 10_000;
const [, , settingsPath, argument] = process.argv;

async function collect(settings, stamp, refreshId) {
  const now = Date.now();
  const snapshot = collectSnapshot(discoverProfiles(settings.profileRoots), now);
  if (refreshId) snapshot.refreshId = refreshId;
  await uploadSnapshot(settings, snapshot);
  const pending = stamp + '.' + process.pid + '.tmp';
  try {
    writeFileSync(pending, String(now), { mode: 0o600, flag: 'wx' });
    renameSync(pending, stamp);
  } finally {
    rmSync(pending, { force: true });
  }
  console.log('Codex session snapshot uploaded (' + snapshot.sessions.length + ' sessions)');
}

async function refreshRequest(settings) {
  const endpoint = new URL('/api/codex/snapshots/' + settings.source + '/refresh', settings.endpoint);
  const response = await fetch(endpoint, authenticatedRequest(settings.token));
  if (response.status === 204 || response.status === 404) return;
  if (!response.ok) throw new Error('Refresh request returned HTTP ' + response.status);
  const body = await response.json();
  if (typeof body?.refreshId !== 'string' || !/^[a-f0-9]{1,128}$/i.test(body.refreshId)) {
    throw new Error('Invalid refresh request');
  }
  return body.refreshId;
}

function isDue(stamp) {
  let lastSuccess;
  try { lastSuccess = Number(readFileSync(stamp, 'utf8')); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const now = Date.now();
  return !(lastSuccess <= now && now - lastSuccess < interval);
}

function reportError(error) {
  const message = /^(Snapshot upload|Refresh request) returned HTTP \d+$/.test(error.message) ?
    error.message : 'Codex session collection or upload failed';
  console.error(message);
}

async function run() {
  const settings = readSettings(settingsPath);
  const stamp = join(dirname(settingsPath), 'last-collection');
  if (argument !== '--watch') {
    if (argument === '--force' || isDue(stamp)) await collect(settings, stamp);
    return;
  }
  while (true) {
    try {
      const refreshId = await refreshRequest(settings);
      if (refreshId || isDue(stamp)) await collect(settings, stamp, refreshId);
    } catch (error) {
      reportError(error);
      // A temporary server failure must not prevent the scheduled collection.
      try {
        if (isDue(stamp)) await collect(settings, stamp);
      } catch (scheduledError) {
        reportError(scheduledError);
      }
    }
    await delay(pollInterval);
  }
}

run().catch(error => {
  reportError(error);
  process.exitCode = 1;
});
