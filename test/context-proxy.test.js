import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateTabToken } from '../src/context.js';
import { startProxy } from '../src/proxy.js';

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

function openaiHandler(counter) {
  return (req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      counter.calls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-test',
        model: JSON.parse(raw || '{}').model || 'm',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 150, completion_tokens: 20 },
      }));
    });
  };
}

test('scoped proxy routes isolate tabs, serve context metadata, count_tokens, and guard overflow', async (t) => {
  const upstreamCalls = { calls: 0 };
  const upstream = await listen(openaiHandler(upstreamCalls));
  t.after(() => new Promise((r) => { upstream.server.closeAllConnections?.(); upstream.server.close(r); }));
  const token = generateTabToken();
  const token2 = generateTabToken();
  const proxy = await startProxy({
    providers: new Map([['p', { baseUrl: `http://127.0.0.1:${upstream.port}/v1`, token: 't', compat: 'openai', integrationID: 'p' }]]),
    defaultRoute: { provider: 'p', modelId: 'm' },
    haikuRoute: { provider: 'p', modelId: 'm' },
    models: [
      { id: 'p/m', provider: 'p', modelId: 'm', name: 'M', context: 100000, contextSource: 'live-api', tools: true },
      { id: 'p/small', provider: 'p', modelId: 'small', name: 'Small', context: 1000, contextSource: 'live-api', tools: true },
      { id: 'p/unknown', provider: 'p', modelId: 'unknown', name: 'Unknown', tools: true },
    ],
    contextTab: { tabToken: token, launchModel: 'claude-code/p/m', launchWindowTokens: 100000, launchLimitSource: 'live-api', overrideConflict: false },
    contextGuard: true,
    contextReserveTokens: 0,
  });
  t.after(() => proxy.close());

  const bad = await request(proxy.port, { path: '/s/bad/v1/models' });
  assert.equal(bad.status, 400);

  const models = await request(proxy.port, { path: `/s/${token}/v1/models` });
  assert.equal(models.status, 200);
  assert.ok(models.json.data.some((m) => m.id === 'claude-code/p/m'));

  const count = await request(proxy.port, {
    method: 'POST',
    path: `/s/${token}/v1/messages/count_tokens`,
    body: { model: 'claude-code/p/m', messages: [{ role: 'user', content: 'hello' }] },
  });
  assert.equal(count.status, 200);
  assert.ok(Number.isInteger(count.json.input_tokens) && count.json.input_tokens > 0);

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
  assert.equal(upstreamCalls.calls, 1);

  const ctx = await request(proxy.port, { path: `/s/${token}/openbridge/context` });
  assert.equal(ctx.status, 200);
  assert.equal(ctx.json.activeModel.contextLimit, 100000);
  assert.equal(ctx.json.usage.inputTokens, 150);
  assert.equal(ctx.json.usage.outputTokens, 20);
  assert.equal(ctx.json.usage.contextUsedTokens, 150);
  assert.equal(ctx.json.usage.turnCount, 1);

  const projected = await request(proxy.port, { path: `/s/${token}/openbridge/context?model=${encodeURIComponent('claude-code/p/small')}` });
  assert.equal(projected.status, 200);
  assert.equal(projected.json.activeModel.contextLimit, 1000);
  assert.equal(projected.json.activeModel.windowMismatch, true);
  assert.equal(projected.json.usage.utilizationPct, 15);
  assert.equal(projected.json.usage.freeTokens, 850);

  const other = await request(proxy.port, { path: `/s/${token2}/openbridge/context` });
  assert.equal(other.status, 200);
  assert.equal(other.json.usage.turnCount, 0, 'querying another tab creates an empty isolated entry');
  assert.notEqual(other.json.tabId, ctx.json.tabId);

  const overflow = await request(proxy.port, {
    method: 'POST',
    path: `/s/${token}/v1/messages`,
    body: {
      model: 'claude-code/p/small', max_tokens: 64,
      tools: [{ name: 'Read', input_schema: { type: 'object' } }],
      messages: [{ role: 'user', content: 'x'.repeat(5000) }],
    },
  });
  assert.equal(overflow.status, 400);
  assert.match(overflow.json.error.message, /prompt is too long/);
  assert.equal(upstreamCalls.calls, 1, 'overflow guard blocks before upstream dispatch');

  const unknown = await request(proxy.port, {
    method: 'POST',
    path: `/s/${token}/v1/messages`,
    body: {
      model: 'claude-code/p/unknown', max_tokens: 64,
      messages: [{ role: 'user', content: 'hello unknown' }],
    },
  });
  assert.equal(unknown.status, 200, 'unknown limits pass through without a false overflow block');
  assert.equal(upstreamCalls.calls, 2);
});

