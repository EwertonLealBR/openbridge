// Opt-in request tracing (`--log-requests`): schema, privacy and independence
// from `--verbose` and quiet mode.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRequestLog, parseCli } from '../bin/cli.js';
import { generateTabToken } from '../src/context.js';
import { startProxy } from '../src/proxy.js';
import { createRequestLogWriter } from '../src/request-trace.js';

const CLI = fileURLToPath(new URL('../bin/cli.js', import.meta.url));
const ENTRY_KEYS = [
  'time', 'request_id', 'method', 'path', 'status', 'outcome', 'duration_ms', 'request_bytes', 'response_bytes',
  'provider', 'model', 'attempts', 'failovers', 'usage',
];
const ATTEMPT_KEYS = ['provider', 'model', 'status', 'duration_ms', 'retries'];

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'openbridge-trace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function send(port, { method = 'POST', path = '/v1/messages', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, bytes: Buffer.concat(chunks).length, sent: Buffer.byteLength(data) }));
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

async function until(check) {
  for (let i = 0; i < 1500; i += 1) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out');
}

const jsonResponse = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const completion = (text = 'ANSWER-TEXT', extra = {}) => jsonResponse(200, {
  id: 'c1',
  model: 'm1',
  choices: [{ index: 0, message: { role: 'assistant', content: text, ...extra }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 12, completion_tokens: 3 },
});
const userTurn = (extra = {}) => ({ max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], ...extra });

async function tracedProxy(t, opts) {
  const entries = [];
  const proxy = await startProxy({
    providers: new Map([['alpha', { baseUrl: 'https://alpha.test/v1', token: 'PROVIDER-TOKEN', compat: 'openai' }]]),
    defaultRoute: { provider: 'alpha', modelId: 'm1' },
    onRequestTrace: (entry) => entries.push(entry),
    ...opts,
  });
  t.after(() => proxy.close());
  return { proxy, entries, next: (n = 1) => until(() => entries.length >= n && entries[n - 1]) };
}

test('trace entry has a fixed schema and holds no prompt, tool, answer or credential', async (t) => {
  const { proxy, next } = await tracedProxy(t, {
    authToken: 'PROXY-TOKEN',
    fetchImpl: async () => completion('ANSWER-TEXT', {
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'TOOL-NAME', arguments: '{"path":"TOOL-ARGS"}' } }],
    }),
  });
  const tab = generateTabToken();
  const reply = await send(proxy.port, {
    path: `/s/${tab}/v1/messages?beta=QUERY-VALUE`,
    headers: { authorization: 'Bearer PROXY-TOKEN', 'x-api-key': 'HEADER-KEY', 'anthropic-beta': 'HEADER-BETA' },
    body: {
      model: 'claude-code/alpha/m1',
      max_tokens: 16,
      system: 'SYSTEM-TEXT',
      tools: [{ name: 'TOOL-NAME', description: 'TOOL-DESCRIPTION', input_schema: { type: 'object' } }],
      messages: [
        { role: 'user', content: 'PROMPT-TEXT' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'TOOL-NAME', input: { path: 'TOOL-INPUT' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'TOOL-OUTPUT' }] },
      ],
    },
  });
  assert.equal(reply.status, 200);

  const entry = await next();
  assert.deepEqual(Object.keys(entry), ENTRY_KEYS);
  assert.deepEqual(Object.keys(entry.attempts[0]), ATTEMPT_KEYS);
  assert.equal(new Date(entry.time).toISOString(), entry.time);
  assert.match(entry.request_id, /^obreq_[0-9a-f]{32}$/);
  assert.equal(entry.method, 'POST');
  assert.equal(entry.path, '/v1/messages');
  assert.equal(entry.status, 200);
  assert.equal(entry.outcome, 'ok');
  assert.ok(Number.isInteger(entry.duration_ms) && entry.duration_ms >= entry.attempts[0].duration_ms);
  assert.equal(entry.request_bytes, reply.sent);
  assert.equal(entry.response_bytes, reply.bytes);
  assert.equal(entry.provider, 'alpha');
  assert.equal(entry.model, 'm1');
  assert.deepEqual(entry.attempts.map(({ duration_ms, ...rest }) => rest), [{ provider: 'alpha', model: 'm1', status: 200, retries: [] }]);
  assert.deepEqual(entry.failovers, []);
  assert.deepEqual(entry.usage, { input_tokens: 12, output_tokens: 3, cache_read_tokens: 0, cache_write_tokens: 0, estimated: false });

  const text = JSON.stringify(entry);
  for (const secret of ['TEXT', 'TOOL', 'TOKEN', 'HEADER', 'QUERY', tab]) {
    assert.ok(!text.includes(secret), `trace must not contain ${secret}: ${text}`);
  }
});

