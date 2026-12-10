const PUBLIC_WEB_ORIGIN = 'https://github.com';
const PUBLIC_API_ORIGIN = 'https://api.github.com';
const MAX_WAIT_MS = 600_000;
const REQUEST_TIMEOUT_MS = 30_000;

interface GitHubTarget {
  origin: string;
  kind: 'run' | 'job';
  id: number;
  runId: number;
  project: string;
  url: string;
}

export interface GitHubWaitResult {
  waitStatus: 'completed' | 'timeout' | 'interrupted';
  source: 'polling' | null;
  kind: GitHubTarget['kind'];
  id: number;
  runId: number;
  project: string;
  url: string;
  status: string | null;
  conclusion: string | null;
  outcome: 'success' | 'failed' | 'canceled' | 'skipped' | 'manual' | null;
  name?: string;
  ref?: string;
  sha?: string;
  receivedAt?: number;
  error?: string;
}

export interface GitHubWaiter {
  wait(url: string, timeoutMs: number, signal?: AbortSignal): Promise<GitHubWaitResult>;
}

export interface GitHubConfig {
  baseUrl: string;
  apiToken: string;
  pollIntervalMs: number;
}

type GitHubState = Pick<GitHubWaitResult, 'status' | 'conclusion' | 'outcome' | 'name' | 'ref' | 'sha' | 'receivedAt'>;
type GitHubResource = Record<string, unknown>;

class GitHubFatalError extends Error {}
class GitHubTemporaryError extends Error {
  constructor(message: string, readonly delayMs = 0) {
    super(message);
  }
}

function httpsUrl(raw: string): URL | null {
  try {
    const url = new URL(raw.trim());
    return url.protocol === 'https:' && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function parseTarget(raw: string): GitHubTarget | null {
  const url = httpsUrl(raw);
  if (!url) return null;
  const parts = url.pathname.match(/^\/([a-z\d-]+)\/([a-z\d_.-]+)\/(?:actions\/runs\/(\d+)(?:\/job\/(\d+))?|runs\/(\d+)\/jobs\/(\d+))\/?$/i);
  if (!parts) return null;
  const [, owner, repo, canonicalRun, canonicalJob, legacyRun, legacyJob] = parts;
  const runId = Number(canonicalRun ?? legacyRun);
  const job = canonicalJob ?? legacyJob;
  const id = job === undefined ? runId : Number(job);
  if (!Number.isSafeInteger(runId) || runId < 1 || !Number.isSafeInteger(id) || id < 1) return null;
  return {
    origin: url.origin,
    kind: job === undefined ? 'run' : 'job',
    id,
    runId,
    project: `${owner}/${repo}`,
    url: `${url.origin}${url.pathname.replace(/\/$/, '')}`,
  };
}

export function isGitHubActionsUrl(url: string): boolean {
  return parseTarget(url) !== null;
}

function configuredOrigin(baseUrl: string): string | null {
  const url = httpsUrl(baseUrl || PUBLIC_WEB_ORIGIN);
  if (!url || url.search || url.hash || !['', '/api/v3'].includes(url.pathname.replace(/\/+$/, ''))) {
    return null;
  }
  return url.origin;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function terminalOutcome(status: string, conclusion: string | null): GitHubState['outcome'] {
  if (status === 'waiting') return 'manual';
  if (status !== 'completed') return null;
  switch (conclusion) {
    case 'success': return 'success';
    case 'cancelled': return 'canceled';
    case 'neutral':
    case 'skipped': return 'skipped';
    case 'action_required': return 'manual';
    case 'failure':
    case 'startup_failure':
    case 'stale':
    case 'timed_out': return 'failed';
    default: return null;
  }
}

function stateFromResource(target: GitHubTarget, resource: GitHubResource): GitHubState {
  if (typeof resource.id === 'number' && resource.id !== target.id) {
    throw new GitHubFatalError('GitHub API вернул другой run или job');
  }
  if (target.kind === 'job' && typeof resource.run_id === 'number' && resource.run_id !== target.runId) {
    throw new GitHubFatalError(`GitHub job ${target.id} принадлежит другому run`);
  }
  const status = optionalString(resource.status);
  if (!status) throw new GitHubTemporaryError('GitHub API вернул ответ без статуса');
  const conclusion = optionalString(resource.conclusion) ?? null;
  return {
    status,
    conclusion,
    outcome: terminalOutcome(status, conclusion),
    name: optionalString(resource.name),
    ref: optionalString(resource.head_branch),
    sha: optionalString(resource.head_sha),
    receivedAt: Date.now(),
  };
}

function waitBeforePoll(delay: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      resolve();
    };
    const timer = setTimeout(stop, delay);
    signal.addEventListener('abort', stop, { once: true });
  });
}

export class GitHubWaitService implements GitHubWaiter {
  private readonly origin: string | null;

  constructor(
    private readonly config: GitHubConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.origin = configuredOrigin(config.baseUrl.trim());
  }

