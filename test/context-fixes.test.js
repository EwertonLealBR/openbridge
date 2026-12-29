import { render } from '../bin/statusline.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startProxy } from '../src/proxy.js';
import { createContextTracker } from '../src/context-tracker.js';
import { createModelContextResolver } from '../src/context-resolver.js';
import { generateTabToken, overrideConflictWarning } from '../src/context.js';
import { fetchZenModels, syncProviderCatalog } from '../src/opencode.js';
import { buildStatusLineSettings, contextWindowTip, detectClaudeStatusLine } from '../src/runner.js';

const STATUSLINE = fileURLToPath(new URL('../bin/statusline.js', import.meta.url));

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function request(port, { method = 'GET', path = '/', body = null } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* SSE/text */ }
  return { status: res.status, text, json };
}

function runStatusLine(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [STATUSLINE, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('statusLine timed out')); }, 5000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`statusLine exited ${code}: ${err}`));
      else resolve(out);
    });
    child.stdin.end(input);
  });
}

const openaiHandler = (counter) => (req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    counter.calls += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-fix',
      model: JSON.parse(raw || '{}').model || 'm',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 10 },
    }));
  });
};


test('status line promotes rounded token counts to the next unit', () => {
  assert.equal(render({ used: 999500 }), 'unknown · 1m/unknown');
  assert.equal(render({ used: 999000 }), 'unknown · 999k/unknown');
  assert.equal(render({ used: 999999999 }), 'unknown · 1b/unknown');
  assert.equal(render({ used: 999990000 }), 'unknown · 999.99m/unknown');
});

test('statusLine uses stdin current_usage/total_input_tokens before first turn and catches errors cleanly', async (t) => {
  const token = generateTabToken();
  const server = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      tabId: 'a1b2',
      launchWindowTokens: 200000,
      activeModel: { provider: 'p', modelId: 'm', fullModelId: 'claude-code/p/m', contextLimit: 200000, limitSource: 'live-api', windowMismatch: false },
      usage: { contextUsedTokens: 0, utilizationPct: 0, usageSource: 'none', turnCount: 0 },
    }));
  });
  t.after(() => new Promise((r) => { server.server.closeAllConnections?.(); server.server.close(r); }));
  const url = `http://127.0.0.1:${server.port}/s/${token}`;

  const currentUsage = await runStatusLine(['--url', url, '--tab', 'a1b2'], JSON.stringify({
    model: { id: 'claude-code/p/m' },
    context_window: { current_usage: { input_tokens: 1000, cache_read_input_tokens: 500 } },
  }));
  assert.match(currentUsage.trim(), /^#a1b2 p\/m · 1\.5k\/200k \(0\.8%\) \[live\] \[pre-turn\]$/);

  const totalInput = await runStatusLine(['--url', url, '--tab', 'a1b2'], JSON.stringify({
    model: { id: 'claude-code/p/m' },
    context_window: { total_input_tokens: 2200 },
  }));
  assert.match(totalInput.trim(), /^#a1b2 p\/m · 2\.2k\/200k \(1\.1%\) \[live\] \[pre-turn\]$/);

  const bomInput = await runStatusLine(['--url', url, '--tab', 'a1b2'], `\uFEFF${JSON.stringify({
    model: { id: 'claude-code/p/m' },
    context_window: { current_usage: { input_tokens: 1000 } },
  })}`);
  assert.match(bomInput.trim(), /1\.0k\/200k/);

  const badUrl = await runStatusLine(['--url', 'http://[bad', '--tab', 'x'], '{}');
  assert.equal(badUrl.trim(), 'openbridge context unavailable');
  assert.ok(badUrl.endsWith('\n'));
});