// Everything a client, a provider or a config can put in is marked, on every
// lane and for every way a request can end. The file must hold none of it, and
// quiet mode must keep the logger and warn callbacks silent meanwhile.
const MARK = 'LEAKED';
const marked = (what) => `${MARK} ${what} sk-${MARK}1234567890`;
const upstreamError = { type: `${MARK}_type`, code: `${MARK}_code`, message: marked('error echoing the prompt') };
const sseText = (...events) => events.map((e) => `event: ${e.type || 'message'}\ndata: ${JSON.stringify(e)}\n\n`).join('');
const sse = (body) => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream', 'x-request-id': MARK } });
const hostileUsage = { input_tokens: 12, output_tokens: 3, prompt_tokens: 12, completion_tokens: 3, cache_read_input_tokens: MARK, note: MARK };

// The answer of each upstream protocol, with marked text and tool calls.
const ANSWERS = {
  anthropic: { id: MARK, type: 'message', role: 'assistant', model: MARK, stop_reason: 'end_turn', content: [{ type: 'text', text: marked('answer') }, { type: 'tool_use', id: MARK, name: MARK, input: { path: MARK } }], usage: hostileUsage },
  openai: { id: MARK, model: MARK, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: marked('answer'), tool_calls: [{ id: MARK, type: 'function', function: { name: MARK, arguments: `{"path":"${MARK}"}` } }] } }], usage: hostileUsage },
  'openai-responses': { id: MARK, model: MARK, status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: marked('answer') }] }], usage: hostileUsage },
  gemini: { modelVersion: MARK, candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: marked('answer') }] } }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3 } },
};
// The start of a stream that then breaks off with an error.
const BROKEN_STREAMS = {
  anthropic: [{ type: 'message_start', message: { id: MARK, model: MARK, usage: hostileUsage } }, { type: 'error', error: upstreamError }],
  openai: [{ choices: [{ index: 0, delta: { content: marked('partial') } }] }, { error: upstreamError }],
  'openai-responses': [{ type: 'response.output_text.delta', delta: marked('partial') }, { type: 'response.failed', response: { status: 'failed', error: upstreamError } }],
  gemini: [{ candidates: [{ content: { parts: [{ text: marked('partial') }] } }] }, { error: upstreamError }],
};

const toolTurns = [
  { role: 'user', content: marked('prompt') },
  { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: MARK, input: { path: marked('tool input') } }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: marked('tool output') }] },
];
const messagesRequest = (model) => ({ path: '/v1/messages', body: { model, max_tokens: 16, system: marked('system'), metadata: { user_id: MARK }, tools: [{ name: MARK, description: marked('tool'), input_schema: { type: 'object' } }], messages: toolTurns } });
const LANES = {
  native: { compat: 'anthropic', ...messagesRequest('claude-code/alpha/claude-m1') },
  translated: { compat: 'openai', ...messagesRequest('claude-code/alpha/m1') },
  'universal, Responses upstream': { compat: 'openai-responses', ...messagesRequest('claude-code/alpha/m1') },
  'universal, Gemini upstream': { compat: 'gemini', ...messagesRequest('claude-code/alpha/m1') },
  'universal, Chat client': { compat: 'openai', path: '/v1/chat/completions', body: { model: 'alpha/m1', user: MARK, messages: [{ role: 'user', content: marked('prompt') }] } },
  'universal, Responses client': { compat: 'openai', path: '/v1/responses', body: { model: 'alpha/m1', instructions: marked('system'), input: marked('prompt') } },
  'universal, Gemini client': { compat: 'openai', path: '/v1beta/models/alpha%2Fm1:generateContent', body: { contents: [{ role: 'user', parts: [{ text: marked('prompt') }] }] } },
  'universal, CLI backend': { compat: 'openai', invoke: true, ...messagesRequest('claude-code/alpha/m1') },
  serve: { compat: 'openai', viaServe: true, ...messagesRequest('claude-code/opencode/big-pickle') },
};
const ENDINGS = ['ok', 'broken stream', 'http 400', 'http 401', 'http 404', 'http 500', 'not json', 'unreachable', 'client leaves', 'client leaves mid-stream'];

