import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { parseServeToolCalls } from '../src/opencode.js';

import {
  DEFAULT_PENDING_TIMEOUT_MS,
  MAX_RPC_BODY_BYTES,
  createServeToolBridge,
} from '../src/serve-tool-bridge.js';

const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

function initializeBody(totalBytes) {
  const base = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', padding: '' } };
  const overhead = Buffer.byteLength(JSON.stringify(base));
  base.params.padding = 'x'.repeat(totalBytes - overhead);
  const body = JSON.stringify(base);
  assert.equal(Buffer.byteLength(body), totalBytes);
  return body;
}

function rawPost(url, body) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome) => {
      if (!settled) {
        settled = true;
        resolve(outcome);
      }
    };
    const req = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => finish({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', () => finish({ status: res.statusCode, body: '' }));
    });
    req.on('error', (err) => finish({ status: null, error: err.code || err.message }));
    req.end(body);
  });
}

const post = (url, body) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body,
  });

test('serve tool bridge negotiates only its supported protocol', async (t) => {
  const bridge = createServeToolBridge();
  const url = await bridge.ensureStarted();
  t.after(() => bridge.close());
  const rpc = (value) => post(url, JSON.stringify(value));
  for (const version of ['2025-11-25', '2099-01-01']) {
    const response = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: version } });
    assert.equal((await response.json()).result.protocolVersion, '2025-11-25');
  }
});

test('serve tool bridge rejects batches without dispatch', async (t) => {
  const bridge = createServeToolBridge({ pendingTimeoutMs: 100 });
  const url = await bridge.ensureStarted();
  t.after(() => bridge.close());
  const calls = [];
  bridge.registerSession('s', { tools: [{ name: 'Bash' }], onToolCall: (call) => calls.push(call) });
  const rpc = (value) => post(url, JSON.stringify(value));
  for (const batch of [[], [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'Bash', arguments: {}, _meta: { 'ai.opencode/sessionID': 's' } } }]]) {
    const response = await rpc(batch);
    assert.equal((await response.json()).error.code, -32600);
  }
  assert.deepEqual(calls, []);
  const after = await rpc({ jsonrpc: '2.0', id: 3, method: 'ping' });
  assert.deepEqual((await after.json()).result, {});
});

test('serve tool bridge rejects invalid arguments without dispatch and accepts JSON objects', async (t) => {
  const bridge = createServeToolBridge({ pendingTimeoutMs: 100 });
  const url = await bridge.ensureStarted();
  t.after(() => bridge.close());
  const calls = [];
  let resolveCall;
  const delivered = new Promise((resolve) => { resolveCall = resolve; });
  const detach = bridge.registerSession('s', { tools: [{ name: 'Bash' }], onToolCall: (call) => { calls.push(call); resolveCall(); } });
  const rpc = (args) => post(url, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'Bash', arguments: args, _meta: { 'ai.opencode/sessionID': 's' } } }));
  for (const args of [null, [], 12, '{bad', '[1]']) {
    const response = await rpc(args);
    assert.equal((await response.json()).result.isError, true);
    assert.deepEqual(calls, []);
  }
  assert.deepEqual(calls, []);
  const pending = rpc('{"command":"ok"}');
  await delivered;
  assert.deepEqual(calls[0].input, { command: 'ok' });
  detach();
  assert.equal((await (await pending).json()).result.isError, true);
});

test('serve tool tags reject invalid arguments and accept JSON objects', () => {
  for (const args of [null, [], 12, '{bad', '[1]']) {
    const tag = `<openbridge_tool_call>${JSON.stringify({ name: 'Bash', input: args })}</openbridge_tool_call>`;
    assert.throws(() => parseServeToolCalls(tag, ['Bash']), /argument/i);
  }
  const tag = '<openbridge_tool_call>{"name":"Bash","input":"{\\"command\\":\\"ok\\"}"}</openbridge_tool_call>';
  assert.deepEqual(parseServeToolCalls(tag, ['Bash']).toolCalls[0].input, { command: 'ok' });
});

test('serve tool bridge: initialize reports the package version as the server version', async (t) => {
  const bridge = createServeToolBridge();
  const url = await bridge.ensureStarted();
  t.after(() => bridge.close());

  const res = await post(url, JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25' } }));
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.deepEqual(json.result.serverInfo, { name: 'openbridge', version: PACKAGE_VERSION });
});

test('serve tool bridge: the returned API exposes no internal session map', async (t) => {
  const bridge = createServeToolBridge();
  t.after(() => bridge.close());

  assert.deepEqual(Object.keys(bridge).sort(), ['close', 'ensureStarted', 'hasTools', 'registerSession', 'url']);
  assert.equal('_sessions' in bridge, false);
});

test('serve tool bridge: named limits keep the previous values', () => {
  assert.equal(DEFAULT_PENDING_TIMEOUT_MS, 120000);
  assert.equal(MAX_RPC_BODY_BYTES, 8388608);
});

test('serve tool bridge: an RPC body at the cap is served and one byte over is rejected', async (t) => {
  const bridge = createServeToolBridge();
  const url = await bridge.ensureStarted();
  t.after(() => bridge.close());

  const atCap = await post(url, initializeBody(MAX_RPC_BODY_BYTES));
  assert.equal(atCap.status, 200);
  assert.equal((await atCap.json()).result.serverInfo.name, 'openbridge');

  const overCap = await rawPost(url, initializeBody(MAX_RPC_BODY_BYTES + 1));
  assert.notEqual(overCap.status, 200);
  if (overCap.status !== null) assert.equal(overCap.status, 413);
  if (overCap.body) assert.deepEqual(JSON.parse(overCap.body), { error: 'payload too large' });

  const after = await post(url, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
  assert.equal(after.status, 200);
});