test('status context GET is a pure projection and does not overwrite active model or TTL', async (t) => {
  let now = 1000;
  const tracker = createContextTracker({ now: () => now });
  const token = generateTabToken();
  const upstreamCalls = { calls: 0 };
  const upstream = await listen(openaiHandler(upstreamCalls));
  t.after(() => new Promise((r) => { upstream.server.closeAllConnections?.(); upstream.server.close(r); }));
  const proxy = await startProxy({
    providers: new Map([['p', { baseUrl: `http://127.0.0.1:${upstream.port}/v1`, token: 't', compat: 'openai', integrationID: 'p' }]]),
    defaultRoute: { provider: 'p', modelId: 'm' },
    haikuRoute: { provider: 'p', modelId: 'm' },
    models: [
      { id: 'p/m', provider: 'p', modelId: 'm', name: 'M', context: 100000, contextSource: 'live-api', tools: true },
      { id: 'p/small', provider: 'p', modelId: 'small', name: 'Small', context: 1000, contextSource: 'live-api', tools: true },
    ],
    contextTracker: tracker,
    contextTab: { tabToken: token, launchModel: 'claude-code/p/m', launchWindowTokens: 100000 },
    contextGuard: true,
    contextReserveTokens: 0,
  });
  t.after(() => proxy.close());

  const tabsBefore = tracker.summary().tabCount;
  // Direct projection on a fresh tracker never creates a tab.
  const freshTracker = createContextTracker();
  freshTracker.project(token, { provider: 'p', modelId: 'small', fullModelId: 'claude-code/p/small', contextLimit: 1000, limitSource: 'live-api' });
  assert.equal(freshTracker.summary().tabCount, 0);
  const pre = await request(proxy.port, { path: `/s/${token}/openbridge/context?model=${encodeURIComponent('claude-code/p/small')}` });
  assert.equal(pre.status, 200);
  assert.equal(pre.json.activeModel.contextLimit, 1000);
  assert.equal(tracker.summary().tabCount, tabsBefore, 'projection must not create a tab');

  const msg = await request(proxy.port, {
    method: 'POST',
    path: `/s/${token}/v1/messages`,
    body: {
      model: 'claude-code/p/m', max_tokens: 64,
      tools: [{ name: 'Read', input_schema: { type: 'object' } }],
      messages: [{ role: 'user', content: 'hello' }],
    },
  });
  assert.equal(msg.status, 200, msg.text);
  const before = await request(proxy.port, { path: `/s/${token}/openbridge/context` });
  assert.equal(before.json.activeModel.provider, 'p');
  assert.equal(before.json.activeModel.modelId, 'm');
  assert.equal(before.json.usage.turnCount, 1);
  now += 5000;
  const projected = await request(proxy.port, { path: `/s/${token}/openbridge/context?model=${encodeURIComponent('claude-code/p/small')}` });
  assert.equal(projected.json.activeModel.modelId, 'small');
  const after = await request(proxy.port, { path: `/s/${token}/openbridge/context` });
  assert.equal(after.json.activeModel.modelId, 'm', 'projection query must not mutate activeModel');
  assert.equal(after.json.usage.contextUsedTokens, before.json.usage.contextUsedTokens);
  assert.equal(tracker.summary().tabCount, tabsBefore, 'status queries do not create ephemeral tabs');
});

