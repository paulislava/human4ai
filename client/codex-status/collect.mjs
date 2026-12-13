import { closeSync, existsSync, fstatSync, openSync, readSync, realpathSync, readdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { authenticatedRequest, serviceOrigin } from './config.mjs';

const day = 86_400_000;
const clockSkew = 300_000;
const rolloutLimit = 8 * 1024 * 1024;
const maxSessions = 1000;
const databaseName = 'state_5.sqlite';
const goalStatuses = new Set(['active', 'paused', 'blocked', 'usage_limited', 'budget_limited', 'complete']);
const goalReasons = new Map([
  ['paused', 'paused'], ['blocked', 'blocked'], ['usage_limited', 'usage_limit'], ['budget_limited', 'budget_limit'],
]);
const turnStatuses = new Map([
  ['inProgress', 'in_progress'], ['in_progress', 'in_progress'], ['completed', 'completed'],
  ['interrupted', 'interrupted'], ['failed', 'failed'],
]);
const errorReasons = new Map([
  ['usagelimitexceeded', 'usage_limit'], ['ratelimitexceeded', 'usage_limit'],
  ['contextwindowexceeded', 'context_window'],
  ['serveroverloaded', 'server_error'], ['internalservererror', 'server_error'],
  ['httpconnectionfailed', 'connection_error'], ['responsestreamdisconnected', 'connection_error'],
  ['streamconnectionfailed', 'connection_error'], ['responsetoomanyfailedattempts', 'connection_error'],
  ['cyberpolicy', 'policy'], ['contentpolicyviolation', 'policy'],
]);
const lifecycleTypes = new Map([
  ['task_started', 'in_progress'], ['turn_started', 'in_progress'],
  ['task_complete', 'completed'], ['turn_completed', 'completed'],
  ['turn_aborted', 'interrupted'], ['task_aborted', 'interrupted'], ['turn_failed', 'failed'],
]);

function optionalDatabase(home, name) {
  const path = join(home, name);
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 2000; PRAGMA query_only = ON');
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

function columns(db, table) {
  return new Set(db?.prepare('PRAGMA table_info(' + table + ')').all().map(column => column.name));
}

function columnOrNull(fields, field) {
  return fields.has(field) ? field : 'NULL AS ' + field;
}

function timestamp(value) {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  }
  if (!Number.isSafeInteger(value) || value <= 0) return 0;
  return value < 100_000_000_000 ? value * 1000 : value;
}

function duration(value, start, end) {
  if (Number.isSafeInteger(value) && value >= 0) return Math.round(value / 1000);
  if (start && end >= start) return Math.round((end - start) / 1000);
  return undefined;
}

function errorReason(error) {
  const value = error?.codexErrorInfo ?? error?.codex_error_info;
  const code = value && typeof value === 'object' ? Object.keys(value)[0] : value;
  return typeof code === 'string' ? errorReasons.get(code.replace(/_/g, '').toLowerCase()) ?? 'error' : 'error';
}

function storedTurn(row) {
  if (!row) return null;
  const status = turnStatuses.get(row.status);
  const started = timestamp(row.started_at);
  const ended = timestamp(row.completed_at);
  const activityAt = Math.max(started, ended);
  if (!activityAt || !status) return null;
  let reason;
  if (status === 'interrupted') reason = 'interrupted';
  if (status === 'failed') {
    try { reason = errorReason(JSON.parse(row.error_json)); } catch { reason = 'error'; }
  }
  return { id: row.turn_id, activityAt, status, duration: duration(row.duration_ms, started, ended), reason };
}

function inFolder(path, folder) {
  const part = relative(folder, path);
  return part && part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}

function rolloutFile(path, home, actualHome, cutoff) {
  if (typeof path !== 'string' || !path.endsWith('.jsonl') || !isAbsolute(path)) return null;
  const allowed = (candidate, root) => ['sessions', 'archived_sessions'].some(dir => inFolder(candidate, join(root, dir)));
  if (!allowed(path, home) && !allowed(path, actualHome)) return null;
  try {
    const actualPath = realpathSync(path);
    if (!allowed(actualPath, actualHome)) return null;
    const stats = statSync(actualPath);
    return stats.isFile() && stats.mtimeMs >= cutoff ? actualPath : null;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  }
}

function rolloutTurn(path) {
  if (!path) return null;
  let file;
  try { file = openSync(path, 'r'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stats = fstatSync(file);
    if (!stats.isFile()) return null;
    const size = Math.min(stats.size, rolloutLimit);
    const offset = stats.size - size;
    const bytes = Buffer.alloc(size);
    const count = readSync(file, bytes, 0, size, offset);
    const lines = bytes.toString('utf8', 0, count).split('\n');
    lines.pop();
    let terminal;
    for (let index = lines.length - 1; index >= Number(offset > 0); index -= 1) {
      const line = lines[index];
      if (!/"(?:task_started|turn_started|task_complete|turn_completed|turn_aborted|task_aborted|turn_failed)"/.test(line)) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry.type !== 'event_msg') continue;
      const payload = entry.payload;
      let status = lifecycleTypes.get(payload?.type);
      if (!status) continue;
      const id = payload.turn_id;
      const started = timestamp(payload.started_at);
      const ended = timestamp(payload.completed_at);
      const activityAt = (status === 'in_progress' ? started : ended) || timestamp(entry.timestamp);
      if (!activityAt) continue;
      if (status === 'in_progress') {
        if (!terminal) return { id, activityAt, status };
        if (id === terminal.id) terminal.duration ??= duration(undefined, activityAt, terminal.activityAt);
        break;
      }
      if (terminal) break;
      if (payload.error) status = 'failed';
      const reason = status === 'failed' ? errorReason(payload.error) : status === 'interrupted' ? 'interrupted' : undefined;
      terminal = { id, activityAt, status, duration: duration(payload.duration_ms, started, activityAt), reason };
      if (terminal.duration !== undefined) break;
    }
    return terminal ?? null;
  } finally {
    closeSync(file);
  }
}

function latestTurn(projected, rollout) {
  if (!projected) return rollout;
  if (!rollout) return projected;
  if (projected.id && projected.id === rollout.id && projected.status !== 'in_progress') {
    return {
      ...projected,
      activityAt: Math.max(projected.activityAt, rollout.activityAt),
      duration: projected.duration ?? rollout.duration,
    };
  }
  return rollout.activityAt >= projected.activityAt ? rollout : projected;
}

function cleanLabel(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\bhttps?:\/\/[^\s]+/gi, '[ссылка]')
    .replace(/\b(?:bearer\s+[^\s]+|(?:sk|ghp|gho|github_pat|xox[baprs])-?[_a-zA-Z0-9-]{16,})\b/gi, '[скрыто]')
    .trim().slice(0, maxLength);
}

