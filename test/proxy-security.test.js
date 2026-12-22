import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startProxy } from '../src/proxy.js';

const startUpstream = () =>
  new Promise((resolve) => {
    let calls = 0;
    const server = http.createServer((req, res) => {
      calls += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'c1',
          model: 'm1',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, getCalls: () => calls }));
  });

const rawRequest = (port, { method = 'POST', path = '/v1/messages', headers = {}, body = '' } = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });

test('local proxy enforces per-session token, Origin, Host, and Content-Type checks', async (t) => {
  const { server, getCalls } = await startUpstream();
  t.after(() => server.close());
  const token = 'a'.repeat(64);
  const proxy = await startProxy({
    providers: new Map([
      ['p1', { id: 'p1', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, token: 'up-key', compat: 'openai' }],
    ]),
    defaultRoute: { provider: 'p1', modelId: 'm1' },
    models: [{ id: 'p1/m1', provider: 'p1', modelId: 'm1' }],
    authToken: token,
  });
  t.after(() => proxy.close());
  const body = JSON.stringify({ model: 'p1/m1', stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] });

  // Missing and wrong tokens rejected with 401 before hitting upstream.
  const noAuth = await rawRequest(proxy.port, { headers: { 'content-type': 'application/json' }, body });
  assert.equal(noAuth.status, 401);
  const badAuth = await rawRequest(proxy.port, {
    headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
    body,
  });
  assert.equal(badAuth.status, 401);
  const badCountAuth = await rawRequest(proxy.port, {
    path: '/v1/messages/count_tokens',
    headers: { 'content-type': 'application/json' },
    body,
  });
  assert.equal(badCountAuth.status, 401);

  // Origin header rejected with 403 (CORS simple-request defense).
  const withOrigin = await rawRequest(proxy.port, {
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, origin: 'https://evil.example' },
    body,
  });
  assert.equal(withOrigin.status, 403);

  // Non-loopback Host header rejected with 403 (DNS rebinding defense).
  const badHost = await rawRequest(proxy.port, {
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, host: 'evil.example:8080' },
    body,
  });
  assert.equal(badHost.status, 403);

  // Non-JSON Content-Type rejected with 415.
  const badType = await rawRequest(proxy.port, {
    headers: { 'content-type': 'text/plain', authorization: `Bearer ${token}` },
    body,
  });
  assert.equal(badType.status, 415);

  assert.equal(getCalls(), 0, 'rejected requests must never reach upstream');

  // /healthz stays unauthenticated for loopback requests without Origin.
  const health = await rawRequest(proxy.port, { method: 'GET', path: '/healthz' });
  assert.equal(health.status, 200);

  // Valid Bearer token and x-api-key succeed.
  const okBearer = await rawRequest(proxy.port, {
    headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` },
    body,
  });
  assert.equal(okBearer.status, 200);
  const okKey = await rawRequest(proxy.port, {
    headers: { 'content-type': 'application/json', 'x-api-key': token },
    body,
  });
  assert.equal(okKey.status, 200);
  const okCount = await rawRequest(proxy.port, {
    path: '/v1/messages/count_tokens',
    headers: { 'content-type': 'application/json', 'x-api-key': token },
    body,
  });
  assert.equal(okCount.status, 200);
  assert.equal(getCalls(), 2);
});
