import Database from 'better-sqlite3';
import express from 'express';
import {
  GitLabConfig,
  GitLabWaitService,
  createGitLabWebhookRouter,
  parseGitLabTarget,
} from './gitlab';

const BASE_URL = 'https://gitlab.example.com';
const WEBHOOK_TOKEN = 'webhook-secret';
const PIPELINE_URL = `${BASE_URL}/team/service/-/pipelines/321`;
const JOB_URL = `${BASE_URL}/team/service/-/jobs/654`;

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function config(patch: Partial<GitLabConfig> = {}): GitLabConfig {
  return {
    baseUrl: BASE_URL,
    apiToken: '',
    webhookToken: WEBHOOK_TOKEN,
    pollIntervalMs: 1,
    ...patch,
  };
}

function pipeline(status: string) {
  return {
    object_kind: 'pipeline',
    object_attributes: {
      id: 321,
      status,
      ref: 'main',
      sha: 'abc123',
      duration: status === 'success' ? 42 : null,
      url: PIPELINE_URL,
    },
    project: {
      id: 77,
      path_with_namespace: 'team/service',
      web_url: `${BASE_URL}/team/service`,
    },
    builds: [] as Array<Record<string, unknown>>,
  };
}

function job(status: string) {
  return {
    object_kind: 'build',
    build_id: 654,
    build_name: 'test',
    build_stage: 'verify',
    build_status: status,
    build_failure_reason: status === 'failed' ? 'script_failure' : 'unknown_failure',
    build_allow_failure: false,
    pipeline_id: 321,
    ref: 'main',
    sha: 'abc123',
    project: {
      id: 77,
      path_with_namespace: 'team/service',
      web_url: `${BASE_URL}/team/service`,
    },
  };
}

