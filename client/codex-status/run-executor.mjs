import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { executionPoll, executionSettings } from './executor.mjs';

async function run(settingsPath) {
  if (process.platform !== 'darwin') throw new Error('Plan execution requires macOS');
  const settings = executionSettings(settingsPath);
  const poll = executionPoll(settings, join(dirname(settingsPath), 'execution-result.json'));
  let failed = false;
  while (true) {
    try {
      await poll();
      failed = false;
    } catch {
      if (!failed) console.error('Codex plan executor could not obtain a command or report its result');
      failed = true;
    }
    await delay(failed ? 10_000 : 5_000);
  }
}

run(process.argv[2]).catch(() => {
  console.error('Codex plan executor could not start');
  process.exitCode = 1;
});
