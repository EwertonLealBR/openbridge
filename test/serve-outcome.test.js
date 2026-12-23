import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSseEvents, startProxy } from '../src/proxy.js';
import { readStats, serveChat } from '../src/opencode.js';

for (const background of [false, true]) {
  const lane = background ? 'background' : 'foreground';
  for (const outcome of ['succeeded', 'failed', 'interrupted']) {
    test('serve ' + lane + ': ' + outcome + ' after text records one attempt', async (t) => {
      const dir = await mkdtemp(join(tmpdir(), 'ob-serve-outcome-'));
      t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
      const stateEnv = { XDG_CACHE_HOME: dir };
      const modelId = background ? 'helper' : 'picked';
      const pins = [];
      let sessions = 0;
      let polls = 0;
      const proxy = await startProxy({
        providers: new Map([['mock', { viaServe: true, compat: 'openai' }]]),
        defaultRoute: { provider: 'mock', modelId: 'default' },
        haikuRoute: { provider: 'mock', modelId: 'helper' },
        models: ['default', 'picked', 'helper'].map(id => ({ id: 'mock/' + id, provider: 'mock', modelId: id })),
        ensureServe: async () => ({ url: 'http://serve.test' }),
        chatImpl: opts => serveChat({ ...opts, pollMs: 1, timeoutMs: 5000 }),
        fetchImpl: async (url, { method } = {}) => {
          const path = new URL(url).pathname;
          if (path === '/api/session' && method === 'POST') {
            sessions++;
            return Response.json({ data: { id: 'ses_test' } });
          }
          if (path.endsWith('/permission')) return Response.json({ data: [] });
          if (path.endsWith('/message')) {
            // Commit the text on the first poll. Only the second poll tells
            // the proxy whether this run actually finished successfully.
            const data = [{ type: 'assistant', id: 'msg', time: { created: 1 },
              content: [{ type: 'text', text: 'ação' }] }];
            if (++polls >= 2) data.push({ type: 'idle', outcome, time: { created: 2 } });
            return Response.json({ data });
          }
          return Response.json({});
        },
        rememberSessionModel: ({ modelId }) => { pins.push(modelId); return true; },
        stateEnv,
      });
      let events;
      try {
        const response = await fetch('http://127.0.0.1:' + proxy.port + '/v1/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'claude-code/mock/' + modelId, stream: true, max_tokens: 32,
            metadata: { session_id: 'test-serve' },
            messages: [{ role: 'user', content: 'hi' }],
            tools: background ? [] : [{ name: 'echo', input_schema: { type: 'object' } }],
          }),
        });
        assert.equal(response.status, 200);
        events = parseSseEvents(await response.text());
      } finally {
        await proxy.close();
      }
      assert.equal(sessions, 1);
      assert.equal(polls, 2);
      assert.ok(events.some(e => e.data.delta?.text === 'ação'));
      const success = outcome === 'succeeded';
      assert.deepEqual(events.slice(-2).map(e => e.event), [success ? 'message_delta' : 'error', 'message_stop']);
      assert.equal(events.filter(e => e.event === 'error').length, success ? 0 : 1);
      const { attempts, ok, errors } = readStats({ env: stateEnv }).totals;
      assert.deepEqual({ attempts, ok, errors }, { attempts: 1, ok: success ? 1 : 0, errors: success ? 0 : 1 });
      assert.deepEqual(pins, success && !background ? ['picked'] : []);
    });
  }
}