for (const [lane, { compat, invoke, viaServe, path, body }] of Object.entries(LANES)) {
  test(`request log holds no request or upstream content: ${lane} lane`, async (t) => {
    const dir = tempDir(t);
    const id = viaServe ? 'opencode' : 'alpha';
    for (const ending of ENDINGS) {
      const log = createRequestLogWriter(join(dir, `${ending}.jsonl`));
      const said = [];
      let seen = '';
      let leave = () => {};
      const waitForAbort = (signal) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error(marked('aborted'))), { once: true });
        leave();
      });
      // For backends that are called as functions instead of over HTTP.
      const answerDirectly = async (request, signal, sendText, usage) => {
        seen += JSON.stringify(request);
        if (ending.endsWith('stream')) sendText?.(marked('partial'));
        if (ending === 'client leaves') await waitForAbort(signal);
        if (ending === 'client leaves mid-stream') await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        if (ending === 'ok') return { text: marked('answer'), modelId: MARK, usage };
        const statusCode = /^http/.test(ending) ? Number(ending.slice(5)) : undefined;
        throw Object.assign(new Error(marked(statusCode === 404 ? 'unknown model' : 'failure')), { status: statusCode, statusCode, code: MARK, raw: MARK });
      };
      const fetchImpl = async (url, { body: sent, signal } = {}) => {
        if (String(url).includes('beta.test')) return jsonResponse(200, ANSWERS.openai);
        seen += `${url}${sent}`;
        if (ending === 'client leaves') await waitForAbort(signal);
        if (ending === 'unreachable') throw Object.assign(new Error(marked(`connect to ${url}`)), { code: MARK });
        if (ending === 'not json') return new Response(marked('html'), { status: 200, statusText: MARK });
        if (ending === 'broken stream') return sse(sseText(...BROKEN_STREAMS[compat]));
        if (ending === 'client leaves mid-stream') {
          return sse(new ReadableStream({
            start(controller) {
              controller.enqueue(Buffer.from(sseText(BROKEN_STREAMS[compat][0])));
              signal.addEventListener('abort', () => controller.error(new Error(marked('aborted'))), { once: true });
            },
          }));
        }
        if (ending === 'ok') return jsonResponse(200, ANSWERS[compat]);
        return jsonResponse(Number(ending.slice(5)), { error: upstreamError });
      };
      const proxy = await startProxy({
        providers: new Map([
          [id, {
            baseUrl: `https://${MARK}:${MARK}@${id}.test/v1?key=${MARK}`, token: `sk-${MARK}1234567890`, compat, label: MARK,
            ...(invoke ? { invoke: ({ request, signal, onText }) => answerDirectly(request, signal, onText, { inputTokens: 12, outputTokens: 3, note: MARK }) } : {}),
            ...(viaServe ? { viaServe: true, integrationID: 'opencode' } : {}),
          }],
          ['beta', { baseUrl: 'https://beta.test/v1', token: MARK, compat: 'openai' }],
        ]),
        models: [{ id: 'beta/m2', provider: 'beta', modelId: 'm2' }],
        defaultRoute: { provider: 'beta', modelId: 'm2' },
        authToken: MARK,
        fetchImpl,
        ensureServe: async () => ({ url: `http://${MARK}.test`, password: MARK }),
        chatImpl: (request) => answerDirectly({ body: request.body }, request.signal, (text) => request.onProgress?.({ type: 'text', delta: text })),
        logger: (m) => said.push(m),
        warn: (m) => said.push(m),
        onRequestTrace: log.write,
      });
      t.after(() => proxy.close());
      proxy.setQuiet(true);

      const streaming = ending.endsWith('stream');
      const target = streaming ? path.replace(':generateContent', ':streamGenerateContent') : path;
      const req = http.request({
        host: '127.0.0.1', port: proxy.port, method: 'POST', path: `/s/${generateTabToken()}${target}?key=${MARK}&${MARK}`,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${MARK}`, 'x-api-key': MARK, 'user-agent': MARK, 'x-claude-code-session-id': MARK },
      }, (res) => {
        res.on('error', () => {});
        res.on('data', () => { if (ending === 'client leaves mid-stream') leave(); });
      });
      req.on('error', () => {});
      leave = () => req.destroy();
      req.end(JSON.stringify({ ...body, ...(streaming && !path.includes('generateContent') ? { stream: true } : {}) }));

      const text = await until(() => readFileSync(log.path, 'utf8'));
      const where = `${lane}, ${ending}: ${text}`;
      assert.ok(seen.includes(marked('prompt')), `the upstream must be reached: ${where}`);
      assert.doesNotMatch(text, new RegExp(MARK, 'i'), where);
      assert.equal(text.trimEnd().split('\n').length, 1, where);
      const entry = JSON.parse(text);
      assert.deepEqual(Object.keys(entry), ENTRY_KEYS, where);
      for (const attempt of entry.attempts) assert.deepEqual(Object.keys(attempt), ATTEMPT_KEYS, where);
      assert.equal(entry.attempts[0].provider, id, where);
      const first = entry.attempts[0].status;
      if (ending === 'ok') assert.deepEqual([entry.outcome, first], ['ok', 200], where);
      if (ending.startsWith('client leaves')) assert.deepEqual([entry.outcome, first], ['client_closed', null], where);
      if (/^http|unreachable/.test(ending)) {
        assert.ok(first >= 400, where);
        assert.equal(entry.outcome, entry.failovers.length ? 'ok' : 'error', where);
      }
      const reason = { 'http 401': 'credentials_rejected', 'http 404': 'model_missing' }[ending];
      if (reason && (['native', 'translated'].includes(lane) || (viaServe && ending === 'http 404'))) {
        assert.deepEqual(entry.failovers.map((f) => [f.to, f.reason]), [['beta/m2', reason]], where);
      }
      await proxy.close();
      assert.deepEqual(said, [], where);
    }
  });
}

test('trace lists every attempt and failover without the upstream error text', async (t) => {
  const { proxy, next } = await tracedProxy(t, {
    providers: new Map([
      ['alpha', { baseUrl: 'https://alpha.test/v1', token: 'expired', compat: 'openai' }],
      ['beta', { baseUrl: 'https://beta.test/v1', token: 'good', compat: 'openai' }],
    ]),
    models: [
      { id: 'alpha/m1', provider: 'alpha', modelId: 'm1' },
      { id: 'beta/m2', provider: 'beta', modelId: 'm2' },
    ],
    fetchImpl: async (url) => (String(url).includes('alpha')
      ? jsonResponse(401, { error: { message: 'bad key sk-UPSTREAMECHO12345 for PROMPT-ECHO' } })
      : completion()),
  });
  assert.equal((await send(proxy.port, { body: userTurn({ model: 'claude-code/alpha/m1' }) })).status, 200);

  const entry = await next();
  assert.equal(entry.outcome, 'ok');
  assert.deepEqual(entry.attempts.map((a) => [a.provider, a.model, a.status]), [['alpha', 'm1', 401], ['beta', 'm2', 200]]);
  assert.deepEqual(entry.failovers, [{ from: 'alpha/m1', to: 'beta/m2', reason: 'credentials_rejected' }]);
  assert.equal(entry.provider, 'beta');
  assert.doesNotMatch(JSON.stringify(entry), /ECHO|bad key/);
});

test('trace covers rejected requests, unknown endpoints and unreachable upstreams', async (t) => {
  const { proxy, entries, next } = await tracedProxy(t, {
    authToken: 'PROXY-TOKEN',
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED SECRET-HOST'); },
  });
  const auth = { authorization: 'Bearer PROXY-TOKEN' };
  await send(proxy.port, { body: userTurn(), headers: { authorization: 'Bearer WRONG' } });
  assert.deepEqual(((e) => [e.status, e.outcome, e.provider, e.attempts, e.usage])(await next(1)), [401, 'error', null, [], null]);

  await send(proxy.port, { path: '/v1/nope/sk-PATHSECRET12345?key=QUERY', body: {}, headers: auth });
  assert.deepEqual(((e) => [e.status, e.path])(await next(2)), [404, '/v1/***/***']);

  await send(proxy.port, { method: 'GET', path: '/s/bad!token/v1/models' });
  assert.deepEqual(((e) => [e.status, e.path])(await next(3)), [400, '/s/***']);

  await send(proxy.port, { body: userTurn({ model: 'claude-code/alpha/m1' }), headers: auth });
  const failed = await next(4);
  assert.deepEqual([failed.status, failed.outcome, failed.attempts[0].status], [502, 'error', 502]);
  assert.doesNotMatch(JSON.stringify(entries), /SECRET|QUERY|WRONG|ECONNREFUSED/);
});

test('trace reports a stream that fails after its 200 as an error', async (t) => {
  const upstreamSse = [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm', usage: { input_tokens: 7, output_tokens: 0 } } })}\n\n`,
    `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } })}\n\n`,
  ].join('');
  const { proxy, next } = await tracedProxy(t, {
    providers: new Map([['alpha', { baseUrl: 'https://alpha.test/v1', token: 't', compat: 'anthropic' }]]),
    defaultRoute: { provider: 'alpha', modelId: 'claude-sonnet-5' },
    fetchImpl: async () => new Response(upstreamSse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  });
  const reply = await send(proxy.port, { body: userTurn({ model: 'claude-code/alpha/claude-sonnet-5', stream: true }) });
  assert.equal(reply.status, 200);
  const entry = await next();
  assert.deepEqual([entry.status, entry.outcome, entry.attempts[0].status], [200, 'error', 502]);
  assert.equal(entry.response_bytes, reply.bytes);
  assert.equal(entry.usage.input_tokens, 7);
});

