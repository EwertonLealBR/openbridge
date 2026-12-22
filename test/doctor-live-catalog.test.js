// test/doctor-live-catalog.test.js — doctor must hydrate the live OpenCode
// service catalog exactly like --list/launch, and must honor the
// OPENBRIDGE_LIVE_CATALOG / OPENBRIDGE_OFFLINE switches.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  detectInstallation,
  fetchOpencodeServiceCatalog,
  listConnectedProviders,
  mergeDiscoveryAuth,
  resetOpencodeCaches,
} from '../src/opencode.js';
import { assertLaunchModelReadiness, runDoctor } from '../bin/cli.js';

const CLI = fileURLToPath(new URL('../bin/cli.js', import.meta.url));

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const portOf = (server) => server.address().port;

function sendJson(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

/** A local OpenCode service exposing an entitled Go workspace and a Console.
 *  `requests` records every path so tests can prove when it was not contacted. */
async function startLiveService({ models = null } = {}) {
  const requests = [];
  const defaultModels = [
    {
      id: 'big-pickle',
      modelID: 'big-pickle',
      providerID: 'opencode',
      type: 'chat',
      name: 'Big Pickle',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'https://opencode.ai/inference/openai/v1' },
      context: 32768,
      enabled: true,
      status: 'active',
    },
    {
      id: 'glm-5.3',
      modelID: 'glm-5.3',
      providerID: 'opencode-go',
      type: 'chat',
      name: 'GLM 5.3',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'https://opencode.ai/inference/openai/v1' },
      context: 32768,
      enabled: true,
      status: 'active',
    },
    {
      id: 'alpha-1',
      modelID: 'alpha-1',
      providerID: 'console-alpha',
      type: 'chat',
      name: 'Alpha 1',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'https://opencode.ai/inference/custom/conn_alpha' },
      context: 32768,
      enabled: true,
      status: 'active',
    },
  ];
  const server = await startServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/api/info') return sendJson(res, { version: '2.6.3', pid: 4321 });
    if (req.url === '/api/model') {
      return sendJson(res, { data: models || defaultModels });
    }
    if (req.url === '/api/provider') {
      return sendJson(res, {
        data: [
          { id: 'opencode', integrationID: 'opencode', name: 'OpenCode API', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: 'https://opencode.ai/inference/openai/v1' } },
          { id: 'opencode-go', integrationID: 'opencode', name: 'OpenCode Go', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: 'https://opencode.ai/inference/openai/v1' } },
          { id: 'console-alpha', integrationID: 'opencode', name: 'Alpha Console', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: 'https://opencode.ai/inference/custom/conn_alpha' } },
        ],
      });
    }
    if (req.url === '/api/credential') {
      return sendJson(res, {
        data: [{ integrationID: 'opencode', active: true, value: { type: 'oauth', access: 'live-oauth-token' } }],
      });
    }
    res.writeHead(404);
    res.end('not found');
  });
  return { server, requests };
}

/** Isolated HOME/XDG layout pointing the OpenCode service descriptor at the mock. */
async function makeDoctorEnv(t, servicePort) {
  const root = await mkdtemp(join(tmpdir(), 'ob-doctor-live-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const dirs = {
    config: join(root, 'config'),
    data: join(root, 'data'),
    cache: join(root, 'cache'),
    state: join(root, 'state'),
    appData: join(root, 'appdata'),
    localAppData: join(root, 'localappdata'),
  };
  await mkdir(join(home, '.local', 'share', 'opencode'), { recursive: true });
  await mkdir(join(dirs.state, 'opencode'), { recursive: true });
  for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
  await writeFile(
    join(home, '.local', 'share', 'opencode', 'auth.json'),
    JSON.stringify({ opencode: { type: 'api', key: 'auth-json-key' } }),
  );
  if (servicePort !== null) {
    await writeFile(
      join(dirs.state, 'opencode', 'service.json'),
      JSON.stringify({ url: `http://127.0.0.1:${servicePort}`, password: 'pw_test' }),
    );
  }
  const env = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: dirs.config,
    XDG_DATA_HOME: dirs.data,
    XDG_CACHE_HOME: dirs.cache,
    XDG_STATE_HOME: dirs.state,
    APPDATA: dirs.appData,
    LOCALAPPDATA: dirs.localAppData,
    PATH: '',
  };
  return { root, home, env };
}