test('tracker ignores auxiliary requests, tightens reset heuristic, and never creates ephemeral root tabs', () => {
  const tracker = createContextTracker();
  const token = generateTabToken();
  const modelA = { provider: 'p', modelId: 'a', fullModelId: 'claude-code/p/a', contextLimit: 200000, limitSource: 'live-api' };
  const modelB = { provider: 'p', modelId: 'b', fullModelId: 'claude-code/p/b', contextLimit: 100000, limitSource: 'live-api' };
  const launch = { tabToken: token, launchModel: 'claude-code/p/a', launchWindowTokens: 200000, sessionId: 's1' };
  tracker.updateAfterResponse(token, {
    model: modelA, usage: { input_tokens: 500 }, messageCount: 4, sessionId: 's1', launch,
  });
  tracker.updateAfterResponse(token, {
    model: modelB, usage: { input_tokens: 9999 }, messageCount: 1, isConversationTurn: false, sessionId: 's1', launch,
  });
  const afterAux = tracker.getOrCreate(token);
  assert.equal(afterAux.activeModel.modelId, 'a');
  assert.equal(afterAux.usage.turnCount, 1);
  assert.equal(afterAux.usage.contextUsedTokens, 500);

  tracker.updateAfterResponse(token, {
    model: modelA, usage: { input_tokens: 200 }, messageCount: 2, sessionId: 's1', launch,
  });
  const afterSmaller = tracker.getOrCreate(token);
  assert.equal(afterSmaller.byModel['claude-code/p/a'].turnCount, 2, 'a 4 -> 2 drop is not a /clear reset');

  assert.equal(tracker.updateAfterResponse('', { model: modelA, usage: { input_tokens: 1 }, launch }), null);
  assert.equal(tracker.updateAfterResponse(null, { model: modelA, usage: { input_tokens: 1 }, launch }), null);
  assert.equal(tracker.project(null, modelA, launch), null);
  assert.equal(tracker.summary().tabCount, 1, 'root requests without a tab/session token are not tracked');

  let now = 10;
  const capped = createContextTracker({ maxTabs: 2, now: () => now });
  for (const id of ['session:a', 'session:b', 'session:c']) {
    capped.updateAfterResponse(id, { model: modelA, usage: { input_tokens: 1 }, launch: {} });
    now += 1;
  }
  assert.equal(capped.summary().tabCount, 2);
});

test('overflow guard reports effective budget and OPENBRIDGE_CONTEXT_GUARD=0 disables it', async (t) => {
  const calls = { calls: 0 };
  const upstream = await listen(openaiHandler(calls));
  t.after(() => new Promise((r) => { upstream.server.closeAllConnections?.(); upstream.server.close(r); }));
  const providers = new Map([['p', { baseUrl: `http://127.0.0.1:${upstream.port}/v1`, token: 't', compat: 'openai', integrationID: 'p' }]]);
  const models = [{ id: 'p/m', provider: 'p', modelId: 'm', name: 'M', context: 1000, contextSource: 'live-api', tools: true }];
  const body = {
    model: 'claude-code/p/m', max_tokens: 64,
    tools: [{ name: 'Read', input_schema: { type: 'object' } }],
    messages: [{ role: 'user', content: 'x'.repeat(5000) }],
  };
  const guarded = await startProxy({
    providers, defaultRoute: { provider: 'p', modelId: 'm' }, haikuRoute: { provider: 'p', modelId: 'm' }, models,
    contextGuard: true, contextReserveTokens: 200, contextEnv: {},
  });
  t.after(() => guarded.close());
  const blocked = await request(guarded.port, { method: 'POST', path: '/v1/messages', body });
  assert.equal(blocked.status, 400);
  assert.match(blocked.json.error.message, /prompt is too long: \d+ tokens > 800 maximum/);
  assert.equal(calls.calls, 0);

  const unguarded = await startProxy({
    providers, defaultRoute: { provider: 'p', modelId: 'm' }, haikuRoute: { provider: 'p', modelId: 'm' }, models,
    contextGuard: true, contextReserveTokens: 200, contextEnv: { OPENBRIDGE_CONTEXT_GUARD: '0' },
  });
  t.after(() => unguarded.close());
  const passed = await request(unguarded.port, { method: 'POST', path: '/v1/messages', body });
  assert.equal(passed.status, 200, passed.text);
  assert.equal(calls.calls, 1);
});

