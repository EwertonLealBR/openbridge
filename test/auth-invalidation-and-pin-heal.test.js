import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startProxy } from '../src/proxy.js';
import { readSessionModel, rememberSessionModel } from '../src/opencode.js';

const startServer = (handler) =>
  new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });

const sendMsg = (port, body) =>
  fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test('auth invalidation is scoped per provider+model and expires after TTL', async (t) => {
  const hits = [];
  let failBadModel = true;
  const upstream = await startServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const payload = JSON.parse(raw);
      hits.push(payload.model);
      if (payload.model === 'm-bad' && failBadModel) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'model revoked' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'c1',
        model: payload.model,
        choices: [{ index: 0, message: { role: 'assistant', content: `ok:${payload.model}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }));
    });
  });

  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-inv-'));
  const proxy = await startProxy({
    providers: new Map([
      ['p1', { id: 'p1', baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, token: 'k', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'p1', modelId: 'm-good' },
    haikuRoute: { provider: 'p1', modelId: 'm-bad' },
    models: [
      { id: 'p1/m-bad', provider: 'p1', modelId: 'm-bad' },
      { id: 'p1/m-good', provider: 'p1', modelId: 'm-good' },
    ],
    authInvalidationTtlMs: 60,
    stateEnv: { XDG_CACHE_HOME: cacheHome },
  });
  t.after(async () => {
    await proxy.close();
    upstream.closeAllConnections?.();
    upstream.close();
    await rm(cacheHome, { recursive: true, force: true });
  });

  // 401 on p1/m-bad fails over to p1/m-good on the same provider.
  const first = await sendMsg(proxy.port, {
    model: 'p1/m-bad',
    stream: false,
    max_tokens: 8,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 't', input_schema: { type: 'object' } }],
  });
  assert.equal(first.status, 200);
  assert.deepEqual(hits, ['m-bad', 'm-good']);

  // While p1/m-bad is cooling down, p1/m-good stays usable on p1.
  const good = await sendMsg(proxy.port, {
    model: 'p1/m-good',
    stream: false,
    max_tokens: 8,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 't', input_schema: { type: 'object' } }],
  });
  assert.equal(good.status, 200);
  assert.equal(hits.at(-1), 'm-good');

  // After TTL expires, p1/m-bad is probed again and recovers.
  await new Promise((r) => setTimeout(r, 90));
  failBadModel = false;
  const recovered = await sendMsg(proxy.port, {
    model: 'p1/m-bad',
    stream: false,
    max_tokens: 8,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 't', input_schema: { type: 'object' } }],
  });
  assert.equal(recovered.status, 200);
  assert.equal(hits.at(-1), 'm-bad');
});

test('background alias failover and lockModel never overwrite an explicit session pin', async (t) => {
  const failing = await startServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'unauthorized' } }));
  });
  const ok = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'ok1',
      model: 'm-fallback',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
  });

  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-pin-heal-'));
  const stateEnv = { XDG_CACHE_HOME: cacheHome };

  // Explicit pin on session s-bg points to p1/m-explicit while a separate
  // background haiku route fails over to p2/m-fallback; the pin stays intact.
  assert.equal(rememberSessionModel({ sessionId: 's-bg', provider: 'p1', modelId: 'm-explicit', env: stateEnv }), true);
  const proxyBg = await startProxy({
    providers: new Map([
      ['p1', { id: 'p1', baseUrl: `http://127.0.0.1:${ok.address().port}/v1`, token: 'ok', compat: 'openai' }],
      ['pbad', { id: 'pbad', baseUrl: `http://127.0.0.1:${failing.address().port}/v1`, token: 'bad', compat: 'openai' }],
      ['p2', { id: 'p2', baseUrl: `http://127.0.0.1:${ok.address().port}/v1`, token: 'ok', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'p2', modelId: 'm-fallback' },
    haikuRoute: { provider: 'pbad', modelId: 'm-haiku-bad' },
    models: [
      { id: 'p1/m-explicit', provider: 'p1', modelId: 'm-explicit' },
      { id: 'pbad/m-haiku-bad', provider: 'pbad', modelId: 'm-haiku-bad' },
      { id: 'p2/m-fallback', provider: 'p2', modelId: 'm-fallback' },
    ],
    stateEnv,
  });
  const bgRes = await sendMsg(proxyBg.port, {
    model: 'pbad/m-haiku-bad',
    stream: false,
    max_tokens: 8,
    metadata: { user_id: 'user_session_s-bg' },
    messages: [{ role: 'user', content: 'summarize' }],
  });
  assert.equal(bgRes.status, 200);
  assert.equal(readSessionModel('s-bg', { env: stateEnv }).model, 'claude-code/p1/m-explicit');

  // Locked session pin must also stay intact across failover.
  assert.equal(rememberSessionModel({ sessionId: 's-lock', provider: 'p1', modelId: 'm-explicit', env: stateEnv }), true);
  const proxyLock = await startProxy({
    providers: new Map([
      ['p1', { id: 'p1', baseUrl: `http://127.0.0.1:${failing.address().port}/v1`, token: 'bad', compat: 'openai' }],
      ['p2', { id: 'p2', baseUrl: `http://127.0.0.1:${ok.address().port}/v1`, token: 'ok', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'p2', modelId: 'm-fallback' },
    models: [
      { id: 'p1/m-explicit', provider: 'p1', modelId: 'm-explicit' },
      { id: 'p2/m-fallback', provider: 'p2', modelId: 'm-fallback' },
    ],
    lockModel: true,
    stateEnv,
  });
  t.after(async () => {
    await proxyBg.close();
    await proxyLock.close();
    failing.closeAllConnections?.();
    ok.closeAllConnections?.();
    failing.close();
    ok.close();
    await rm(cacheHome, { recursive: true, force: true });
  });
  const lockRes = await sendMsg(proxyLock.port, {
    model: 'p1/m-explicit',
    stream: false,
    max_tokens: 8,
    metadata: { user_id: 'user_session_s-lock' },
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 't', input_schema: { type: 'object' } }],
  });
  assert.equal(lockRes.status, 200);
  assert.equal(readSessionModel('s-lock', { env: stateEnv }).model, 'claude-code/p1/m-explicit');
});

test('credential-level 401 mentioning a model name still skips the dead token across models and null TTL keeps default', async (t) => {
  const hits = [];
  const dead = await startServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      hits.push(JSON.parse(raw).model);
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid API key provided for model m-bad' } }));
    });
  });
  const ok = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'ok1',
      model: 'm-backup',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
  });

  const cacheHome = await mkdtemp(join(tmpdir(), 'ob-cred-scope-'));
  const proxy = await startProxy({
    providers: new Map([
      ['p1', { id: 'p1', baseUrl: `http://127.0.0.1:${dead.address().port}/v1`, token: 'dead-shared-key', compat: 'openai' }],
      ['p2', { id: 'p2', baseUrl: `http://127.0.0.1:${ok.address().port}/v1`, token: 'good-key', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'p1', modelId: 'm-other' },
    models: [
      { id: 'p1/m-bad', provider: 'p1', modelId: 'm-bad' },
      { id: 'p1/m-other', provider: 'p1', modelId: 'm-other' },
      { id: 'p2/m-backup', provider: 'p2', modelId: 'm-backup' },
    ],
    authInvalidationTtlMs: null,
    stateEnv: { XDG_CACHE_HOME: cacheHome },
  });
  t.after(async () => {
    await proxy.close();
    dead.closeAllConnections?.();
    ok.closeAllConnections?.();
    dead.close();
    ok.close();
    await rm(cacheHome, { recursive: true, force: true });
  });

  const res = await sendMsg(proxy.port, {
    model: 'p1/m-bad',
    stream: false,
    max_tokens: 8,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 't', input_schema: { type: 'object' } }],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(hits, ['m-bad'], 'dead token must not be retried on p1/m-other even when message mentions model');
});
