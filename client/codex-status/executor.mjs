import { spawn, spawnSync } from 'node:child_process';
import { accessSync, closeSync, constants, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { discoverProfiles, executionContext } from './collect.mjs';
import { authenticatedRequest, serviceOrigin } from './config.mjs';

const route = '/api/codex/plans/execution';
const safeId = /^[\w-]{1,128}$/;
const threadId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const failureReasons = new Set(['thread_changed', 'execution_failed']);
const candidatesPerPoll = 10;

export function executionSettings(path) {
  let settings;
  if (path) {
    try { settings = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Error('Invalid executor settings file'); }
  }
  if (!settings || typeof settings.executionToken !== 'string' || !/^[!-~]+$/.test(settings.executionToken) ||
      typeof settings.executionModel !== 'string' || !/^[\w][\w./:-]{0,127}$/.test(settings.executionModel) ||
      typeof settings.codexPath !== 'string' || !isAbsolute(settings.codexPath) ||
      !Array.isArray(settings.profileRoots) || !settings.profileRoots.length ||
      settings.profileRoots.some(root => typeof root !== 'string' || !isAbsolute(root))) {
    throw new Error('Invalid executor settings file');
  }
  accessSync(settings.codexPath, constants.X_OK);
  return { ...settings, endpoint: serviceOrigin(settings.endpoint) };
}

function runCodex(settings, context, job) {
  const env = { ...process.env, CODEX_HOME: context.home };
  delete env.HUMAN4AI_CODEX_STATUS_TOKEN;
  delete env.HUMAN4AI_CODEX_EXECUTION_TOKEN;
  const child = spawn(settings.codexPath, ['exec', 'resume', '--model', settings.executionModel, job.sessionId, '-'], {
    cwd: context.cwd, env, stdio: ['pipe', 'ignore', 'ignore'],
  });
  return new Promise(resolve => {
    let inputFailed = false;
    child.once('error', () => resolve(false));
    child.once('close', (code, signal) => resolve(code === 0 && !signal && !inputFailed));
    child.stdin.on('error', () => { inputFailed = true; });
    child.stdin.end('Выполни утверждённый пользователем план в этой сессии.\n\n' + job.plan);
  });
}

function readyContext(profile, sessionId) {
  const context = executionContext(profile, sessionId);
  if (!context || process.platform !== 'darwin') return context;
  const probe = spawnSync('/usr/sbin/lsof', ['-Fpa', '--', context.rollout], {
    encoding: 'utf8', timeout: 3000, maxBuffer: 64 * 1024,
  });
  if (probe.error || probe.stderr || ![0, 1].includes(probe.status) || /^a[uw]/m.test(probe.stdout)) return null;
  return context;
}

function readResult(path) {
  let contents;
  try { contents = readFileSync(path, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const item = JSON.parse(contents);
  if (!item || typeof item.id !== 'string' || !safeId.test(item.id) ||
      (item.result?.status !== 'completed' && !(item.result?.status === 'failed' && failureReasons.has(item.result?.reason)))) {
    throw new Error('Invalid local executor result');
  }
  return item;
}

function writeResult(path, id, result) {
  const temporary = path + '.' + process.pid + '.tmp';
  try {
    const file = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(file, JSON.stringify({ id, result }));
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function executionPoll(settings, resultPath, fetchCommand = fetch) {
  const origin = serviceOrigin(settings.endpoint);
  const endpoint = path => new URL(route + path, origin);
  let running = false;
  let scanAfter;
  async function postResult(item) {
    const request = authenticatedRequest(settings.executionToken);
    const response = await fetchCommand(endpoint('/' + item.id + '/result'), {
      ...request,
      method: 'POST',
      headers: { ...request.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(item.result),
    });
    if ([404, 409].includes(response.status)) {
      console.warn('Codex plan result retired after HTTP ' + response.status);
    } else if (!response.ok) {
      throw new Error('Executor result returned HTTP ' + response.status);
    }
    rmSync(resultPath, { force: true });
  }

  async function getJob(after) {
    const url = endpoint('');
    if (after) url.searchParams.set('after', after);
    const response = await fetchCommand(url, authenticatedRequest(settings.executionToken));
    if (response.status === 204) return null;
    if (!response.ok) throw new Error('Executor polling returned HTTP ' + response.status);
    const job = await response.json();
    if (!job || typeof job.id !== 'string' || !safeId.test(job.id) || job.id === after ||
        typeof job.sessionId !== 'string' || !threadId.test(job.sessionId) ||
        typeof job.profile !== 'string' || !job.profile || typeof job.plan !== 'string' ||
        !job.plan.trim() || job.plan.length > 128_000 || job.plan.includes('\0')) {
      throw new Error('Invalid executor command');
    }
    return job;
  }

  async function nextExecution() {
    let profiles;
    for (let i = 0; i < candidatesPerPoll; i += 1) {
      const job = await getJob(scanAfter);
      if (!job) {
        scanAfter = undefined;
        return null;
      }
      scanAfter = job.id;
      profiles ??= discoverProfiles(settings.profileRoots);
      const matches = profiles.filter(profile => profile.name === job.profile);
      if (matches.length !== 1) continue;
      const profile = matches[0];
      const context = readyContext(profile, job.sessionId);
      if (context) {
        scanAfter = undefined;
        return { job, profile, context };
      }
    }
    return null;
  }

  return async () => {
    if (running) return;
    running = true;
    try {
      const pending = readResult(resultPath);
      if (pending) return await postResult(pending);
      const execution = await nextExecution();
      if (!execution) return;
      const { job, profile, context } = execution;
      const claim = await fetchCommand(endpoint('/' + job.id + '/claim'), {
        ...authenticatedRequest(settings.executionToken), method: 'POST',
      });
      if ([404, 409].includes(claim.status)) return;
      if (claim.status !== 204) throw new Error('Executor claim returned HTTP ' + claim.status);

      let current;
      try { current = readyContext(profile, job.sessionId); } catch { /* Fail closed after claiming. */ }
      let result;
      if (!current || current.cwd !== context.cwd || current.revision !== context.revision) {
        result = { status: 'failed', reason: 'thread_changed' };
      } else {
        let completed = false;
        try { completed = await runCodex(settings, current, job); } catch { /* Report a structured local failure. */ }
        result = completed ? { status: 'completed' } : { status: 'failed', reason: 'execution_failed' };
      }
      writeResult(resultPath, job.id, result);
      await postResult({ id: job.id, result });
    } finally {
      running = false;
    }
  };
}