describe('GitLabWaitService', () => {
  it('разбирает URL pipeline и project + job_id', () => {
    expect(parseGitLabTarget({ url: PIPELINE_URL }, BASE_URL)).toEqual({
      instance: BASE_URL,
      kind: 'pipeline',
      id: 321,
      project: 'team/service',
      webUrl: PIPELINE_URL,
    });
    expect(parseGitLabTarget({ project: 'team/service', jobId: 654 }, BASE_URL)).toEqual({
      instance: BASE_URL,
      kind: 'job',
      id: 654,
      project: 'team/service',
      webUrl: JOB_URL,
    });
  });

  it('webhook будит один ожидающий вызов без API polling', async () => {
    const fetchMock = jest.fn();
    const gitlab = new GitLabWaitService(config(), fetchMock as typeof fetch);
    gitlab.recordWebhook(pipeline('running'), BASE_URL);
    const waiting = gitlab.wait({ url: PIPELINE_URL }, 1_000);

    setTimeout(() => gitlab.recordWebhook(pipeline('success'), BASE_URL), 10);

    await expect(waiting).resolves.toMatchObject({
      waitStatus: 'completed',
      source: 'webhook',
      status: 'success',
      outcome: 'success',
      projectId: 77,
      pipelineId: 321,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('стандартный webhook без X-GitLab-Instance будит ожидание', async () => {
    const gitlab = new GitLabWaitService(config());
    const waiting = gitlab.wait({ url: PIPELINE_URL }, 150);
    gitlab.recordWebhook(pipeline('success'));
    await expect(waiting).resolves.toMatchObject({ waitStatus: 'completed', source: 'webhook' });
  });

  it('сохраняет более позднее состояние при изменённом порядке webhook', async () => {
    const gitlab = new GitLabWaitService(config());
    gitlab.recordWebhook({ ...job('success'), build_status_changed_at: '2026-12-10T10:30:00Z' });
    gitlab.recordWebhook({ ...job('failed'), build_status_changed_at: '2026-12-10T10:25:00Z' });
    gitlab.recordWebhook(job('running'));
    await expect(gitlab.wait({ url: JOB_URL }, 150)).resolves.toMatchObject({
      waitStatus: 'completed',
      status: 'success',
    });
  });

  it('игнорирует webhook с URL проекта другого инстанса', () => {
    const gitlab = new GitLabWaitService(config());
    const foreign = pipeline('failed');
    foreign.object_attributes.url = 'https://other.example/team/service/-/pipelines/321';
    foreign.project.web_url = 'https://other.example/team/service';
    expect(gitlab.recordWebhook(foreign, BASE_URL)).toEqual([]);
  });

  it('авторизация webhook отклоняет значение другой длины в байтах', () => {
    const gitlab = new GitLabWaitService(config({ webhookToken: 'aa' }));
    expect(gitlab.authenticateWebhook('яя')).toBe(false);
  });

  it('проверяет текущее состояние по API после сохранённого terminal webhook', async () => {
    const fetchMock = jest.fn(async () => response({ id: 321, status: 'canceled' }));
    const gitlab = new GitLabWaitService(config({ apiToken: 'api' }), fetchMock as typeof fetch);
    gitlab.recordWebhook(pipeline('success'), BASE_URL);
    await expect(gitlab.wait({ url: PIPELINE_URL }, 150)).resolves.toMatchObject({
      status: 'canceled',
      source: 'polling',
    });
  });

  it('не отправляет токен API по redirect', async () => {
    const fetchMock = jest.fn(async () => response({}, 302));
    const gitlab = new GitLabWaitService(config({ apiToken: 'api', webhookToken: '' }), fetchMock as typeof fetch);
    await expect(gitlab.wait({ url: PIPELINE_URL }, 150)).rejects.toThrow('перенаправил');
    expect(fetchMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ redirect: 'manual' }));
  });

  it('API polling работает независимо от webhook', async () => {
    const statuses = ['pending', 'running', 'success'];
    const calls: Array<{ url: string; token: string | null }> = [];
    const fetchMock = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        token: new Headers(init?.headers).get('private-token'),
      });
      const status = statuses.shift()!;
      return response({
        id: 321,
        project_id: 77,
        status,
        ref: 'main',
        sha: 'abc123',
        web_url: PIPELINE_URL,
      });
    });
    const gitlab = new GitLabWaitService(
      config({ apiToken: 'api-secret', webhookToken: '' }),
      fetchMock as typeof fetch,
    );

    const result = await gitlab.wait({ url: PIPELINE_URL }, 1_000);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(calls[0]).toEqual({
      url: `${BASE_URL}/api/v4/projects/team%2Fservice/pipelines/321`,
      token: 'api-secret',
    });
    expect(result).toMatchObject({
      waitStatus: 'completed',
      source: 'polling',
      status: 'success',
    });
  });

  it('при недоступном API продолжает ждать webhook', async () => {
    const fetchMock = jest.fn(async () => {
      throw new Error('network unreachable');
    });
    const gitlab = new GitLabWaitService(
      config({ apiToken: 'api-secret', webhookToken: WEBHOOK_TOKEN, pollIntervalMs: 50 }),
      fetchMock as typeof fetch,
    );
    const waiting = gitlab.wait({ url: PIPELINE_URL }, 1_000);

    setTimeout(() => gitlab.recordWebhook(pipeline('success'), BASE_URL), 10);

    await expect(waiting).resolves.toMatchObject({
      waitStatus: 'completed',
      source: 'webhook',
      status: 'success',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('возвращает уже полученный webhook и хранит его в SQLite', async () => {
    const db = new Database(':memory:');
    new GitLabWaitService(config(), fetch, db).recordWebhook(pipeline('failed'), BASE_URL);
    const restarted = new GitLabWaitService(config(), fetch, db);

    await expect(restarted.wait({ url: PIPELINE_URL }, 1_000)).resolves.toMatchObject({
      waitStatus: 'completed',
      source: 'webhook',
      status: 'failed',
    });
  });

  it('нормализует Job Hook с причиной падения', async () => {
    const gitlab = new GitLabWaitService(config());
    gitlab.recordWebhook(job('failed'), BASE_URL);

    await expect(gitlab.wait({ url: JOB_URL }, 1_000)).resolves.toMatchObject({
      waitStatus: 'completed',
      kind: 'job',
      id: 654,
      status: 'failed',
      name: 'test',
      stage: 'verify',
      failureReason: 'script_failure',
      pipelineId: 321,
    });
  });

  it('сохраняет build из Pipeline Hook для ожидания job', async () => {
    const gitlab = new GitLabWaitService(config());
    const payload = pipeline('running');
    payload.builds.push({
      id: 654,
      name: 'test',
      stage: 'verify',
      status: 'success',
      duration: 10,
      queued_duration: 2,
      allow_failure: false,
      failure_reason: null,
    });
    gitlab.recordWebhook(payload, BASE_URL);

    await expect(gitlab.wait({ url: JOB_URL }, 1_000)).resolves.toMatchObject({
      waitStatus: 'completed',
      source: 'webhook',
      status: 'success',
      durationSec: 10,
    });
  });

  it('возвращает timeout с последним промежуточным статусом', async () => {
    const gitlab = new GitLabWaitService(config());
    gitlab.recordWebhook(pipeline('running'), BASE_URL);

    await expect(gitlab.wait({ url: PIPELINE_URL }, 20)).resolves.toMatchObject({
      waitStatus: 'timeout',
      source: 'webhook',
      status: 'running',
    });
  });

  it('останавливает оба режима при прерывании MCP-вызова', async () => {
    const fetchMock = jest.fn(async () => response({ id: 321, status: 'running' }));
    const gitlab = new GitLabWaitService(
      config({ apiToken: 'api-secret', pollIntervalMs: 100 }),
      fetchMock as typeof fetch,
    );
    const controller = new AbortController();
    const waiting = gitlab.wait({ url: PIPELINE_URL }, 1_000, controller.signal);
    setTimeout(() => controller.abort(), 10);

    await expect(waiting).resolves.toMatchObject({ waitStatus: 'interrupted' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('GitLab webhook endpoint', () => {
  it('проверяет секрет и принимает Pipeline Hook', async () => {
    const app = express();
    app.use(express.json());
    app.use(createGitLabWebhookRouter(new GitLabWaitService(config())));
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const unauthorized = await fetch(`http://127.0.0.1:${port}/api/gitlab/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(pipeline('running')),
      });
      expect(unauthorized.status).toBe(401);

      const accepted = await fetch(`http://127.0.0.1:${port}/api/gitlab/webhook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-gitlab-token': WEBHOOK_TOKEN,
          'x-gitlab-instance': BASE_URL,
        },
        body: JSON.stringify(pipeline('running')),
      });
      expect(accepted.status).toBe(202);
      await expect(accepted.json()).resolves.toEqual({ accepted: 1, ignored: false });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