test('context resolver handles cooldown, stale TTL refresh, single-flight abort, and richer-metadata merge', async () => {
  let now = 0;
  let refreshCalls = 0;
  const base = [{ provider: 'p', modelId: 'm', name: 'Old', context: 1000, contextSource: 'live-api', upstreamContextTokens: 1000 }];
  const resolver = createModelContextResolver({
    models: base,
    now: () => now,
    refreshTtlMs: 100,
    cooldownMs: 1000,
    refreshFn: async () => {
      refreshCalls += 1;
      return [{ id: 'p/m', provider: 'p', modelId: 'm', name: 'Fresh', context: 2000, contextSource: 'live-api' }];
    },
  });
  const first = await resolver.resolve({ provider: 'p', modelId: 'm' });
  assert.equal(first.contextTokens, 1000);
  assert.equal(refreshCalls, 0, 'fresh live entry is not refreshed before TTL');
  now = 150;
  const second = await resolver.resolve({ provider: 'p', modelId: 'm' });
  assert.equal(refreshCalls, 1);
  assert.equal(second.contextTokens, 2000);
  assert.equal(second.source, 'live-api');

  // Richer existing metadata survives a refresh entry that lacks context.
  const preserve = createModelContextResolver({
    models: [{ provider: 'p', modelId: 'keep', name: 'Keep', context: 5000, contextSource: 'live-api', upstreamContextTokens: 5000 }],
    refreshFn: async () => [{ id: 'p/keep', provider: 'p', modelId: 'keep', name: 'Renamed', context: null, contextSource: 'unknown' }],
  });
  const kept = await preserve.resolve({ provider: 'p', modelId: 'keep' });
  assert.equal(kept.contextTokens, 5000);
  assert.equal(kept.source, 'live-api');

  // Config override wins over refreshed upstream metadata and updates conflict state.
  const overridden = createModelContextResolver({
    models: [{ provider: 'p', modelId: 'conf', context: 40000, contextSource: 'config-override', configContext: 40000, upstreamContextTokens: 100000, overrideConflict: true }],
    refreshFn: async () => [{ id: 'p/conf', provider: 'p', modelId: 'conf', context: 120000, contextSource: 'live-api' }],
  });
  const conf = await overridden.resolve({ provider: 'p', modelId: 'conf' });
  assert.equal(conf.contextTokens, 40000);
  assert.equal(conf.source, 'config-override');
  assert.equal(conf.upstreamContextTokens, 120000);
  assert.equal(conf.overrideConflict, true);

  // Cooldown when a refresh returns a non-empty catalog without the requested model.
  let missingCalls = 0;
  const missing = createModelContextResolver({
    models: [],
    now: () => now,
    cooldownMs: 1000,
    refreshFn: async () => {
      missingCalls += 1;
      return [{ id: 'p/other', provider: 'p', modelId: 'other', context: 1234, contextSource: 'live-api' }];
    },
  });
  assert.equal((await missing.resolve({ provider: 'p', modelId: 'absent' })).contextTokens, null);
  assert.equal((await missing.resolve({ provider: 'p', modelId: 'absent' })).contextTokens, null);
  assert.equal(missingCalls, 1);
  assert.equal((await missing.resolve({ provider: 'p', modelId: 'other' })).contextTokens, 1234);

  // Single-flight refresh dedupes concurrent misses for one provider.
  let sharedCalls = 0;
  const shared = createModelContextResolver({
    models: [],
    refreshFn: async () => {
      sharedCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return [
        { id: 'p/a', provider: 'p', modelId: 'a', context: 100, contextSource: 'live-api' },
        { id: 'p/b', provider: 'p', modelId: 'b', context: 200, contextSource: 'live-api' },
      ];
    },
  });
  const [ra, rb] = await Promise.all([
    shared.resolve({ provider: 'p', modelId: 'a' }),
    shared.resolve({ provider: 'p', modelId: 'b' }),
  ]);
  assert.equal(sharedCalls, 1);
  assert.equal(ra.contextTokens, 100);
  assert.equal(rb.contextTokens, 200);

  // Timeout aborts the refresh signal and arms cooldown. Keep a referenced
  // handle alive so Node's event loop cannot exit before the resolver's own
  // unref'd timeout fires in an isolated test process.
  const keepAlive = setTimeout(() => {}, 500);
  try {
    let aborted = false;
    let hangCalls = 0;
    const hanging = createModelContextResolver({
      models: [],
      timeoutMs: 30,
      cooldownMs: 5000,
      refreshFn: ({ signal }) => {
        hangCalls += 1;
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        });
      },
    });
    const timedOut = await hanging.resolve({ provider: 'p', modelId: 'slow' });
    assert.equal(timedOut.contextTokens, null);
    assert.equal(aborted, true);
    await hanging.resolve({ provider: 'p', modelId: 'slow' });
    assert.equal(hangCalls, 1);
  } finally {
    clearTimeout(keepAlive);
  }
});

