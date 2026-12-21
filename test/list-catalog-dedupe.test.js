import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { addFavorite, detectInstallation, listConnectedProviders, syncAllCatalogs } from '../src/opencode.js';
import { startProxy } from '../src/proxy.js';

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL('../bin/cli.js', import.meta.url));

function parseListedModels(stdout) {
  const header = stdout.match(/^Models \((\d+) (?:chat-capable|favorite) across providers\):$/m);
  assert.ok(header, `missing Models header in:\n${stdout}`);
  const lines = stdout.slice(header.index + header[0].length + 1).split(/\r?\n/);
  const rows = [];
  for (const line of lines) {
    if (!line.startsWith('  ')) break;
    rows.push(line.slice(2));
  }
  return { count: Number(header[1]), rows };
}

test('--list count, entries, collision winner, and --favorites match /v1/models', async (t) => {
  const upstreamModels = [
    { id: 'DeepSeek-V4-Flash' },
    { id: 'deepseek-v4-flash' },
    { id: 'alpha-x' },
    { id: 'alpha/alpha-x' },
    { id: 'claude-code/alpha-x' },
    { id: 'unique-model' },
  ];
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: upstreamModels }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const home = await mkdtemp(join(tmpdir(), 'openbridge-list-dedupe-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const binDir = join(home, 'bin');
  const cfgDir = join(home, '.config', 'opencode');
  const dataDir = join(home, '.local', 'share', 'opencode');
  const cacheDir = join(home, '.cache');
  await mkdir(binDir, { recursive: true });
  await mkdir(cfgDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });

  await writeFile(
    join(cfgDir, 'opencode.json'),
    JSON.stringify({
      provider: {
        alpha: {
          npm: '@ai-sdk/openai-compatible',
          options: { baseURL: `http://127.0.0.1:${port}/v1` },
          models: {
            'DeepSeek-V4-Flash': { name: 'DeepSeek Upper' },
            'deepseek-v4-flash': { name: 'DeepSeek Lower' },
            'alpha-x': { name: 'Canonical X' },
            'alpha/alpha-x': { name: 'Doubled X' },
            'claude-code/alpha-x': { name: 'Prefixed X' },
            'unique-model': { name: 'Unique' },
          },
        },
      },
      model: 'alpha/alpha-x',
    }),
    'utf8',
  );
  await writeFile(
    join(dataDir, 'auth.json'),
    JSON.stringify({ alpha: { type: 'api', key: 'test-key-alpha' } }),
    'utf8',
  );

  const env = {
    PATH: binDir,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    LOCALAPPDATA: join(home, 'local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: cacheDir,
    OPENBRIDGE_LIVE_CATALOG: '0',
  };

  assert.ok(addFavorite({ provider: 'alpha', modelId: 'DeepSeek-V4-Flash', env }));

  const install = detectInstallation({ env });
  const connected = listConnectedProviders({ discovery: install.discovery, env }).filter((p) => p.connected);
  const sync = await syncAllCatalogs({ providers: connected, discovery: install.discovery });
  assert.equal(sync.models.length, 6);

  const fetchServed = async (defaultRoute, path = '/v1/models') => {
    const proxy = await startProxy({
      providers: new Map([['alpha', { baseUrl: `http://127.0.0.1:${port}/v1`, token: 'test-key-alpha', compat: 'openai' }]]),
      defaultRoute,
      models: sync.models,
      stateEnv: env,
      warn: () => {},
    });
    try {
      const res = await fetch(`http://127.0.0.1:${proxy.port}${path}`);
      assert.equal(res.status, 200);
      return await res.json();
    } finally {
      proxy.close();
    }
  };

  const fullServed = await fetchServed({ provider: 'alpha', modelId: 'alpha-x' });
  const fullList = await execFileAsync(process.execPath, [CLI, '--list'], { cwd: home, env });
  const parsedFull = parseListedModels(fullList.stdout);
  assert.equal(fullServed.data.length, 3);
  assert.equal(parsedFull.count, fullServed.data.length);
  assert.deepEqual(
    parsedFull.rows.map((r) => r.split(' ')[0]),
    fullServed.data.map((m) => m.id),
  );
  assert.match(parsedFull.rows[0], /^claude-code\/alpha\/alpha-x — Canonical X$/);
  assert.match(fullList.stdout, /\+ alpha \(connected\) — 3 models \(/);
  assert.match(fullList.stderr, /model id collision for claude-code\/alpha\/alpha-x: keeping alpha\/alpha-x/);

  const overrideServed = await fetchServed({ provider: 'alpha', modelId: 'claude-code/alpha-x' });
  const overrideList = await execFileAsync(process.execPath, [CLI, '--list', '--model', 'alpha/claude-code/alpha-x'], { cwd: home, env });
  const parsedOverride = parseListedModels(overrideList.stdout);
  assert.equal(parsedOverride.count, overrideServed.data.length);
  assert.match(parsedOverride.rows[0], /^claude-code\/alpha\/alpha-x — Prefixed X$/);
  assert.match(overrideList.stderr, /keeping alpha\/claude-code\/alpha-x/);

  const favServed = await fetchServed({ provider: 'alpha', modelId: 'alpha-x' }, '/v1/models?favorite=true');
  const favList = await execFileAsync(process.execPath, [CLI, '--list', '--favorites'], { cwd: home, env });
  const parsedFav = parseListedModels(favList.stdout);
  assert.equal(favServed.data.length, 1);
  assert.equal(parsedFav.count, favServed.data.length);
  assert.deepEqual(
    parsedFav.rows.map((r) => r.split(' ')[0]),
    favServed.data.map((m) => m.id),
  );
  assert.match(parsedFav.rows[0], / \[favorite\]$/);
});