test('trace masks ids and paths that a client made up, and keeps only known retry words', async (t) => {
  const { proxy, entries, next } = await tracedProxy(t, {
    providers: new Map([['alpha', {
      compat: 'openai',
      invoke: async ({ onRetry }) => {
        onRetry('PRIVATE upstream text');
        onRetry('effort_rejected');
        return { text: 'hi' };
      },
    }]]),
  });
  await send(proxy.port, { body: userTurn({ model: 'claude-code/alpha/PRIVATE words from a prompt' }) });
  const prose = await next(1);
  assert.deepEqual([prose.provider, prose.model, prose.attempts[0].retries], ['alpha', '***', ['effort_rejected']]);
  await send(proxy.port, { body: userTurn({ model: 'claude-code/alpha/sk-PRIVATE1234567890' }) });
  assert.equal((await next(2)).model, 'sk-***');
  await send(proxy.port, { path: '/v1/PRIVATE/messages/sk%2DPRIVATE1234567890', body: {} });
  assert.equal((await next(3)).path, '/v1/***/messages/***');
  await send(proxy.port, { path: 'http://PRIVATE:PRIVATE@127.0.0.1/v1/messages#PRIVATE', body: {} });
  assert.equal((await next(4)).path, '/v1/messages');
  assert.doesNotMatch(JSON.stringify(entries), /PRIVATE/i);
});