async function makeFakeOpencode(root) {
  const bin = join(root, 'bin');
  const script = join(root, 'fake-opencode.cjs');
  const log = join(root, 'opencode-args.log');
  await mkdir(bin, { recursive: true });
  await writeFile(log, '');
  await writeFile(script, [
    "const { appendFileSync } = require('node:fs');",
    "appendFileSync(process.env.OPENBRIDGE_TEST_LOG, process.argv.slice(2).join(' ') + '\\n');",
    "if (process.argv[2] === '--version') process.stdout.write('2.6.3\\n');",
    "if (process.argv[2] === 'models') process.stdout.write('opencode/big-pickle\\n');",
  ].join('\n'));
  const shim = join(bin, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  if (process.platform === 'win32') {
    await writeFile(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    await writeFile(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    await chmod(shim, 0o755);
  }
  return { bin, log };
}

const providersCheck = (report) => report.checks.find((c) => c.id === 'providers');

function runCli(env, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('doctor hydrates the live OpenCode catalog so provider checks match --list', async (t) => {
  resetOpencodeCaches();
  t.after(() => resetOpencodeCaches());
  const { server, requests } = await startLiveService();
  t.after(() => server.close());
  const { home, env } = await makeDoctorEnv(t, portOf(server));

  const report = await runDoctor({ env });
  const providers = providersCheck(report);
  assert.ok(providers);
  assert.equal(providers.status, 'PASS');
  assert.match(providers.detail, /; live catalog ok$/);
  assert.doesNotMatch(providers.detail, /0 connected providers/);
  assert.match(providers.detail, /opencode-go/);
  assert.match(providers.detail, /console-alpha/);

  // Independent hydration (same inputs as --list) must agree exactly.
  const install = detectInstallation({ homedir: home, env });
  const catalog = await fetchOpencodeServiceCatalog({
    discovery: install.discovery,
    homedir: home,
    env,
    forceRefresh: true,
    allowSpawn: false,
  });
  assert.equal(catalog.ok, true, JSON.stringify(catalog));
  const hydrated = mergeDiscoveryAuth(install.discovery, catalog.credentials, 'service');
  hydrated.liveCatalog = catalog;
  const expected = listConnectedProviders({ discovery: hydrated, env }).filter((p) => p.connected).map((p) => p.id);
  assert.deepEqual([...expected].sort(), ['console-alpha', 'opencode', 'opencode-go']);
  assert.ok(
    providers.detail.includes(`${expected.length} connected (${expected.join(', ')})`),
    `doctor detail should match listConnectedProviders: ${providers.detail}`,
  );
  assert.ok(requests.length > 0, 'live service was queried');
});

test('doctor honors OPENBRIDGE_LIVE_CATALOG=0 and OPENBRIDGE_OFFLINE=1 without contacting the service', async (t) => {
  resetOpencodeCaches();
  t.after(() => resetOpencodeCaches());
  const { server, requests } = await startLiveService();
  t.after(() => server.close());
  const { env } = await makeDoctorEnv(t, portOf(server));

  const disabled = providersCheck(await runDoctor({ env: { ...env, OPENBRIDGE_LIVE_CATALOG: '0' } }));
  assert.match(disabled.detail, /; live catalog disabled$/);
  assert.match(disabled.detail, /1 connected \(opencode\)/);
  assert.doesNotMatch(disabled.detail, /opencode-go|console-alpha/);

  const before = requests.length;
  const offline = providersCheck(await runDoctor({ env: { ...env, OPENBRIDGE_OFFLINE: '1' } }));
  assert.match(offline.detail, /; offline$/);
  assert.match(offline.detail, /1 connected \(opencode\)/);
  assert.equal(requests.length, before, 'offline mode must not query the live service');
});

test('doctor without a live service stays read-only even when OPENBRIDGE_REFRESH is set', async (t) => {
  resetOpencodeCaches();
  t.after(() => resetOpencodeCaches());
  const { root, env } = await makeDoctorEnv(t, null);
  const fake = await makeFakeOpencode(root);
  const doctorEnv = {
    ...env,
    PATH: fake.bin,
    PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
    OPENBRIDGE_REFRESH: '1',
    OPENBRIDGE_TEST_LOG: fake.log,
  };

  const report = await runDoctor({ env: doctorEnv });
  const providers = providersCheck(report);
  const calls = await readFile(fake.log, 'utf8');
  assert.equal(providers.status, 'WARN');
  assert.match(providers.detail, /model readiness not verified/);
  assert.match(providers.hint, /doctor --probe/);
  assert.doesNotMatch(calls, /models/);
  assert.doesNotMatch(calls, /serve|refresh/i);
});

test('doctor --probe honors OPENBRIDGE_SYNC_TIMEOUT_MS for provider checks', async (t) => {
  resetOpencodeCaches();
  t.after(() => resetOpencodeCaches());
  let modelRequests = 0;
  const server = await startServer((req) => {
    if (String(req.url || '').endsWith('/models')) modelRequests += 1;
    // Keep the request open so the configured AbortController timeout is the
    // only completion path.
  });
  t.after(() => server.close());
  const { env } = await makeDoctorEnv(t, null);
  const probeEnv = {
    ...env,
    OPENBRIDGE_LIVE_CATALOG: '0',
    OPENBRIDGE_UPSTREAM_URL: `http://127.0.0.1:${portOf(server)}/v1`,
    OPENBRIDGE_SYNC_TIMEOUT_MS: '25',
  };
  const started = Date.now();
  const report = await runDoctor({ env: probeEnv, probe: true });
  const elapsed = Date.now() - started;
  const providers = providersCheck(report);
  assert.ok(modelRequests > 0, 'probe should query the provider model endpoint');
  assert.match(providers.detail, /probe failed for opencode/);
  assert.ok(elapsed < 1000, `configured probe timeout should bound the check (elapsed ${elapsed}ms)`);
});

test('--list uses the redirected HOME/XDG service descriptor for live discovery', async (t) => {
  resetOpencodeCaches();
  t.after(() => resetOpencodeCaches());
  const { server } = await startLiveService();
  t.after(() => server.close());
  const { env } = await makeDoctorEnv(t, portOf(server));

  const result = await runCli({ ...env, OPENBRIDGE_SYNC_TIMEOUT_MS: '50' }, '--list');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /live service:/);
  assert.match(result.stdout, /opencode-go/);
  assert.match(result.stdout, /Default route: claude-code\//);
});

test('doctor reports the same no-agent-model readiness failure as launch', async (t) => {
  resetOpencodeCaches();
  t.after(() => resetOpencodeCaches());
  const { server } = await startLiveService({
    models: [{
      id: 'starcoder-completion',
      modelID: 'starcoder-completion',
      providerID: 'opencode',
      type: 'chat',
      name: 'StarCoder completion',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'https://opencode.ai/inference/openai/v1' },
      context: 32768,
      enabled: true,
      status: 'active',
    }],
  });
  t.after(() => server.close());
  const { env } = await makeDoctorEnv(t, portOf(server));

  const report = await runDoctor({ env });
  const providers = providersCheck(report);
  assert.equal(report.ok, false);
  assert.equal(providers.status, 'FAIL');
  assert.match(providers.detail, /NO_AGENT_MODEL/);
  assert.match(providers.detail, /No agent-capable model found/);
  assert.throws(
    () => assertLaunchModelReadiness({
      flags: { model: null, haikuModel: null, provider: null },
      models: [{ provider: 'opencode', modelId: 'starcoder-completion', tools: true }],
      providerIds: ['opencode'],
      initial: null,
    }),
    (err) => err?.code === 'NO_AGENT_MODEL',
  );
});

test('fetchOpencodeServiceCatalog rejects empty and malformed catalogs without caching them', async (t) => {
  resetOpencodeCaches();
  t.after(() => resetOpencodeCaches());
  let modelCalls = 0;
  let modelPayload = { data: [] };
  const server = await startServer((req, res) => {
    if (req.url === '/api/info') return sendJson(res, { version: '2.6.3', pid: 4321 });
    if (req.url === '/api/model') {
      modelCalls += 1;
      return sendJson(res, modelPayload);
    }
    if (req.url === '/api/provider') return sendJson(res, { data: [] });
    if (req.url === '/api/credential') return sendJson(res, { data: [] });
    res.writeHead(404);
    res.end('not found');
  });
  t.after(() => server.close());
  const { home, env } = await makeDoctorEnv(t, portOf(server));

  for (const [payload, expectedReason] of [
    [{ data: [] }, 'empty-catalog'],
    [{}, 'empty-catalog'],
    [{ data: [{ id: 'disabled-only', providerID: 'opencode', type: 'chat', enabled: false }] }, 'empty-catalog'],
    ['malformed', 'model-api-failed'],
  ]) {
    modelPayload = payload;
    const before = modelCalls;
    const res = await fetchOpencodeServiceCatalog({ homedir: home, env, allowSpawn: false });
    assert.equal(res.ok, false, JSON.stringify({ payload, res }));
    assert.equal(res.reason, expectedReason);
    assert.deepEqual(res.models, []);
    assert.deepEqual(res.providers, []);
    assert.equal(modelCalls, before + 1);
  }

  modelPayload = {
    data: [{
      id: 'big-pickle',
      modelID: 'big-pickle',
      providerID: 'opencode',
      type: 'chat',
      name: 'Big Pickle',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'https://opencode.ai/inference/openai/v1' },
      enabled: true,
      status: 'active',
    }],
  };
  const recovered = await fetchOpencodeServiceCatalog({ homedir: home, env, allowSpawn: false });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.cached, undefined);
  assert.equal(recovered.models.length, 1);

  const cached = await fetchOpencodeServiceCatalog({
    homedir: home,
    env,
    allowSpawn: false,
    fetchImpl: async () => { throw new Error('healthy catalog should be cached'); },
  });
  assert.equal(cached.ok, true);
  assert.equal(cached.cached, true);
  assert.equal(cached.models.length, 1);
});

test('doctor falls back without poisoning the cache when /api/model returns an empty catalog', async (t) => {
  resetOpencodeCaches();
  t.after(() => resetOpencodeCaches());
  let modelCalls = 0;
  const server = await startServer((req, res) => {
    if (req.url === '/api/info') return sendJson(res, { version: '2.6.3', pid: 4321 });
    if (req.url === '/api/model') {
      modelCalls += 1;
      return sendJson(res, { data: [] });
    }
    if (req.url === '/api/provider') return sendJson(res, { data: [] });
    if (req.url === '/api/credential') return sendJson(res, { data: [] });
    res.writeHead(404);
    res.end('not found');
  });
  t.after(() => server.close());
  const { home, env } = await makeDoctorEnv(t, portOf(server));

  const providers = providersCheck(await runDoctor({ env }));
  assert.match(providers.detail, /; live catalog unavailable \(empty-catalog\)$/);
  assert.match(providers.detail, /1 connected \(opencode\)/);
  assert.equal(modelCalls, 1);

  const retry = await fetchOpencodeServiceCatalog({ homedir: home, env, allowSpawn: false });
  assert.equal(retry.ok, false);
  assert.equal(retry.reason, 'empty-catalog');
  assert.equal(modelCalls, 2);
});
