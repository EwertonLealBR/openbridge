import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serveChat } from '../src/opencode.js';

const SESSION_BODY = { messages: [{ role: 'user', content: 'hi' }] };
const jsonReply = (payload, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

test('serveChat: message-list 401/403/404 fails immediately with SERVE_POLL_FAILED', async () => {
  for (const status of [401, 403, 404]) {
    let listCalls = 0;
    let deleted = false;
    const fetchImpl = async (url, init = {}) => {
      const path = new URL(url).pathname;
      const method = init.method || 'GET';
      if (path === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_4xx' } });
      if (path.endsWith('/message')) {
        listCalls += 1;
        return jsonReply({ error: { message: `http ${status}` } }, status);
      }
      if (method === 'DELETE') {
        deleted = true;
        return jsonReply({});
      }
      return jsonReply({});
    };
    await assert.rejects(
      serveChat({
        server: { url: 'http://serve.test', password: 'pw' },
        modelId: 'm',
        body: SESSION_BODY,
        fetchImpl,
        pollMs: 1,
        timeoutMs: 2000,
      }),
      (err) => {
        assert.equal(err.code, 'SERVE_POLL_FAILED');
        assert.equal(err.errorStatus, status);
        assert.match(err.message, new RegExp(`HTTP ${status}`));
        return true;
      },
    );
    assert.equal(listCalls, 1, `status ${status} should fail on first poll`);
    assert.equal(deleted, true, `status ${status} should clean up session`);
  }
});

test('serveChat: persistent message-list 5xx fails with SERVE_POLL_FAILED after 3 attempts', async () => {
  let listCalls = 0;
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const method = init.method || 'GET';
    if (path === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_5xx' } });
    if (path.endsWith('/message')) {
      listCalls += 1;
      return jsonReply({ error: { message: 'backend down' } }, 503);
    }
    return jsonReply({});
  };
  await assert.rejects(
    serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'm',
      body: SESSION_BODY,
      fetchImpl,
      pollMs: 1,
      timeoutMs: 2000,
    }),
    (err) => {
      assert.equal(err.code, 'SERVE_POLL_FAILED');
      assert.equal(err.errorStatus, 503);
      return true;
    },
  );
  assert.equal(listCalls, 3);
});

test('serveChat: bridge-arrival message poll rejects non-OK and non-JSON responses with SERVE_POLL_FAILED', async () => {
  for (const [label, reply] of [
    ['HTTP 500', () => jsonReply({ error: 'boom' }, 500)],
    ['non-JSON 200', () => new Response('<html>oops</html>', { status: 200, headers: { 'content-type': 'text/html' } })],
  ]) {
    let detached = false;
    const toolBridge = {
      registerSession(_id, { onToolCall }) {
        queueMicrotask(() => onToolCall({ id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }));
        return () => { detached = true; };
      },
    };
    const fetchImpl = async (url, init = {}) => {
      const path = new URL(url).pathname;
      const method = init.method || 'GET';
      if (path === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_bridge_err' } });
      if (path.endsWith('/message')) return reply();
      return jsonReply({});
    };
    await assert.rejects(
      serveChat({
        server: { url: 'http://serve.test', password: 'pw' },
        modelId: 'm',
        body: { ...SESSION_BODY, tools: [{ name: 'Bash', input_schema: { type: 'object' } }] },
        fetchImpl,
        toolBridge,
        pollMs: 10,
        timeoutMs: 2000,
      }),
      (err) => err.code === 'SERVE_POLL_FAILED',
      label,
    );
    assert.equal(detached, true, `${label} should detach bridge session`);
  }
});

test('serveChat: logs diagnostic and records modelMismatch when server reports a different model', async () => {
  const logs = [];
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const method = init.method || 'GET';
    if (path === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_mismatch' } });
    if (path.endsWith('/permission')) return jsonReply({ data: [] });
    if (path.endsWith('/message')) {
      return jsonReply({
        data: [
          { type: 'assistant', id: 'msg1', time: { created: 1 }, model: { id: 'other-model' }, content: [{ type: 'text', text: 'hello' }] },
          { type: 'idle', id: 'idle1', time: { created: 2 }, outcome: 'succeeded' },
        ],
      });
    }
    return jsonReply({});
  };
  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    providerID: 'opencode',
    modelId: 'requested-model',
    body: SESSION_BODY,
    fetchImpl,
    pollMs: 1,
    timeoutMs: 2000,
    log: (m) => logs.push(m),
  });
  assert.equal(answer.modelId, 'other-model');
  assert.deepEqual(answer.modelMismatch, { requested: 'requested-model', served: 'other-model' });
  assert.equal(logs.filter((l) => /model mismatch/.test(l)).length, 1, 'logs mismatch warning once');
});
