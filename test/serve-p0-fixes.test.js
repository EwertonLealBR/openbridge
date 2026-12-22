import { test } from 'node:test';
import assert from 'node:assert/strict';
import { anthropicPromptText, OpenBridgeError, serveChat } from '../src/opencode.js';
import { startProxy } from '../src/proxy.js';

const jsonReply = (payload, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

const sessionBody = { messages: [{ role: 'user', content: 'hi' }] };

function baseServeFetch({ onMessage, extra }) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    calls.push(`${method} ${u.pathname}`);
    if (extra) {
      const handled = await extra({ u, method, init, calls });
      if (handled) return handled;
    }
    if (u.pathname === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_q' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonReply({ data: {} });
    if (u.pathname.endsWith('/permission') && method === 'GET') return jsonReply({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') return onMessage(u, calls);
    if (u.pathname === '/api/session/ses_q' && method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    return jsonReply({}, 404);
  };
  return { fetchImpl, calls };
}

test('serve prompt preserves <command-args> for /plan while stripping local command wrappers', () => {
  const skillPath = String.raw`@C:\Users\SEC\.claude\skills\animate\SKILL.md`;
  const designDir = String.raw`@C:\Users\SEC\.claude\skills\frontend-design` + '\\';
  const plan = `<command-name>/plan</command-name>
            <command-message>plan</command-message>
            <command-args>${skillPath} ${designDir}   use this skill update the website page first plan it for the update.use subagents.</command-args>`;
  const local = `<local-command-caveat>local command</local-command-caveat>
<command-name>/model</command-name>
            <command-message>model</command-message>
            <command-args></command-args>
<local-command-stdout>Set model to \`opencode · Iceman Free\` and saved as your default for new sessions</local-command-stdout>
<local-command-stdout>Turned on plan mode</local-command-stdout>`;
  const prompt = anthropicPromptText({
    system: 'system instructions',
    messages: [{ role: 'user', content: [{ type: 'text', text: local }, { type: 'text', text: plan }] }],
  });
  assert.ok(prompt.includes(skillPath), 'skill path survives');
  assert.ok(prompt.includes(designDir), 'skill directory survives');
  assert.ok(prompt.includes('use this skill update the website page first plan it for the update.use subagents.'), 'goal text survives');
  assert.doesNotMatch(prompt, /<\/?command-/i);
  assert.doesNotMatch(prompt, /<\/?local-command-/i);
  assert.doesNotMatch(prompt, /Set model to|Turned on plan mode|local command/);

  const onlyLocal = anthropicPromptText({
    system: 'system instructions',
    messages: [{ role: 'user', content: [{ type: 'text', text: local }] }],
  });
  assert.doesNotMatch(onlyLocal, /Set model to|Turned on plan mode|command-args|local-command/i);

  const localEchoWithArgs = anthropicPromptText({
    system: 'system instructions',
    messages: [{
      role: 'user',
      content: '<command-name>/theme</command-name><command-args>dark</command-args><local-command-stdout>theme set</local-command-stdout>',
    }],
  });
  assert.doesNotMatch(localEchoWithArgs, /dark|theme set|<command-/i);

  const answer = anthropicPromptText({
    system: 'system instructions',
    messages: [
      { role: 'user', content: plan },
      {
        role: 'assistant',
        content: [{
          type: 'tool_use',
          id: 'toolu_1',
          name: 'AskUserQuestion',
          input: { questions: [{ question: 'Goal' }] },
        }],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'The user answered: "Goal"="redesign webpage"' },
          { type: 'text', text: 'continue' },
        ],
      },
    ],
  });
  assert.match(answer, /\[Assistant called tool AskUserQuestion \(toolu_1\)\]/);
  assert.match(answer, /\[Tool result \(toolu_1\)\]\nThe user answered: "Goal"="redesign webpage"/);
  assert.match(answer, /use this skill update the website page first plan it for the update\.use subagents\./);
});

test('serveChat denies interactive question in headless sessions and auto-cancels a pending question form', async () => {
  let sessionBodyActual = null;
  let canceledMessage = null;
  let formDeleted = false;
  let sessionDeleted = false;
  const { fetchImpl, calls } = baseServeFetch({
    onMessage: () => {
      if (!canceledMessage) {
        return jsonReply({
          data: [{
            type: 'assistant',
            id: 'msg_q',
            time: { created: 1 },
            content: [{
              type: 'tool',
              id: 'call_q',
              name: 'question',
              state: { status: 'running', input: { questions: [{ question: 'Goal?' }] } },
              time: { created: 1, ran: 2 },
            }],
          }],
        });
      }
      return jsonReply({
        data: [
          { type: 'idle', outcome: 'succeeded', time: { created: 3 } },
          { type: 'assistant', id: 'msg_q', time: { created: 1, completed: 3 }, finish: 'stop', content: [{ type: 'text', text: 'continued' }] },
        ],
      });
    },
    extra: async ({ u, method, init }) => {
      if (u.pathname === '/api/session' && method === 'POST') {
        sessionBodyActual = JSON.parse(init.body);
        return null;
      }
      if (u.pathname === '/api/session/ses_q/form' && method === 'GET') {
        return jsonReply({
          data: [{
            id: 'frm_q',
            sessionID: 'ses_q',
            title: 'Questions',
            metadata: { kind: 'question' },
            fields: [{ key: 'q0', type: 'string', title: 'Goal?' }],
          }],
        });
      }
      if (u.pathname === '/api/session/ses_q/form/frm_q' && method === 'DELETE') {
        formDeleted = true;
        canceledMessage = u.searchParams.get('message');
        return new Response(null, { status: 204 });
      }
      if (u.pathname === '/api/session/ses_q' && method === 'DELETE') {
        sessionDeleted = true;
        return new Response(null, { status: 204 });
      }
      return null;
    },
  });

  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'iceman-free',
    body: sessionBody,
    fetchImpl,
    pollMs: 1,
    timeoutMs: 2000,
    interactiveToolGraceMs: 100,
  });
  assert.equal(answer.text, 'continued');
  assert.deepEqual(sessionBodyActual.permissions, [{ action: 'question', resource: '*', effect: 'deny' }]);
  assert.equal(formDeleted, true);
  assert.match(canceledMessage, /interactive questions are unavailable/i);
  assert.equal(sessionDeleted, true);
  assert.ok(calls.includes('DELETE /api/session/ses_q'));
});