test('provider metadata pagination/headers and config override precedence with accurate conflict warning', async () => {
  const calls = [];
  const paged = await fetchZenModels({
    baseUrl: 'http://mock/v1',
    token: 'tok',
    providerId: 'p',
    headers: { 'x-tenant': 'acme' },
    fetchImpl: async (url, init) => {
      calls.push({ url, headers: init.headers });
      const second = url.includes('after_id=');
      return {
        ok: true,
        json: async () => (second
          ? { data: [{ id: 'model-b', context_length: 2000, max_output_tokens: 200 }], has_more: false }
          : { data: [{ id: 'model-a', max_context_length: 1000, top_provider: { max_completion_tokens: 100 } }], has_more: true, last_id: 'model-a' }),
      };
    },
  });
  assert.equal(paged.ok, true);
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /\/models$/);
  assert.match(calls[1].url, /after_id=model-a/);
  assert.equal(calls[0].headers['x-tenant'], 'acme');
  assert.deepEqual(paged.models.map((m) => [m.id, m.context, m.outputTokens]), [['model-a', 1000, 100], ['model-b', 2000, 200]]);

  const cacheSynced = await syncProviderCatalog({
    provider: { id: 'p', baseUrl: 'http://unused.invalid/v1', token: 'x', authScheme: 'bearer' },
    discovery: {
      config: { provider: { p: { models: { conf: { limit: { context: 32768 } } } } } },
      modelsCache: { p: { models: { conf: { name: 'Conf', limit: { context: 262144 }, tool_call: true } } } },
    },
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  const confEntry = cacheSynced.models.find((m) => m.modelId === 'conf');
  assert.equal(confEntry.context, 32768);
  assert.equal(confEntry.contextSource, 'config-override');
  assert.equal(confEntry.upstreamContextTokens, 262144);
  assert.equal(confEntry.overrideConflict, true);
  const warning = overrideConflictWarning({ model: 'p/conf', configContext: confEntry.context, upstreamContext: confEntry.upstreamContextTokens });
  assert.match(warning, /is being used/);
  assert.match(warning, /upstream metadata reports 262144 tokens/);

  // A live-service entry without context is enriched from the provider /models endpoint.
  const enriched = await syncProviderCatalog({
    provider: {
      id: 'p', baseUrl: 'http://provider.test/v1', token: 'x', authScheme: 'bearer',
      liveModels: [{ modelId: 'svc', provider: 'p', name: 'Svc', context: null, tools: true }],
    },
    discovery: { config: {}, modelsCache: {} },
    fetchImpl: async (url) => {
      assert.match(url, /provider\.test\/v1\/models$/);
      return { ok: true, json: async () => ({ data: [{ id: 'svc', context_length: 4096, max_output_tokens: 512 }] }) };
    },
  });
  const svc = enriched.models.find((m) => m.modelId === 'svc');
  assert.equal(svc.context, 4096);
  assert.equal(svc.contextSource, 'provider-models');
  assert.equal(svc.upstreamContextTokens, 4096);
});

test('native SSE relay merges non-null usage fields and flushes a trailing event without blank line', async (t) => {
  const upstream = await listen((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":50,"output_tokens":0}}}\n\n');
      res.write('event: message_delta\ndata: {"type":"message_delta","usage":{"input_tokens":null,"cache_read_input_tokens":null,"output_tokens":7}}');
      res.end();
    });
  });
  t.after(() => new Promise((r) => { upstream.server.closeAllConnections?.(); upstream.server.close(r); }));
  const token = generateTabToken();
  const proxy = await startProxy({
    providers: new Map([['p', { baseUrl: `http://127.0.0.1:${upstream.port}`, token: 't', compat: 'anthropic', nativeAnthropic: true, integrationID: 'p' }]]),
    defaultRoute: { provider: 'p', modelId: 'claude-sse' },
    haikuRoute: { provider: 'p', modelId: 'claude-sse' },
    models: [{ id: 'p/claude-sse', provider: 'p', modelId: 'claude-sse', context: 200000, contextSource: 'live-api', tools: true }],
    contextTab: { tabToken: token, launchModel: 'claude-code/p/claude-sse', launchWindowTokens: 200000 },
  });
  t.after(() => proxy.close());
  const msg = await request(proxy.port, {
    method: 'POST',
    path: `/s/${token}/v1/messages`,
    body: {
      model: 'claude-code/p/claude-sse', max_tokens: 64, stream: true,
      tools: [{ name: 'Read', input_schema: { type: 'object' } }],
      messages: [{ role: 'user', content: 'hello sse' }],
    },
  });
  assert.equal(msg.status, 200);
  const ctx = await request(proxy.port, { path: `/s/${token}/openbridge/context` });
  assert.equal(ctx.json.usage.inputTokens, 100);
  assert.equal(ctx.json.usage.cacheReadTokens, 50);
  assert.equal(ctx.json.usage.contextUsedTokens, 150);
  assert.equal(ctx.json.usage.outputTokens, 7);
});