function userThreadConditions(state, fields) {
  const edges = columns(state, 'thread_spawn_edges');
  return [
    "COALESCE(LOWER(source), '') NOT LIKE '%subagent%'",
    fields.has('attached_thread_parent_id') && 'attached_thread_parent_id IS NULL',
    fields.has('thread_source') && "COALESCE(LOWER(thread_source), '') NOT LIKE '%subagent%'",
    fields.has('agent_role') && "COALESCE(agent_role, '') = ''",
    edges.has('child_thread_id') && 'NOT EXISTS (SELECT 1 FROM thread_spawn_edges WHERE child_thread_id = threads.id)',
  ].filter(Boolean).join(' AND ');
}

function projectedTurnQuery(history) {
  return columns(history, 'thread_turns').size ? history.prepare(`
    SELECT turn_id, status, error_json, started_at, completed_at, duration_ms
    FROM thread_turns WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT 1
  `) : null;
}

function sessionsForProfile(profile, now) {
  const state = optionalDatabase(profile.home, databaseName);
  if (!state) throw new Error('Codex profile state is unavailable');
  let history;
  let goals;
  try {
    history = optionalDatabase(profile.home, 'thread_history_1.sqlite');
    goals = optionalDatabase(profile.home, 'goals_1.sqlite');
    const fields = columns(state, 'threads');
    const name = columnOrNull(fields, 'name');
    const promptFields = ['first_user_message', 'preview'].filter(field => fields.has(field));
    const titleChecks = promptFields.map(field => "title <> COALESCE(" + field + ", '')");
    const title = titleChecks.length ? 'CASE WHEN ' + titleChecks.join(' AND ') + ' THEN title END' : 'NULL';
    const rows = state.prepare(`
      SELECT id, rollout_path, ${title} AS safe_title, cwd, ${name}
      FROM threads WHERE ${userThreadConditions(state, fields)}
    `).iterate();
    const turnQuery = projectedTurnQuery(history);
    const goalQuery = columns(goals, 'thread_goals').size ? goals.prepare(`
      SELECT status, updated_at_ms, time_used_seconds FROM thread_goals WHERE thread_id = ?
    `) : null;
    const result = [];
    const cutoff = now - day;
    const actualHome = realpathSync(profile.home);
    for (const row of rows) {
      const projected = storedTurn(turnQuery?.get(row.id));
      const turn = latestTurn(projected, rolloutTurn(rolloutFile(row.rollout_path, profile.home, actualHome, cutoff)));
      if (!turn || turn.activityAt < cutoff || turn.activityAt > now + clockSkew) continue;
      const goal = goalQuery?.get(row.id);
      const goalStatus = goalStatuses.has(goal?.status) ? goal.status : undefined;
      const goalTime = timestamp(goal?.updated_at_ms);
      const reason = (goalTime >= turn.activityAt - 999 && goalTime <= now + clockSkew && goalReasons.get(goalStatus)) || turn.reason;
      const project = cleanLabel(win32.basename(basename(row.cwd || '')), 80);
      result.push({
        id: row.id,
        title: cleanLabel(row.name || row.safe_title, 160) || 'Сессия Codex',
        profile: cleanLabel(profile.name, 48),
        ...(project && { project }),
        lastActivityAt: turn.activityAt,
        ...(goalStatus && { goalStatus }),
        ...(Number.isSafeInteger(goal?.time_used_seconds) && goal.time_used_seconds >= 0 && {
          goalDurationSeconds: goal.time_used_seconds,
        }),
        turnStatus: turn.status,
        ...(turn.duration !== undefined && { turnDurationSeconds: turn.duration }),
        ...(reason && { stopReason: reason }),
      });
    }
    return result;
  } finally {
    goals?.close();
    history?.close();
    state.close();
  }
}