test('serveChat fails fast with SERVE_TOOL_BLOCKED for a stuck question tool and still deletes the session', async () => {
  let sessionDeleted = false;
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    calls.push(`${method} ${u.pathname}`);
    if (u.pathname === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_q' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonReply({ data: {} });
    if (u.pathname.endsWith('/permission') && method === 'GET') return jsonReply({ data: [] });
    if (u.pathname.endsWith('/form') && method === 'GET') return jsonReply({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      return jsonReply({
        data: [{
          type: 'assistant',
          id: 'msg_q',
          time: { created: 1 },
          content: [{
            type: 'tool',
            id: 'call_q',
            name: 'question',
            state: { status: 'running', input: { questions: [] } },
            time: { created: 1, ran: 2 },
          }],
        }],
      });
    }
    if (u.pathname === '/api/session/ses_q' && method === 'DELETE') {
      sessionDeleted = true;
      return new Response(null, { status: 204 });
    }
    return jsonReply({}, 404);
  };

  const started = Date.now();
  await assert.rejects(
    serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'iceman-free',
      body: sessionBody,
      fetchImpl,
      pollMs: 5,
      timeoutMs: 5000,
      stallTimeoutMs: 1000,
      interactiveToolGraceMs: 40,
    }),
    (err) => {
      assert.equal(err.code, 'SERVE_TOOL_BLOCKED');
      assert.equal(err.tool, 'question');
      assert.equal(err.toolStatus, 'running');
      assert.equal(err.lastMessageId, 'msg_q');
      assert.equal(err.partialChars, 0);
      assert.match(err.message, /built-in "question" tool is waiting for interactive input \(status: running\)/);
      return true;
    },
  );
  assert.ok(Date.now() - started < 1000, 'question fallback must fail fast, not wait for 180s stall');
  assert.equal(sessionDeleted, true);
  assert.ok(calls.includes('DELETE /api/session/ses_q'));
});