test('project and user statusLine settings are detected; command building strips control characters', () => {
  const root = mkdtempSync(join(tmpdir(), 'ob-ctx-settings-'));
  try {
    const cwd = join(root, 'work');
    const home = join(root, 'home');
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'echo project' } }));
    let state = detectClaudeStatusLine({ cwd, env: {}, homedir: home });
    assert.equal(state.present, true);
    assert.equal(state.source, 'project');

    writeFileSync(join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ statusLine: { type: 'command', command: 'echo local' } }));
    state = detectClaudeStatusLine({ cwd, env: {}, homedir: home });
    assert.equal(state.statusLine.command, 'echo local');

    const noProject = join(root, 'empty');
    mkdirSync(noProject, { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'echo user' } }));
    state = detectClaudeStatusLine({ cwd: noProject, env: {}, homedir: home });
    assert.equal(state.source, 'user');

    const block = buildStatusLineSettings({
      url: 'http://127.0.0.1:1234/s/tab',
      tabId: 'tab',
      timeoutMs: 300,
    });
    assert.equal(block.type, 'command');
    assert.ok(!block.command.includes('\n'));
    assert.match(block.command, /bin[\\/]statusline\.js/);
    assert.match(block.command, /--tab/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('startup tip names both -m and OPENBRIDGE_CONTEXT_OWN_WINDOW when the safe floor is narrower', () => {
  const tip = contextWindowTip({ model: 'p/m', contextTokens: 200000, ownContextTokens: 4194304 });
  assert.match(tip, /200000/);
  assert.match(tip, /4194304/);
  assert.match(tip, /openbridge -m p\/m claude/);
  assert.match(tip, /OPENBRIDGE_CONTEXT_OWN_WINDOW=1/);
  assert.equal(contextWindowTip({ model: 'p/m', contextTokens: 200000, ownContextTokens: 4194304, explicitModel: true }), null);
  assert.equal(contextWindowTip({ model: 'p/m', contextTokens: 200000, ownContextTokens: 4194304, ownWindowMode: true }), null);
  assert.equal(contextWindowTip({ model: 'p/m', contextTokens: 4194304, ownContextTokens: 4194304 }), null);
});