export function executionContext(profile, threadId, now = Date.now()) {
  const quietMilliseconds = 3_000;
  const state = optionalDatabase(profile.home, databaseName);
  if (!state) return null;
  let history;
  try {
    const conditions = userThreadConditions(state, columns(state, 'threads'));
    const row = state.prepare(`SELECT cwd, rollout_path FROM threads WHERE id = ? AND ${conditions}`).get(threadId);
    if (!row?.cwd || !isAbsolute(row.cwd) || !statSync(row.cwd, { throwIfNoEntry: false })?.isDirectory()) return null;
    const actualHome = realpathSync(profile.home);
    const path = rolloutFile(row.rollout_path, profile.home, actualHome, 0);
    if (!path) return null;
    const before = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (!before || Number(before.mtimeMs) > now - quietMilliseconds) return null;
    history = optionalDatabase(profile.home, 'thread_history_1.sqlite');
    const turn = latestTurn(storedTurn(projectedTurnQuery(history)?.get(threadId)), rolloutTurn(path));
    if (!turn || !turn.id || turn.status === 'in_progress' || turn.activityAt > now - quietMilliseconds) return null;
    const after = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (!after || before.ino !== after.ino || before.mtimeNs !== after.mtimeNs || before.size !== after.size) return null;
    return {
      home: profile.home,
      cwd: row.cwd,
      rollout: path,
      revision: [path, after.ino, after.mtimeNs, after.size, turn.id, turn.activityAt, turn.status].join('\0'),
    };
  } finally {
    history?.close();
    state.close();
  }
}

export function discoverProfiles(roots) {
  const profiles = new Map();
  for (const root of roots) {
    const path = resolve(root);
    if (existsSync(join(path, databaseName))) {
      profiles.set(realpathSync(path), { home: path, name: cleanLabel(basename(path).replace(/^\./, ''), 48) });
      continue;
    }
    const entries = readdirSync(path, { withFileTypes: true });
    for (const entry of entries) {
      if (!/^\.codex(?:[-_.][a-z0-9_-]+)*$/i.test(entry.name) || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
      const home = join(path, entry.name);
      if (existsSync(join(home, databaseName))) profiles.set(realpathSync(home), { home, name: entry.name.slice(1, 49) });
    }
  }
  if (!profiles.size) throw new Error('No Codex profile state was found');
  return [...profiles.values()];
}

export function collectSnapshot(profiles, now = Date.now(), warn = console.warn) {
  const byId = new Map();
  for (const profile of profiles) {
    for (const session of sessionsForProfile(profile, now)) {
      const existing = byId.get(session.id);
      if (!existing || session.lastActivityAt > existing.lastActivityAt) byId.set(session.id, session);
    }
  }
  const sorted = [...byId.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt || a.id.localeCompare(b.id));
  if (sorted.length > maxSessions) warn('Codex session snapshot exceeded the 1000-session limit');
  return { collectedAt: now, sessions: sorted.slice(0, maxSessions) };
}

export async function uploadSnapshot(settings, snapshot) {
  if (!['mac', 'desktop'].includes(settings.source)) throw new Error('Invalid snapshot source');
  const endpoint = new URL('/api/codex/snapshots/' + settings.source, serviceOrigin(settings.endpoint));
  const options = authenticatedRequest(settings.token);
  const response = await fetch(endpoint, {
    ...options,
    method: 'PUT',
    headers: { ...options.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(snapshot),
  });
  if (!response.ok) throw new Error('Snapshot upload returned HTTP ' + response.status);
}
