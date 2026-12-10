import { GitHubWaitService, isGitHubActionsUrl } from './github';

const run = 'https://github.com/octo-org/octo.repo/actions/runs/123';
const job = `${run}/job/456`;
const config = { baseUrl: '', apiToken: '', pollIntervalMs: 1 };

function response(status: string, conclusion: string | null = null) {
  return Response.json({ status, conclusion });
}

describe('GitHub Actions CI wait', () => {
  it.each([
    run,
    `${job}?check_suite_focus=true#step:1:5`,
    'https://github.com/octo-org/octo.repo/runs/123/jobs/456',
    'https://github.example/octo-org/octo.repo/actions/runs/123',
  ])('recognizes %s', (url) => {
    expect(isGitHubActionsUrl(url)).toBe(true);
  });

  it.each([
    'https://github.com/octo-org/octo.repo/actions/runs/0',
    'https://github.com/octo-org/octo.repo/actions/runs/9007199254740992',
    'http://github.com/octo-org/octo.repo/actions/runs/123',
    'https://user@github.com/octo-org/octo.repo/actions/runs/123',
    'https://github.com/octo-org/octo.repo/actions/runs/123/artifacts/456',
    'https://gitlab.com/octo-org/octo.repo/-/jobs/456',
  ])('rejects %s as a GitHub Actions URL', (url) => {
    expect(isGitHubActionsUrl(url)).toBe(false);
  });

  it('polls a public run without auth until it completes', async () => {
    const fetchImpl = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(response('queued'))
      .mockResolvedValueOnce(response('in_progress'))
      .mockResolvedValueOnce(response('completed', 'success'));
    const service = new GitHubWaitService(config, fetchImpl);

    await expect(service.wait(run, 1000)).resolves.toMatchObject({
      waitStatus: 'completed', source: 'polling', kind: 'run', project: 'octo-org/octo.repo',
      id: 123, runId: 123, status: 'completed', conclusion: 'success', outcome: 'success', url: run,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    for (const [url, options] of fetchImpl.mock.calls) {
      expect(url).toBe('https://api.github.com/repos/octo-org/octo.repo/actions/runs/123');
      expect(new Headers(options?.headers).has('Authorization')).toBe(false);
    }
  });

  it.each([
    ['success', 'success'],
    ['failure', 'failed'],
    ['cancelled', 'canceled'],
    ['skipped', 'skipped'],
    ['action_required', 'manual'],
    ['timed_out', 'failed'],
  ])('normalizes a job conclusion of %s to %s', async (conclusion, outcome) => {
    const fetchImpl = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>().mockResolvedValue(response('completed', conclusion));
    const service = new GitHubWaitService({ ...config, apiToken: 'public-token' }, fetchImpl);

    await expect(service.wait(job, 1000)).resolves.toMatchObject({
      waitStatus: 'completed', kind: 'job', id: 456, runId: 123, conclusion, outcome,
    });
    expect(fetchImpl).toHaveBeenCalledWith('https://api.github.com/repos/octo-org/octo.repo/actions/jobs/456',
      expect.objectContaining({ redirect: 'manual' }));
    expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe('Bearer public-token');
  });

  it('returns a manual outcome for a run awaiting approval', async () => {
    const fetchImpl = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>().mockResolvedValue(response('waiting'));
    const service = new GitHubWaitService(config, fetchImpl);

    await expect(service.wait(run, 1000)).resolves.toMatchObject({
      waitStatus: 'completed', outcome: 'manual', status: 'waiting', conclusion: null,
    });
  });

  it('limits Enterprise authentication to the configured origin', async () => {
    const fetchImpl = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>().mockImplementation(async () => response('completed', 'success'));
    const service = new GitHubWaitService({
      ...config, baseUrl: 'https://github.example:8443/', apiToken: 'enterprise-token',
    }, fetchImpl);

    await service.wait('https://github.example:8443/octo-org/octo.repo/runs/123/jobs/456', 1000);
    await service.wait(run, 1000);
    await expect(service.wait(run.replace('github.com', 'github.example'), 1000)).rejects.toThrow('GITHUB_CI_BASE_URL');
    await expect(service.wait(run.replace('github.com', 'unexpected.example'), 1000)).rejects.toThrow('GITHUB_CI_BASE_URL');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://github.example:8443/api/v3/repos/octo-org/octo.repo/actions/jobs/456');
    expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe('Bearer enterprise-token');
    expect(new Headers(fetchImpl.mock.calls[1]?.[1]?.headers).has('Authorization')).toBe(false);
  });

  it('rejects redirects without forwarding the token', async () => {
    const fetchImpl = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>().mockResolvedValue(Response.redirect('https://unexpected.example', 301));
    const service = new GitHubWaitService({ ...config, apiToken: 'public-token' }, fetchImpl);

    await expect(service.wait(run, 1000)).rejects.toThrow(/GitHub API.*301/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[1]?.redirect).toBe('manual');
  });

  it('fails on a missing resource and retries a temporary API error', async () => {
    const fetchImpl = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(response('completed', 'success'));
    const service = new GitHubWaitService(config, fetchImpl);

    await expect(service.wait(job, 1000)).rejects.toThrow(/456.*не найден/);
    await expect(service.wait(run, 1000)).resolves.toMatchObject({ outcome: 'success' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('waits for Retry-After instead of failing on a GitHub API rate limit', async () => {
    jest.useFakeTimers();
    try {
      const fetchImpl = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValueOnce(new Response(null, { status: 403, headers: { 'Retry-After': '2' } }))
        .mockResolvedValueOnce(response('completed', 'success'));
      const waiting = new GitHubWaitService(config, fetchImpl).wait(run, 4000);
      const assertion = waiting.catch((error: Error) => error);
      await jest.advanceTimersByTimeAsync(1999);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(await assertion).toMatchObject({ outcome: 'success' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('backs off for a secondary limit without a Retry-After header', async () => {
    jest.useFakeTimers();
    try {
      const fetchImpl = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValueOnce(Response.json({ message: 'You have exceeded a secondary rate limit.' }, { status: 403 }))
        .mockResolvedValueOnce(response('completed', 'success'));
      const waiting = new GitHubWaitService(config, fetchImpl).wait(run, 65_000);
      const result = waiting.catch((error: Error) => error);
      await jest.advanceTimersByTimeAsync(59_999);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(await result).toMatchObject({ outcome: 'success' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('returns the last status at the deadline and aborts an unfinished request', async () => {
    jest.useFakeTimers();
    try {
      const fetchImpl = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValueOnce(response('in_progress'))
        .mockImplementationOnce(() => new Promise(() => {}));
      const service = new GitHubWaitService(config, fetchImpl);
      const wait = service.wait(run, 30);
      await jest.advanceTimersByTimeAsync(30);
      await expect(wait).resolves.toMatchObject({
        waitStatus: 'timeout', status: 'in_progress', conclusion: null, outcome: null,
      });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(fetchImpl.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('interrupts a request on cancellation and does not start with an already aborted signal', async () => {
    const fetchImpl = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>().mockImplementation(() => new Promise(() => {}));
    const service = new GitHubWaitService(config, fetchImpl);
    const client = new AbortController();
    const wait = service.wait(run, 1000, client.signal);
    client.abort();
    await expect(wait).resolves.toMatchObject({ waitStatus: 'interrupted', status: null, source: null });
    expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await expect(service.wait(run, 1000, client.signal)).resolves.toMatchObject({ waitStatus: 'interrupted' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
