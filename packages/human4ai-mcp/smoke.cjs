'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const net = require('node:net');
const { tmpdir } = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

async function smoke(bin) {
  const home = mkdtempSync(path.join(tmpdir(), 'human4ai-mcp-smoke-'));
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME,
    HUMAN4AI_HOME: home, HUMAN4AI_PORT: String(port),
  };
  const child = spawn(process.execPath, [bin], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const watchdog = setTimeout(() => child.kill(), 20000);
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  async function request(id, method, params = {}) {
    send({ id, method, params });
    const next = await lines.next();
    assert.equal(next.done, false, `Missing response to ${method}`);
    const response = JSON.parse(next.value);
    assert.equal(response.id, id);
    assert.equal(response.error, undefined);
    return response.result;
  }
  try {
    const initialized = await request(1, 'initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'package-smoke', version: '1' },
    });
    assert.equal(initialized.protocolVersion, '2025-06-18');
    send({ method: 'notifications/initialized' });

    const { tools } = await request(2, 'tools/list');
    const names = tools.map(tool => tool.name).sort();
    assert.deepEqual(names, ['alice_say', 'ask_user', 'cancel_ask', 'notify_progress', 'ocr', 'queue_status', 'salute_say', 'stations_list', 'telegram_send', 'voice_say', 'wait_answer', 'wait_ci']);
    const status = await request(3, 'tools/call', { name: 'queue_status', arguments: {} });
    assert.notEqual(status.isError, true);
    console.log('npm MCP tools:', names.join(', '));
    console.log('npm MCP queue_status: success');

    const missingProviders = [
      ['https://gitlab.example/group/repo/-/pipelines/123', /GitLab не настроен/],
      ['https://github.example/group/repo/actions/runs/123', /GITHUB_CI_BASE_URL/],
    ];
    for (const [url, expected] of missingProviders) {
      const result = await request(4, 'tools/call', {
        name: 'wait_ci', arguments: { url, timeout_seconds: 1 },
      });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.content), expected);
    }
    console.log('npm MCP wait_ci: GitLab and GitHub routes reject unconfigured providers locally');
  } finally {
    child.stdin.end();
    child.kill();
    clearTimeout(watchdog);
    spawnSync(process.execPath, [bin, '--stop'], { env, timeout: 8000 });
    rmSync(home, { recursive: true, force: true });
  }
}

const bin = path.resolve(process.argv[2] || path.join(__dirname, 'bin.js'));
smoke(bin).catch(error => { console.error(error.message); process.exitCode = 1; });