  async wait(url: string, timeoutMs: number, outerSignal?: AbortSignal): Promise<GitHubWaitResult> {
    const target = parseTarget(url);
    if (!target) throw new Error('нужна HTTPS-ссылка GitHub Actions на run или job');
    const { apiUrl, headers } = this.requestOptions(target);
    const effectiveTimeout = Number.isFinite(timeoutMs) ? Math.max(0, Math.min(timeoutMs, MAX_WAIT_MS)) : MAX_WAIT_MS;
    const deadline = Date.now() + effectiveTimeout;

    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      let last: GitHubState | null = null;
      let lastError: string | undefined;
      const cleanup = () => {
        clearTimeout(timer);
        outerSignal?.removeEventListener('abort', interrupt);
        controller.abort();
      };
      const finish = (waitStatus: GitHubWaitResult['waitStatus']) => {
        const { origin: _origin, ...result } = target;
        cleanup();
        resolve({
          ...result,
          waitStatus,
          source: last ? 'polling' : null,
          status: null,
          conclusion: null,
          outcome: null,
          ...last,
          ...(lastError ? { error: lastError } : {}),
        });
      };
      const interrupt = () => finish('interrupted');
      const timer = setTimeout(() => finish('timeout'), effectiveTimeout);
      outerSignal?.addEventListener('abort', interrupt, { once: true });
      if (outerSignal?.aborted) {
        interrupt();
        return;
      }
      const signal = controller.signal;
      void (async () => {
        const configuredInterval = Number.isFinite(this.config.pollIntervalMs) ? this.config.pollIntervalMs : 12_000;
        while (!signal.aborted && Date.now() < deadline) {
          let delayMs = Math.max(1, configuredInterval);
          try {
            const resource = await this.fetchResource(apiUrl, headers, target, signal);
            if (signal.aborted || Date.now() >= deadline) return;
            last = stateFromResource(target, resource);
            lastError = undefined;
            if (last.status === 'completed' || last.status === 'waiting') {
              finish('completed');
              return;
            }
          } catch (error) {
            if (signal.aborted || Date.now() >= deadline) return;
            if (error instanceof GitHubFatalError) {
              cleanup();
              reject(error);
              return;
            }
            if (error instanceof GitHubTemporaryError) {
              lastError = error.message;
              delayMs = Math.max(delayMs, error.delayMs);
            } else {
              lastError = 'GitHub API недоступен';
            }
          }
          await waitBeforePoll(Math.min(delayMs, Math.max(0, deadline - Date.now())), signal);
        }
      })();
    });
  }

  private requestOptions(target: GitHubTarget): { apiUrl: string; headers: Headers } {
    const isPublic = target.origin === PUBLIC_WEB_ORIGIN;
    const isConfigured = target.origin === this.origin;
    if (!isPublic && !isConfigured) {
      throw new Error('сервер GitHub Actions не совпадает с GITHUB_CI_BASE_URL');
    }
    const token = isConfigured ? this.config.apiToken.trim() : '';
    if (!isPublic && !token) throw new Error('для GitHub Enterprise нужен GITHUB_CI_API_TOKEN');
    const apiBase = isPublic ? PUBLIC_API_ORIGIN : `${target.origin}/api/v3`;
    const resource = target.kind === 'run' ? 'runs' : 'jobs';
    const headers = new Headers({ Accept: 'application/vnd.github+json' });
    if (token) headers.set('Authorization', `Bearer ${token}`);
    return { apiUrl: `${apiBase}/repos/${target.project}/actions/${resource}/${target.id}`, headers };
  }

  private async fetchResource(
    apiUrl: string,
    headers: Headers,
    target: GitHubTarget,
    signal: AbortSignal,
  ): Promise<GitHubResource> {
    const response = await this.fetchImpl(apiUrl, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    if (!response.ok) {
      const retryAfter = response.headers.get('retry-after');
      const quotaExhausted = response.headers.get('x-ratelimit-remaining') === '0';
      let rateLimited = response.status === 429;
      if (response.status === 403 && !retryAfter && !quotaExhausted) {
        const body = (await response.json().catch(() => null)) as { message?: unknown } | null;
        rateLimited = typeof body?.message === 'string' && /rate limit/i.test(body.message);
      } else {
        void response.body?.cancel().catch(() => {});
        rateLimited ||= response.status === 403 && (Boolean(retryAfter) || quotaExhausted);
      }
      if (response.status === 404) {
        throw new GitHubFatalError(`GitHub ${target.kind} ${target.id} не найден или недоступен`);
      }
      if (rateLimited) {
        const resetAtMs = quotaExhausted ? Number(response.headers.get('x-ratelimit-reset')) * 1000 : 0;
        const retryDelayMs = Number(retryAfter) * 1000;
        const delayMs = Math.max(
          Number.isFinite(retryDelayMs) ? retryDelayMs : 0,
          Number.isFinite(resetAtMs) ? resetAtMs - Date.now() : 0,
        );
        throw new GitHubTemporaryError('GitHub API ограничил частоту запросов', delayMs || 60_000);
      }
      if (response.status >= 300 && response.status < 500) {
        throw new GitHubFatalError(`GitHub API вернул HTTP ${response.status}`);
      }
      throw new GitHubTemporaryError(`GitHub API временно вернул HTTP ${response.status}`);
    }
    return (await response.json()) as GitHubResource;
  }
}