test('trace closes the attempt of a handler that threw', async (t) => {
  const { proxy, next } = await tracedProxy(t, {
    providers: new Map([['alpha', { baseUrl: 'https://alpha.test/v1', token: 't', compat: 'openai-responses' }]]),
    fetchImpl: async () => jsonResponse(200, null),
  });
  const reply = await send(proxy.port, { body: userTurn({ model: 'claude-code/alpha/m1' }) });
  const entry = await next();
  assert.deepEqual([reply.status, entry.status, entry.outcome, entry.attempts[0].status], [502, 502, 'error', 502]);
  assert.ok(Number.isInteger(entry.attempts[0].duration_ms));
});

test('trace marks a request whose client left', async (t) => {
  const { proxy, next } = await tracedProxy(t, {
    fetchImpl: (url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      req.destroy();
    }),
  });
  const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json' } });
  req.on('error', () => {});
  req.end(JSON.stringify(userTurn({ model: 'claude-code/alpha/m1' })));
  const entry = await next();
  assert.deepEqual([entry.status, entry.outcome, entry.attempts.length, entry.attempts[0].status], [null, 'client_closed', 1, null]);
});

test('trace covers the OpenAI and Gemini endpoints, and a retry inside one attempt', async (t) => {
  let calls = 0;
  const { proxy, next } = await tracedProxy(t, {
    providers: new Map([
      ['alpha', { baseUrl: 'https://alpha.test/v1', token: 't', compat: 'openai' }],
      ['local', { compat: 'openai', invoke: async () => ({ text: 'hello', usage: { inputTokens: 5, outputTokens: 2 } }) }],
    ]),
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? jsonResponse(400, { error: { message: "Unsupported value: 'max' is not supported with this model. Supported values are: 'low', 'medium', and 'high'.", param: 'reasoning_effort' } })
        : completion();
    },
  });
  await send(proxy.port, { path: '/v1/chat/completions', body: { model: 'alpha/m1', reasoning_effort: 'max', messages: [{ role: 'user', content: 'hi' }] } });
  const chat = await next(1);
  assert.equal(calls, 2);
  assert.deepEqual([chat.path, chat.outcome, chat.attempts[0].retries], ['/v1/chat/completions', 'ok', ['effort_rejected']]);
  assert.equal(chat.usage.input_tokens, 12);

  await send(proxy.port, { path: '/v1beta/models/local/m9:generateContent?key=QUERY', body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } });
  const gemini = await next(2);
  assert.equal(gemini.path, '/v1beta/models/***/***:generateContent');
  assert.deepEqual([gemini.provider, gemini.model, gemini.usage.output_tokens], ['local', 'm9', 2]);
});

