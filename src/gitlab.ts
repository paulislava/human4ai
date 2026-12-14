import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { NextFunction, Request, Response, Router } from 'express';

export const GITLAB_WAIT_MAX_MS = 600_000;

export type GitLabTargetKind = 'pipeline' | 'job';

export interface GitLabWaitInput {
  url?: string;
  project?: string;
  pipelineId?: number;
  jobId?: number;
}

export interface GitLabTarget {
  instance: string;
  kind: GitLabTargetKind;
  id: number;
  project: string;
  webUrl: string;
}

export interface GitLabWaitResult {
  waitStatus: 'completed' | 'timeout' | 'interrupted';
  source: 'webhook' | 'polling' | null;
  kind: GitLabTargetKind;
  id: number;
  project: string;
  status: string | null;
  outcome: 'success' | 'failed' | 'canceled' | 'skipped' | 'manual' | null;
  url: string;
  projectId?: number;
  pipelineId?: number;
  name?: string;
  stage?: string;
  ref?: string;
  sha?: string;
  durationSec?: number;
  queuedDurationSec?: number;
  allowFailure?: boolean;
  failureReason?: string;
  receivedAt?: number;
  error?: string;
}

export interface GitLabWaiter {
  isConfigured(): boolean;
  wait(input: GitLabWaitInput, timeoutMs: number, signal?: AbortSignal): Promise<GitLabWaitResult>;
}

export interface GitLabConfig {
  baseUrl: string;
  apiToken: string;
  webhookToken: string;
  pollIntervalMs: number;
}

interface GitLabState extends Omit<GitLabWaitResult, 'waitStatus'> {
  instance: string;
  receivedAt: number;
}

interface GitLabStateRow {
  payload: string;
}

interface Waiter {
  target: GitLabTarget;
  finish: (result: GitLabWaitResult) => void;
}

type JsonObject = Record<string, unknown>;

const TERMINAL_STATUSES = new Set(['success', 'failed', 'canceled', 'cancelled', 'skipped', 'manual']);
const EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function normalizeInstance(raw: string): string {
  if (!raw.trim()) return '';
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

function positiveId(value: unknown, name: string): number | null {
  if (value === undefined || value === null || value === '') return null;
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`${name} должен быть положительным целым числом`);
  }
  return id;
}

function normalizeProject(raw: string): string {
  const project = raw
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .map((part) => decodeURIComponent(part))
    .join('/');
  if (!project || project.includes('/-/')) {
    throw new Error('project должен быть путём вида group/project');
  }
  return project;
}