test('serveChat watchdog counts tool state transitions as progress without counting a static running state forever', async () => {
  let firstPollAt = null;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_q' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonReply({ data: {} });
    if (u.pathname.endsWith('/permission') && method === 'GET') return jsonReply({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      if (firstPollAt === null) firstPollAt = Date.now();
      const elapsed = Date.now() - firstPollAt;
      let status = 'streaming';
      let time = { created: 1 };
      if (elapsed >= 320) {
        return jsonReply({
          data: [
            { type: 'idle', outcome: 'succeeded', time: { created: 3 } },
            {
              type: 'assistant',
              id: 'msg_1',
              time: { created: 1, completed: 3 },
              finish: 'stop',
              content: [
                { type: 'tool', id: 'call_1', name: 'shell', state: { status: 'completed', input: { command: 'ls' } }, time: { created: 1, ran: 2, completed: 3 } },
                { type: 'text', text: 'done' },
              ],
            },
          ],
        });
      }
      if (elapsed >= 150) {
        status = 'running';
        time = { created: 1, ran: 2 };
      }
      return jsonReply({
        data: [{
          type: 'assistant',
          id: 'msg_1',
          time: { created: 1 },
          content: [{
            type: 'tool',
            id: 'call_1',
            name: 'shell',
            state: { status, input: { command: 'ls' } },
            time,
          }],
        }],
      });
    }
    if (u.pathname.endsWith('/form') && method === 'GET') return jsonReply({ data: [] });
    if (method === 'DELETE') return new Response(null, { status: 204 });
    return jsonReply({}, 404);
  };

  const answer = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'mock',
    body: sessionBody,
    fetchImpl,
    pollMs: 5,
    timeoutMs: 3000,
    firstProgressTimeoutMs: 1000,
    stallTimeoutMs: 250,
    interactiveToolGraceMs: 5000,
  });
  assert.equal(answer.text, 'done');
});

test('serveChat stall error and diagnostics include last tool name/state and cleanup still runs', async () => {
  let deleted = false;
  const logs = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.pathname === '/api/session' && method === 'POST') return jsonReply({ data: { id: 'ses_q' } });
    if (u.pathname.endsWith('/model') || u.pathname.endsWith('/prompt')) return jsonReply({ data: {} });
    if (u.pathname.endsWith('/permission') && method === 'GET') return jsonReply({ data: [] });
    if (u.pathname.endsWith('/message') && method === 'GET') {
      return jsonReply({
        data: [{
          type: 'assistant',
          id: 'msg_1',
          time: { created: 1 },
          content: [{
            type: 'tool',
            id: 'call_1',
            name: 'shell',
            state: { status: 'running', input: { command: 'sleep 99' } },
            time: { created: 1, ran: 2 },
          }],
        }],
      });
    }
    if (u.pathname === '/api/session/ses_q' && method === 'DELETE') {
      deleted = true;
      return new Response(null, { status: 204 });
    }
    return jsonReply({}, 404);
  };

  await assert.rejects(
    serveChat({
      server: { url: 'http://serve.test', password: 'pw' },
      modelId: 'mock',
      body: sessionBody,
      fetchImpl,
      pollMs: 10,
      timeoutMs: 3000,
      firstProgressTimeoutMs: 1000,
      stallTimeoutMs: 120,
      log: (line) => logs.push(line),
    }),
    (err) => {
      assert.equal(err.code, 'SERVE_STALLED');
      assert.equal(err.phase, 'mid_stream');
      assert.equal(err.lastToolName, 'shell');
      assert.equal(err.lastToolState, 'running');
      assert.match(err.message, /last tool: shell\/running/);
      return true;
    },
  );
  assert.equal(deleted, true);
  const diagnosticLine = logs.find((line) => line.includes('opencode serve stalled'));
  assert.ok(diagnosticLine);
  const diagnostic = JSON.parse(diagnosticLine.slice(diagnosticLine.indexOf('{')));
  assert.equal(diagnostic.lastToolName, 'shell');
  assert.equal(diagnostic.lastToolState, 'running');
});

test('proxy maps SERVE_TOOL_BLOCKED to an actionable committed error without retrying', async (t) => {
  let chatCalls = 0;
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'tok', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
    models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
    ensureServe: async () => ({ url: 'http://serve.test', password: 'pw' }),
    serveProgressGraceMs: 5,
    serveProgressUsageMs: 20,
    chatImpl: async ({ onProgress }) => {
      chatCalls += 1;
      if (onProgress) onProgress({ type: 'text', delta: 'partial' });
      await new Promise((resolve) => setTimeout(resolve, 25));
      throw new OpenBridgeError('opencode serve built-in "question" tool is waiting for interactive input (status: running)', {
        code: 'SERVE_TOOL_BLOCKED',
        tool: 'question',
        toolStatus: 'running',
        lastMessageId: 'msg_q',
        partialChars: 7,
      });
    },
  });
  t.after(() => proxy.close());

  const res = await fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-code/opencode/iceman-free',
      stream: true,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  const raw = await res.text();
  assert.equal(res.status, 200);
  assert.match(raw, /OpenCode built-in/);
  assert.match(raw, /question/);
  assert.match(raw, /waiting for interactive input/);
  assert.doesNotMatch(raw, /stopped progressing after/);
  assert.equal(chatCalls, 1, 'committed interactive-tool failure is not retried');
});