test('trace names the retries made inside a translated and a serve attempt', async (t) => {
  let calls = 0;
  let runs = 0;
  const { proxy, next } = await tracedProxy(t, {
    providers: new Map([
      ['alpha', { baseUrl: 'https://alpha.test/v1', token: 't', compat: 'openai' }],
      ['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 't', compat: 'openai', integrationID: 'opencode', viaServe: true }],
    ]),
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return jsonResponse(400, { error: { message: 'Unknown parameter: stream_options' } });
      return new Response(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    },
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    chatImpl: async () => {
      runs += 1;
      if (runs === 1) throw Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) });
      return { text: 'ok', modelId: 'big-pickle' };
    },
  });
  await send(proxy.port, { body: userTurn({ model: 'claude-code/alpha/m1', stream: true }) });
  assert.deepEqual((await next(1)).attempts.map((a) => [a.status, a.retries]), [[200, ['stream_usage_rejected']]]);
  await send(proxy.port, { body: userTurn({ model: 'claude-code/opencode/big-pickle' }) });
  const serve = await next(2);
  assert.deepEqual(serve.attempts.map((a) => [a.status, a.retries]), [[200, ['serve_restarted']]]);
  assert.equal(serve.usage.estimated, true);
});

test('polling endpoints are not traced', async (t) => {
  const { proxy, entries, next } = await tracedProxy(t, {});
  await send(proxy.port, { method: 'GET', path: '/healthz' });
  await send(proxy.port, { method: 'GET', path: `/s/${generateTabToken()}/openbridge/context` });
  await send(proxy.port, { method: 'GET', path: '/v1/models' });
  await next();
  assert.deepEqual(entries.map((e) => e.path), ['/v1/models']);
});

test('trace, logger and quiet mode are independent', async (t) => {
  const logs = [];
  const warns = [];
  const { proxy, next } = await tracedProxy(t, {
    fetchImpl: async () => jsonResponse(401, { error: { message: 'no' } }),
    logger: (m) => logs.push(m),
    warn: (m) => warns.push(m),
  });
  proxy.setQuiet(true);
  await send(proxy.port, { body: userTurn({ model: 'claude-code/alpha/m1' }) });
  assert.equal((await next(1)).attempts[0].status, 401);
  assert.deepEqual([logs, warns], [[], []], 'quiet mode silences every logger and warn call');

  proxy.setQuiet(false);
  await send(proxy.port, { body: userTurn({ model: 'claude-code/alpha/m1' }) });
  await next(2);
  assert.ok(logs.some((m) => m.includes('route: alpha -> m1')));
  assert.equal(warns.length, 1, 'a warning held back by quiet mode is still given once');
  assert.ok(!logs.some((m) => m.includes('obreq_')), 'entries never go to the logger');
});

test('a failing trace callback does not break the request', async (t) => {
  for (const onRequestTrace of [() => { throw new Error('disk full'); }, async () => { throw new Error('disk full'); }]) {
    const logs = [];
    const { proxy } = await tracedProxy(t, { fetchImpl: async () => completion(), logger: (m) => logs.push(m), onRequestTrace });
    assert.equal((await send(proxy.port, { body: userTurn({ model: 'claude-code/alpha/m1' }) })).status, 200);
    await until(() => logs.some((m) => m.includes('request trace failed: disk full')));
  }
});