function projectWebPath(project: string): string {
  return project
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

/** Принимаем готовую ссылку либо project + ровно один id. */
export function parseGitLabTarget(input: GitLabWaitInput, configuredBaseUrl = ''): GitLabTarget {
  if (input.url?.trim()) {
    const targetUrl = new URL(input.url.trim());
    const match = targetUrl.pathname.match(/^\/(.+?)\/(?:-\/)?(pipelines|jobs)\/(\d+)\/?$/);
    if (!match) {
      throw new Error('нужна ссылка GitLab вида /group/project/-/pipelines/123 или /-/jobs/456');
    }
    return {
      instance: targetUrl.origin,
      kind: match[2] === 'jobs' ? 'job' : 'pipeline',
      id: positiveId(match[3], 'id')!,
      project: normalizeProject(match[1]),
      webUrl: targetUrl.toString().replace(/\/$/, ''),
    };
  }

  const baseUrl = normalizeBaseUrl(configuredBaseUrl);
  if (!baseUrl) throw new Error('без url нужен GITLAB_BASE_URL на сервере');
  const project = normalizeProject(input.project ?? '');
  const pipelineId = positiveId(input.pipelineId, 'pipeline_id');
  const jobId = positiveId(input.jobId, 'job_id');
  if ((pipelineId === null) === (jobId === null)) {
    throw new Error('укажи ровно одно: pipeline_id или job_id');
  }

  const kind: GitLabTargetKind = jobId !== null ? 'job' : 'pipeline';
  const id = jobId ?? pipelineId!;
  const plural = kind === 'job' ? 'jobs' : 'pipelines';
  return {
    instance: normalizeInstance(baseUrl),
    kind,
    id,
    project,
    webUrl: `${baseUrl}/${projectWebPath(project)}/-/${plural}/${id}`,
  };
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function boolValue(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function outcome(status: string | null): GitLabWaitResult['outcome'] {
  switch (status) {
    case 'success': return 'success';
    case 'failed': return 'failed';
    case 'canceled':
    case 'cancelled': return 'canceled';
    case 'skipped': return 'skipped';
    case 'manual': return 'manual';
    default: return null;
  }
}

function isTerminal(status: string | null): boolean {
  return status !== null && TERMINAL_STATUSES.has(status);
}

function stateToResult(
  target: GitLabTarget,
  state: GitLabState | null,
  waitStatus: GitLabWaitResult['waitStatus'],
  error?: string,
): GitLabWaitResult {
  if (!state) {
    return {
      waitStatus,
      source: null,
      kind: target.kind,
      id: target.id,
      project: target.project,
      status: null,
      outcome: null,
      url: target.webUrl,
      ...(error ? { error } : {}),
    };
  }
  const { instance: _instance, ...data } = state;
  return { waitStatus, ...data, ...(error ? { error } : {}) };
}

function stateFromEntity(target: GitLabTarget, entity: JsonObject): GitLabState {
  const status = stringValue(entity.status)?.toLowerCase() ?? null;
  const pipeline = entity.pipeline as JsonObject | undefined;
  const state: GitLabState = {
    instance: target.instance,
    source: 'polling',
    kind: target.kind,
    id: numberValue(entity.id) ?? target.id,
    project: target.project,
    status,
    outcome: outcome(status),
    url: stringValue(entity.web_url) ?? target.webUrl,
    receivedAt: Date.now(),
  };
  const optional: Partial<GitLabState> = {
    projectId: numberValue(entity.project_id),
    pipelineId: target.kind === 'pipeline' ? target.id : numberValue(pipeline?.id),
    name: stringValue(entity.name),
    stage: stringValue(entity.stage),
    ref: stringValue(entity.ref),
    sha: stringValue(entity.sha),
    durationSec: numberValue(entity.duration),
    queuedDurationSec: numberValue(entity.queued_duration),
    allowFailure: boolValue(entity.allow_failure),
    failureReason: stringValue(entity.failure_reason),
  };
  Object.assign(
    state,
    Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
  );
  return state;
}

function makeWebhookState(
  base: Pick<GitLabState, 'instance' | 'kind' | 'id' | 'project' | 'url'>,
  values: Partial<GitLabState>,
): GitLabState | null {
  const status = values.status?.toLowerCase() ?? null;
  if (!base.instance || !base.project || !base.id || !status) return null;
  return {
    ...base,
    source: 'webhook',
    ...Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)),
    status,
    outcome: outcome(status),
    receivedAt: Date.now(),
  } as GitLabState;
}

/** Нормализует официальные Pipeline Hook и Job Hook payload'ы GitLab. */
export function parseGitLabWebhook(payload: JsonObject, instanceHeader = ''): GitLabState[] {
  const kind = stringValue(payload.object_kind);
  const project = (payload.project ?? {}) as JsonObject;
  const repository = payload.repository as JsonObject | undefined;
  const projectPath = stringValue(project.path_with_namespace) ?? stringValue(payload.project_name);
  const projectId = numberValue(project.id) ?? numberValue(payload.project_id);
  const projectUrl = stringValue(project.web_url) ?? stringValue(repository?.homepage);

  if (kind === 'pipeline') {
    const attributes = (payload.object_attributes ?? {}) as JsonObject;
    const id = numberValue(attributes.id);
    const url = stringValue(attributes.url);
    const instance = normalizeInstance(instanceHeader || url || projectUrl || '');
    if (!id || !projectPath || !url) return [];

    const pipeline = makeWebhookState(
      { instance, kind: 'pipeline', id, project: projectPath, url },
      {
        projectId,
        pipelineId: id,
        status: stringValue(attributes.status) ?? null,
        name: stringValue(attributes.name),
        ref: stringValue(attributes.ref),
        sha: stringValue(attributes.sha),
        durationSec: numberValue(attributes.duration),
        queuedDurationSec: numberValue(attributes.queued_duration),
      },
    );

    const states: GitLabState[] = pipeline ? [pipeline] : [];
    const builds = Array.isArray(payload.builds) ? payload.builds : [];
    for (const rawBuild of builds) {
      const build = rawBuild as JsonObject;
      const buildId = numberValue(build.id);
      if (!buildId || !projectUrl) continue;
      const state = makeWebhookState(
        {
          instance,
          kind: 'job',
          id: buildId,
          project: projectPath,
          url: `${projectUrl.replace(/\/+$/, '')}/-/jobs/${buildId}`,
        },
        {
          projectId,
          pipelineId: id,
          status: stringValue(build.status) ?? null,
          name: stringValue(build.name),
          stage: stringValue(build.stage),
          durationSec: numberValue(build.duration),
          queuedDurationSec: numberValue(build.queued_duration),
          allowFailure: boolValue(build.allow_failure),
          failureReason: stringValue(build.failure_reason),
          ref: stringValue(attributes.ref),
          sha: stringValue(attributes.sha),
        },
      );
      if (state) states.push(state);
    }
    return states;
  }

  if (kind === 'build') {
    const id = numberValue(payload.build_id);
    const instance = normalizeInstance(instanceHeader || projectUrl || '');
    if (!id || !projectPath || !projectUrl) return [];
    const state = makeWebhookState(
      {
        instance,
        kind: 'job',
        id,
        project: projectPath,
        url: `${projectUrl.replace(/\/+$/, '')}/-/jobs/${id}`,
      },
      {
        projectId,
        pipelineId:
          numberValue(payload.pipeline_id) ??
          numberValue((payload.commit as JsonObject | undefined)?.id),
        status: stringValue(payload.build_status) ?? null,
        name: stringValue(payload.build_name),
        stage: stringValue(payload.build_stage),
        ref: stringValue(payload.ref),
        sha: stringValue(payload.sha),
        durationSec: numberValue(payload.build_duration),
        queuedDurationSec: numberValue(payload.build_queued_duration),
        allowFailure: boolValue(payload.build_allow_failure),
        failureReason: stringValue(payload.build_failure_reason),
      },
    );
    return state ? [state] : [];
  }

  return [];
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve(true);
    }, Math.max(0, ms));
    const abort = () => {
      clearTimeout(timer);
      cleanup();
      resolve(false);
    };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
  });
}

