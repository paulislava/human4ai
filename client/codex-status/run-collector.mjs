import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { collectSnapshot, discoverProfiles, uploadSnapshot } from './collect.mjs';
import { readSettings } from './config.mjs';

const interval = 5 * 3_600_000;
const [, , settingsPath, argument] = process.argv;

async function run() {
  const settings = readSettings(settingsPath);
  const stamp = join(dirname(settingsPath), 'last-collection');
  let lastSuccess;
  try { lastSuccess = Number(readFileSync(stamp, 'utf8')); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const now = Date.now();
  if (argument !== '--force' && lastSuccess <= now && now - lastSuccess < interval) return;
  const snapshot = collectSnapshot(discoverProfiles(settings.profileRoots), now);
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

run().catch(error => {
  const message = /^Snapshot upload returned HTTP \d+$/.test(error.message) ?
    error.message : 'Codex session collection or upload failed';
  console.error(message);
  process.exitCode = 1;
});