test('request log writer appends JSON Lines and reports a write failure once', (t) => {
  const dir = tempDir(t);
  const errors = [];
  const log = createRequestLogWriter(join(dir, 'new', 'trace.jsonl'), { onError: (err) => errors.push(err) });
  log.write({ a: 1 });
  createRequestLogWriter(log.path).write({ a: 2 });
  assert.deepEqual(readFileSync(log.path, 'utf8').split('\n'), ['{"a":1}', '{"a":2}', '']);
  if (process.platform !== 'win32') assert.equal(statSync(log.path).mode & 0o777, 0o600);

  rmSync(join(dir, 'new'), { recursive: true });
  log.write({ a: 3 });
  log.write({ a: 4 });
  assert.equal(errors.length, 1);
});

test('request log is off by default and turned on by either flag or the env variable', (t) => {
  const dir = tempDir(t);
  const env = { XDG_CACHE_HOME: dir };
  const defaultFile = join(dir, 'openbridge', 'requests.jsonl');
  const open = (argv, extra = {}) => openRequestLog(parseCli(argv).flags, { env: { ...env, ...extra } });

  assert.equal(open(['claude']), null);
  assert.equal(open(['--verbose', 'claude']), null);
  assert.equal(open(['claude'], { OPENBRIDGE_LOG_REQUESTS: '0' }), null);
  assert.equal(existsSync(defaultFile), false);

  assert.equal(open(['--log-requests', 'claude']).path, defaultFile);
  assert.equal(open(['claude'], { OPENBRIDGE_LOG_REQUESTS: '1' }).path, defaultFile);
  assert.equal(open(['--log-file', join(dir, 'a.jsonl'), 'serve']).path, join(dir, 'a.jsonl'));
  assert.equal(open([`--log-file=${join(dir, 'b.jsonl')}`, 'codex']).path, join(dir, 'b.jsonl'));
  assert.throws(() => open(['--log-file', dir, 'serve']), (err) => err.usageError === true && /it is a directory/.test(err.message));
  assert.throws(() => parseCli(['--log-file']), (err) => err.usageError === true && /requires a value/.test(err.message));
  assert.throws(() => parseCli(['--log-requests', 'stats']), /Cannot combine --log-requests/);
});

test('cli: an unwritable request log stops the launch with a clear message', (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'file'), '');
  const run = spawnSync(process.execPath, [CLI, '--source', 'env', '--log-file', join(dir, 'file', 'x.jsonl'), 'serve'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^openbridge: cannot write the request log /);
  assert.doesNotMatch(run.stderr, /\n\s+at /);
});

for (const verbose of [false, true]) {
  test(`cli: serve --log-file writes a trace ${verbose ? 'next to the --verbose log' : 'and keeps stderr clean'}`, async (t) => {
    const dir = tempDir(t);
    const file = join(dir, 'trace.jsonl');
    const upstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ANSWER-TEXT' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3 } }));
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    t.after(() => { upstream.closeAllConnections(); upstream.close(); });
    // The stub stands in for a local Ollama; real keys stay out of the child.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/_API_KEY$|^OPENBRIDGE_/i.test(name)));
    const child = spawn(process.execPath, [CLI, '--source', 'env', '-m', 'ollama/m1', ...(verbose ? ['--verbose'] : []), '--log-file', file, 'serve'], {
      env: { ...env, OLLAMA_HOST: `http://127.0.0.1:${upstream.address().port}`, XDG_CACHE_HOME: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => child.kill());
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const port = await until(() => /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout)?.[1]);
    await until(() => stdout.includes(`request log: ${file}`));
    const token = /auth token : (\w+)/.exec(stdout)[1];
    const reply = await send(port, { headers: { authorization: `Bearer ${token}` }, body: userTurn({ model: 'claude-code/ollama/m1', system: 'SYSTEM-TEXT' }) });
    assert.equal(reply.status, 200);
    const text = await until(() => readFileSync(file, 'utf8'));
    const entry = JSON.parse(text);
    assert.deepEqual([entry.outcome, entry.provider, entry.model, entry.usage.input_tokens], ['ok', 'ollama', 'm1', 12]);
    for (const secret of ['-TEXT', token]) assert.ok(!text.includes(secret));
    if (verbose) await until(() => stderr.includes('route: ollama -> m1'));
    else assert.equal(stderr, '');
    assert.doesNotMatch(stderr, /obreq_/);
  });
}