export class GitLabWaitService implements GitLabWaiter {
  private readonly baseUrl: string;
  private readonly waiters = new Set<Waiter>();
  private readonly memory = new Map<string, GitLabState>();

  constructor(
    private readonly gitlab: GitLabConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly db?: Database.Database,
  ) {
    this.baseUrl = normalizeBaseUrl(gitlab.baseUrl);
    if (db) this.migrate();
  }

  isConfigured(): boolean {
    return Boolean(this.gitlab.apiToken.trim() || this.gitlab.webhookToken.trim());
  }

  authenticateWebhook(token: string): boolean {
    const want = this.gitlab.webhookToken;
    return Boolean(
      want &&
      token.length === want.length &&
      crypto.timingSafeEqual(Buffer.from(token), Buffer.from(want)),
    );
  }

  recordWebhook(payload: JsonObject, instanceHeader = ''): GitLabState[] {
    const states = parseGitLabWebhook(payload, instanceHeader);
    for (const state of states) {
      this.remember(state);
      if (!isTerminal(state.status)) continue;
      for (const waiter of [...this.waiters]) {
        if (this.matches(waiter.target, state)) {
          waiter.finish(stateToResult(waiter.target, state, 'completed'));
        }
      }
    }
    return states;
  }

  async wait(
    input: GitLabWaitInput,
    timeoutMs: number,
    outerSignal?: AbortSignal,
  ): Promise<GitLabWaitResult> {
    if (!this.isConfigured()) {
      throw new Error('GitLab не настроен: нужен webhook token и/или API token');
    }
    const target = parseGitLabTarget(input, this.baseUrl);
    const cached = this.find(target);
    if (cached && isTerminal(cached.status)) {
      return stateToResult(target, cached, 'completed');
    }

    const canPoll = Boolean(
      this.gitlab.apiToken.trim() &&
      this.baseUrl &&
      normalizeInstance(this.baseUrl) === target.instance,
    );
    if (!canPoll && !this.gitlab.webhookToken.trim()) {
      throw new Error('для этого GitLab недоступны ни API polling, ни webhook');
    }

    const effectiveTimeoutMs = Math.max(0, Math.min(timeoutMs, GITLAB_WAIT_MAX_MS));
    const deadline = Date.now() + effectiveTimeoutMs;

    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      let settled = false;
      let last = cached;
      let lastError: string | undefined;
      let timer: NodeJS.Timeout;

      const cleanup = () => {
        clearTimeout(timer);
        controller.abort();
        outerSignal?.removeEventListener('abort', abort);
        this.waiters.delete(waiter);
      };
      const finish = (result: GitLabWaitResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const abort = () => {
        finish(stateToResult(target, this.find(target) ?? last, 'interrupted', lastError));
      };
      const waiter: Waiter = { target, finish };

      this.waiters.add(waiter);
      outerSignal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(
        () => finish(stateToResult(target, this.find(target) ?? last, 'timeout', lastError)),
        effectiveTimeoutMs,
      );

      if (outerSignal?.aborted) {
        abort();
        return;
      }

      if (canPoll) {
        void this.poll(
          target,
          deadline,
          controller.signal,
          (state) => {
            last = state;
            lastError = undefined;
            this.remember(state);
            if (isTerminal(state.status)) {
              finish(stateToResult(target, state, 'completed'));
            }
          },
          (error, fatal) => {
            lastError = error.message;
            if (fatal && !this.gitlab.webhookToken.trim()) fail(error);
          },
        );
      }
    });
  }

  private async poll(
    target: GitLabTarget,
    deadline: number,
    signal: AbortSignal,
    onState: (state: GitLabState) => void,
    onError: (error: Error, fatal: boolean) => void,
  ): Promise<void> {
    while (!signal.aborted && Date.now() <= deadline) {
      try {
        const entity = await this.fetchTarget(target, Math.max(1, deadline - Date.now()), signal);
        onState(stateFromEntity(target, entity));
      } catch (error) {
        if (signal.aborted) return;
        const fatal = error instanceof GitLabFatalError;
        onError(error as Error, fatal);
        if (fatal) return;
      }
      const delay = Math.min(
        Math.max(1, this.gitlab.pollIntervalMs),
        Math.max(0, deadline - Date.now()),
      );
      if (!(await abortableDelay(delay, signal))) return;
    }
  }

  private async fetchTarget(
    target: GitLabTarget,
    remainingMs: number,
    outerSignal: AbortSignal,
  ): Promise<JsonObject> {
    const plural = target.kind === 'job' ? 'jobs' : 'pipelines';
    const apiUrl = `${this.baseUrl}/api/v4/projects/${encodeURIComponent(target.project)}/${plural}/${target.id}`;
    const controller = new AbortController();
    const abort = () => controller.abort();
    outerSignal.addEventListener('abort', abort, { once: true });
    const requestTimer = setTimeout(() => controller.abort(), Math.min(30_000, remainingMs));

    try {
      const response = await this.fetchImpl(apiUrl, {
        headers: { 'PRIVATE-TOKEN': this.gitlab.apiToken },
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        throw new GitLabFatalError(`GitLab API: ошибка авторизации (${response.status})`);
      }
      if (response.status === 404) {
        throw new GitLabFatalError(`GitLab ${target.kind} ${target.id} не найден или недоступен`);
      }
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        throw new GitLabFatalError(`GitLab API вернул ${response.status}`);
      }
      if (!response.ok) throw new Error(`GitLab API временно вернул ${response.status}`);
      return (await response.json()) as JsonObject;
    } catch (error) {
      if (error instanceof GitLabFatalError || outerSignal.aborted) throw error;
      if (controller.signal.aborted) throw new Error('GitLab API не ответил за отведённое время');
      throw error;
    } finally {
      clearTimeout(requestTimer);
      outerSignal.removeEventListener('abort', abort);
    }
  }

  private remember(state: GitLabState): void {
    this.memory.set(this.key(state), state);
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT INTO gitlab_ci_events
           (instance, project, kind, target_id, payload, received_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(instance, project, kind, target_id) DO UPDATE SET
           payload = excluded.payload,
           received_at = excluded.received_at`,
      )
      .run(
        state.instance,
        state.project,
        state.kind,
        state.id,
        JSON.stringify(state),
        state.receivedAt,
      );
  }

  private find(target: GitLabTarget): GitLabState | null {
    const inMemory = this.memory.get(this.key(target));
    if (inMemory) return inMemory;
    if (!this.db) return null;
    const row = this.db
      .prepare(
        `SELECT payload FROM gitlab_ci_events
         WHERE instance = ? AND project = ? AND kind = ? AND target_id = ?`,
      )
      .get(target.instance, target.project, target.kind, target.id) as GitLabStateRow | undefined;
    if (!row) return null;
    const state = JSON.parse(row.payload) as GitLabState;
    this.memory.set(this.key(state), state);
    return state;
  }

  private key(value: Pick<GitLabTarget, 'instance' | 'project' | 'kind' | 'id'>): string {
    return `${value.instance}\n${value.project}\n${value.kind}\n${value.id}`;
  }

  private matches(target: GitLabTarget, state: GitLabState): boolean {
    return this.key(target) === this.key(state);
  }

  private migrate(): void {
    this.db!.exec(`
      CREATE TABLE IF NOT EXISTS gitlab_ci_events (
        instance TEXT NOT NULL,
        project TEXT NOT NULL,
        kind TEXT NOT NULL,
        target_id INTEGER NOT NULL,
        payload TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        PRIMARY KEY (instance, project, kind, target_id)
      );
      CREATE INDEX IF NOT EXISTS idx_gitlab_ci_received_at
        ON gitlab_ci_events (received_at);
    `);
    this.db!
      .prepare('DELETE FROM gitlab_ci_events WHERE received_at < ?')
      .run(Date.now() - EVENT_TTL_MS);
  }
}

export function createGitLabWebhookRouter(gitlab: GitLabWaitService): Router {
  const router = Router();

  function authenticate(req: Request, res: Response, next: NextFunction): void {
    if (!gitlab.authenticateWebhook(req.header('x-gitlab-token') ?? '')) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  }

  router.post('/api/gitlab/webhook', authenticate, (req: Request, res: Response) => {
    const states = gitlab.recordWebhook(
      (req.body ?? {}) as JsonObject,
      req.header('x-gitlab-instance') ?? '',
    );
    res.status(202).json({ accepted: states.length, ignored: states.length === 0 });
  });

  return router;
}

class GitLabFatalError extends Error {}