test('native Anthropic relay captures usage into the scoped context tracker', async (t) => {
  let calls = 0;
  const upstream = await listen((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      calls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'msg_native', type: 'message', role: 'assistant', model: 'claude-native',
        content: [{ type: 'text', text: 'native ok' }],
        stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 77, cache_read_input_tokens: 5, output_tokens: 11 },
      }));
    });
  });
  t.after(() => new Promise((r) => { upstream.server.closeAllConnections?.(); upstream.server.close(r); }));
  const token = generateTabToken();
  const proxy = await startProxy({
    providers: new Map([['p', { baseUrl: `http://127.0.0.1:${upstream.port}`, token: 't', compat: 'anthropic', nativeAnthropic: true, integrationID: 'p' }]]),
    defaultRoute: { provider: 'p', modelId: 'claude-native' },
    haikuRoute: { provider: 'p', modelId: 'claude-native' },
    models: [{ id: 'p/claude-native', provider: 'p', modelId: 'claude-native', context: 200000, contextSource: 'live-api', tools: true }],
    contextTab: { tabToken: token, launchModel: 'claude-code/p/claude-native', launchWindowTokens: 200000 },
  });
  t.after(() => proxy.close());
  const msg = await request(proxy.port, {
    method: 'POST',
    path: `/s/${token}/v1/messages`,
    body: {
      model: 'claude-code/p/claude-native', max_tokens: 64,
      tools: [{ name: 'Read', input_schema: { type: 'object' } }],
      messages: [{ role: 'user', content: 'hello' }],
    },
  });
  assert.equal(msg.status, 200, msg.text);
  assert.equal(calls, 1);
  const ctx = await request(proxy.port, { path: `/s/${token}/openbridge/context` });
  assert.equal(ctx.status, 200);
  assert.equal(ctx.json.usage.inputTokens, 77);
  assert.equal(ctx.json.usage.cacheReadTokens, 5);
  assert.equal(ctx.json.usage.contextUsedTokens, 82);
  assert.equal(ctx.json.usage.outputTokens, 11);
  assert.equal(ctx.json.usage.usageSource, 'upstream');
});

test('statusLine helper renders live, mismatch, unknown, compact-soon, and proxy-down states', async (t) => {
  const calls = [];
  const token = generateTabToken();
  const { server, port } = await listen((req, res) => {
    calls.push(req.url);
    const modelParam = new URL(req.url, 'http://x').searchParams.get('model') || '';
    const body = modelParam.includes('small')
      ? {
          tabId: 'a1b2',
          launchWindowTokens: 4194304,
          activeModel: { provider: 'p', modelId: 'small', fullModelId: 'claude-code/p/small', contextLimit: 200000, limitSource: 'live-api', windowMismatch: true },
          usage: { contextUsedTokens: 180000, utilizationPct: 90 },
        }
      : {
          tabId: 'a1b2',
          launchWindowTokens: 200000,
          activeModel: { provider: 'p', modelId: 'm', fullModelId: 'claude-code/p/m', contextLimit: 200000, limitSource: 'live-api', windowMismatch: false },
          usage: { contextUsedTokens: 1000, utilizationPct: 0.5 },
        };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }));
  const run = (args, input) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [STATUSLINE, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('statusLine helper timed out')); }, 5000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`statusLine exited ${code}: ${err}`));
      else resolve(out.trim());
    });
    child.stdin.end(input);
  });
  const url = `http://127.0.0.1:${port}/s/${token}`;
  const normal = await run(['--url', url, '--tab', 'a1b2'], JSON.stringify({ model: { id: 'claude-code/p/m' }, context_window: { current_usage: { input_tokens: 10 } } }));
  assert.match(normal, /^#a1b2 p\/m · 1\.0k\/200k \(0\.5%\) \[live\]$/);
  const mismatch = await run(['--url', url, '--tab', 'a1b2'], JSON.stringify({ model: { id: 'claude-code/p/small' } }));
  assert.match(mismatch, /180k\/200k \(90\.0%\)/);
  assert.match(mismatch, /≠launch:4\.19m → \/context stale/);
  assert.match(mismatch, /\[compact soon\]/);
  assert.ok(calls.every((u) => u.startsWith(`/s/${token}/openbridge/context`)), calls.join(','));
  assert.ok(calls.some((u) => u.includes('model=claude-code%2Fp%2Fsmall')));

  // Unknown / proxy-down fallback: use a closed port to verify no throw/hang.
  const closed = await listen(() => {});
  await new Promise((r) => closed.server.close(r));
  const fallback = await run(['--url', `http://127.0.0.1:${closed.port}/s/${token}`, '--tab', 'beef', '--timeout', '80'], JSON.stringify({ model: { id: 'custom/new-model' }, context_window: { current_usage: { input_tokens: 1200 } } }));
  assert.match(fallback, /^#beef custom\/new-model · 1\.2k\/unknown$/);
});

test('serve lane responses update the same per-tab tracker with estimated usage', async (t) => {
  const token = generateTabToken();
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'http://serve.test', token: 't', compat: 'openai', integrationID: 'opencode', viaServe: true }]]),
    defaultRoute: { provider: 'opencode', modelId: 'm' },
    haikuRoute: { provider: 'opencode', modelId: 'm' },
    models: [{ id: 'opencode/m', provider: 'opencode', modelId: 'm', context: 128000, contextSource: 'live-api', tools: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: async () => ({ text: 'serve answer', modelId: 'm' }),
    contextTab: { tabToken: token, launchModel: 'claude-code/opencode/m', launchWindowTokens: 128000 },
  });
  t.after(() => proxy.close());
  const msg = await request(proxy.port, {
    method: 'POST',
    path: `/s/${token}/v1/messages`,
    body: {
      model: 'claude-code/opencode/m', max_tokens: 64,
      tools: [{ name: 'Read', input_schema: { type: 'object' } }],
      messages: [{ role: 'user', content: 'hello serve' }],
    },
  });
  assert.equal(msg.status, 200, msg.text);
  const ctx = await request(proxy.port, { path: `/s/${token}/openbridge/context` });
  assert.equal(ctx.status, 200);
  assert.equal(ctx.json.activeModel.contextLimit, 128000);
  assert.ok(ctx.json.usage.contextUsedTokens > 0);
  assert.equal(ctx.json.usage.usageSource, 'estimated');
  assert.equal(ctx.json.usage.turnCount, 1);
});
