import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDoctor } from '../bin/cli.js';
import { fetchOpencodeServiceCatalog, resetOpencodeCaches, runOpencodeModels, startOpencodeServer } from '../src/opencode.js';

const opencodeModule = new URL('../src/opencode.js', import.meta.url).href;
const runnerModule = new URL('../src/runner.js', import.meta.url).href;
const proxyModule = new URL('../src/proxy.js', import.meta.url).href;
const cliModule = new URL('../bin/cli.js', import.meta.url).href;
const cliPath = fileURLToPath(cliModule);

async function isolatedHome(t) {
  const root = await mkdtemp(join(tmpdir(), 'ob-92-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  await mkdir(bin, { recursive: true });
  await mkdir(home, { recursive: true });
  return { root, bin, home };
}

async function markerExecutable(path, marker) {
  if (process.platform === 'win32') {
    await writeFile(path, `@echo off\r\necho invoked>>"${marker}"\r\necho 1.2.3\r\nexit /b 0\r\n`);
  } else {
    await writeFile(path, `#!/bin/sh\nprintf 'invoked\\n' >> '${marker}'\necho 1.2.3\n`);
    await chmod(path, 0o755);
  }
}

test('doctor is read-only and never starts version probes or a catalog server by default', async (t) => {
  resetOpencodeCaches();
  t.after(() => resetOpencodeCaches());
  const { root, bin, home } = await isolatedHome(t);
  const marker = join(root, 'spawned.txt');
  const ext = process.platform === 'win32' ? '.cmd' : '';
  await markerExecutable(join(bin, `opencode${ext}`), marker);
  const claude = join(bin, `claude${ext}`);
  await markerExecutable(claude, marker);
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(root, 'appdata'),
    LOCALAPPDATA: join(root, 'localappdata'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'),
    XDG_STATE_HOME: join(root, 'state'),
    PATH: `${bin}${delimiter}${process.env.PATH || ''}`,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    CLAUDE_PATH: claude,
    OPENBRIDGE_ZEN_API_KEY: 'test-key-for-local-fixture',
    OPENBRIDGE_LIVE_CATALOG: '1',
    OPENBRIDGE_OFFLINE: '0',
    OPENCODE_SERVICE_JSON: join(root, 'missing-service.json'),
  };
  await runDoctor({ env });
  const cli = spawn(process.execPath, [cliPath, 'doctor', '--json'], { cwd: root, env, windowsHide: true });
  let stdout = '';
  let stderr = '';
  cli.stdout.on('data', (chunk) => { stdout += chunk; });
  cli.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve, reject) => {
    cli.once('error', reject);
    cli.once('close', resolve);
  });
  assert.ok([0, 1].includes(code), stderr);
  assert.ok(Array.isArray(JSON.parse(stdout).checks));
  assert.equal(existsSync(marker), false, 'doctor must not spawn opencode or claude');
});

test('live catalog forwards its caller timeout to an opencode serve startup', async (t) => {
  resetOpencodeCaches();
  t.after(() => resetOpencodeCaches());
  const { root, home } = await isolatedHome(t);
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, signalCode: null,
    kill() {},
  });
  const watchdog = setTimeout(() => child.emit('error', new Error('test watchdog expired')), 500);
  try {
    const result = await fetchOpencodeServiceCatalog({
      homedir: home,
      env: { HOME: home, USERPROFILE: home, XDG_STATE_HOME: join(root, 'state') },
      discovery: { auth: { opencode: { type: 'api', key: 'fixture-key' } } },
      binary: 'opencode',
      platform: 'win32',
      spawnImpl: () => child,
      timeoutMs: 40,
      forceRefresh: true,
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /within 40ms/);
  } finally {
    clearTimeout(watchdog);
  }
});

test('models and serve errors terminate an already-spawned child', async () => {
  for (const kind of ['models', 'serve']) {
    let killed = 0;
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, signalCode: null,
      kill() { killed += 1; },
    });
    const spawnImpl = () => {
      queueMicrotask(() => child.emit('error', new Error('fixture child error')));
      return child;
    };
    if (kind === 'models') {
      const result = await runOpencodeModels({ binary: 'opencode', platform: 'win32', spawnImpl });
      assert.equal(result.ok, false);
    } else {
      await assert.rejects(startOpencodeServer({ binary: 'opencode', platform: 'win32', spawnImpl }), /fixture child error/);
    }
    assert.equal(killed, 1, `${kind} error must terminate the child`);
  }
});

function alive(pid) {
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux' && /^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'))) return false;
    return true;
  } catch { return false; }
}

test('the --list CLI terminates its models process on an unhandled signal', { timeout: 15000 }, async (t) => {
  const { root, bin, home } = await isolatedHome(t);
  const pidFile = join(root, 'list-child.pid');
  const fixture = join(root, 'opencode-fixture.cjs');
  const binary = join(bin, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  await writeFile(fixture, `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
  if (process.platform === 'win32') {
    await writeFile(binary, `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`);
  } else {
    await writeFile(binary, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`);
    await chmod(binary, 0o755);
  }
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(root, 'appdata'), LOCALAPPDATA: join(root, 'localappdata'),
    XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'), XDG_CACHE_HOME: join(root, 'cache'),
    XDG_STATE_HOME: join(root, 'state'), PATH: `${bin}${delimiter}${process.env.PATH || ''}`, PATHEXT: '.COM;.EXE;.BAT;.CMD',
    OPENBRIDGE_ZEN_API_KEY: 'fixture-key', OPENBRIDGE_LIVE_CATALOG: '0', OPENBRIDGE_OFFLINE: '0',
  };
  const parentCode = `
    import { existsSync } from 'node:fs';
    process.argv = [process.execPath, ${JSON.stringify(cliPath)}, '--list'];
    setTimeout(() => process.exit(9), 8000);
    const poll = setInterval(() => { if (existsSync(${JSON.stringify(pidFile)})) { clearInterval(poll); process.emit('SIGTERM'); } }, 10);
    await import(${JSON.stringify(cliModule)});
  `;
  const parent = spawn(process.execPath, ['--input-type=module', '-e', parentCode], { cwd: root, env, stdio: 'ignore', windowsHide: true });
  let pid;
  t.after(() => {
    if (parent.exitCode == null && parent.signalCode == null) parent.kill('SIGKILL');
    if (pid && alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ } }
  });
  const exit = await new Promise((resolve, reject) => {
    parent.once('error', reject);
    parent.once('exit', (code, signal) => resolve({ code, signal }));
  });
  assert.notEqual(exit.code, 9, 'the CLI ignored the signal until the watchdog');
  assert.ok(exit.code !== 0 || exit.signal, JSON.stringify(exit));
  pid = Number(await readFile(pidFile, 'utf8'));
  const deadline = Date.now() + 3000;
  while (alive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(alive(pid), false, 'the --list models child survived');
});

test('normal parent exit terminates an owned models child', { timeout: 15000 }, async (t) => {
  const { root } = await isolatedHome(t);
  const pidFile = join(root, 'child.pid');
  let pid = null;
  t.after(() => {
    if (pid && alive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
    }
  });
  const childCode = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const parentCode = `
    import { existsSync } from 'node:fs';
    import { runOpencodeModels } from ${JSON.stringify(opencodeModule)};
    void runOpencodeModels({ binary: process.execPath, argv: ['-e', ${JSON.stringify(childCode)}], timeoutMs: 10000 });
    const poll = setInterval(() => { if (existsSync(${JSON.stringify(pidFile)})) { clearInterval(poll); process.exit(0); } }, 10);
    setTimeout(() => process.exit(4), 5000);
  `;
  const parent = spawn(process.execPath, ['--input-type=module', '-e', parentCode], { stdio: 'ignore', windowsHide: true });
  const exit = await new Promise((resolve, reject) => {
    parent.once('error', reject);
    parent.once('exit', (code, signal) => resolve({ code, signal }));
  });
  assert.deepEqual(exit, { code: 0, signal: null });
  pid = Number(await readFile(pidFile, 'utf8'));
  assert.ok(Number.isInteger(pid) && pid > 0);
  const deadline = Date.now() + 3000;
  while (alive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(alive(pid), false, 'models child outlived its parent');
});

test('a handled signal terminates an owned models child without replacing the host handler', { timeout: 25000 }, async (t) => {
  const { root } = await isolatedHome(t);
  const pidFile = join(root, 'signal-child.pid');
  const resultFile = join(root, 'signal-result.json');
  const childCode = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const parentCode = `
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { runOpencodeModels } from ${JSON.stringify(opencodeModule)};
    let handled = 0;
    process.on('SIGTERM', () => { handled += 1; });
    void runOpencodeModels({ binary: process.execPath, argv: ['-e', ${JSON.stringify(childCode)}], timeoutMs: 20000 });
    const poll = setInterval(() => {
      if (!existsSync(${JSON.stringify(pidFile)})) return;
      clearInterval(poll);
      const pid = Number(readFileSync(${JSON.stringify(pidFile)}, 'utf8'));
      process.emit('SIGTERM');
      const until = Date.now() + 5000;
      const check = setInterval(() => {
        let alive = true;
        try { process.kill(pid, 0); } catch { alive = false; }
        if (alive && Date.now() < until) return;
        clearInterval(check);
        writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({ alive, handled }));
        if (alive) { try { process.kill(pid, 'SIGKILL'); } catch {} }
        process.exit(0);
      }, 25);
    }, 10);
    setTimeout(() => process.exit(4), 15000);
  `;
  const parent = spawn(process.execPath, ['--input-type=module', '-e', parentCode], { stdio: 'ignore', windowsHide: true });
  const exit = await new Promise((resolve, reject) => {
    parent.once('error', reject);
    parent.once('exit', (code, signal) => resolve({ code, signal }));
  });
  assert.deepEqual(exit, { code: 0, signal: null });
  assert.deepEqual(JSON.parse(await readFile(resultFile, 'utf8')), { alive: false, handled: 1 });
});

test('runClaude escalates a forwarded signal when the child ignores it', { timeout: 10000 }, async () => {
  const parentCode = `
    import { EventEmitter } from 'node:events';
    import { runClaude } from ${JSON.stringify(runnerModule)};
    const child = Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null, killed: false });
    const signals = [];
    child.kill = (signal) => { signals.push(signal); child.killed = true; return true; };
    const result = runClaude({ execPath: 'fake', platform: 'linux', spawnImpl: () => child });
    process.emit('SIGTERM');
    setTimeout(() => { child.emit('exit', null, 'SIGKILL'); }, 1800);
    await result;
    console.log(JSON.stringify(signals));
  `;
  const parent = spawn(process.execPath, ['--input-type=module', '-e', parentCode], { windowsHide: true });
  let stdout = '';
  parent.stdout.on('data', (chunk) => { stdout += chunk; });
  const exit = await new Promise((resolve, reject) => {
    parent.once('error', reject);
    parent.once('close', (code, signal) => resolve({ code, signal }));
  });
  assert.deepEqual(exit, { code: 0, signal: null });
  assert.deepEqual(JSON.parse(stdout), ['SIGTERM', 'SIGKILL']);
});

test('serve startup abort and an error after readiness each terminate at most once', async () => {
  for (const mode of ['abort', 'ready-error']) {
    let killed = 0;
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, signalCode: null,
      kill() { killed += 1; },
    });
    const controller = new AbortController();
    const pending = startOpencodeServer({
      binary: 'opencode', platform: 'win32', signal: controller.signal, spawnImpl: () => child,
    });
    if (mode === 'abort') {
      controller.abort();
      await assert.rejects(pending, /startup aborted/);
      child.stdout.emit('data', Buffer.from('server listening on http://127.0.0.1:1234 server password pw'));
      child.emit('error', new Error('late error'));
    } else {
      child.stdout.emit('data', Buffer.from('server listening on http://127.0.0.1:1234 server password pw'));
      const server = await pending;
      child.emit('error', new Error('after readiness'));
      assert.equal(server.exited, true);
      server.close();
    }
    assert.equal(killed, 1, mode);
  }
});

test('owned-child hooks remain through concurrent children and are removed after the last exit', async (t) => {
  const { root } = await isolatedHome(t);
  const release = join(root, 'release-second');
  const events = ['exit', 'uncaughtExceptionMonitor', 'SIGINT', 'SIGTERM', 'SIGHUP'];
  const before = events.map((event) => process.listenerCount(event));
  const first = runOpencodeModels({ binary: process.execPath, argv: ['-e', 'setTimeout(() => console.log("opencode/one"), 50)'] });
  const secondCode = `const fs = require('node:fs'); const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); console.log('opencode/two'); } }, 10);`;
  const second = runOpencodeModels({ binary: process.execPath, argv: ['-e', secondCode] });
  try {
    assert.equal((await first).ok, true);
    assert.deepEqual(events.map((event) => process.listenerCount(event)), before.map((n) => n + 1));
  } finally {
    await writeFile(release, 'release');
  }
  assert.equal((await second).ok, true);
  assert.deepEqual(events.map((event) => process.listenerCount(event)), before);
});

test('models and serve children are killed on parent exit, crash, and an unhandled signal', { timeout: 30000 }, async (t) => {
  const { root } = await isolatedHome(t);
  const pids = [];
  t.after(() => {
    for (const pid of pids) if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ } }
  });
  for (const kind of ['models', 'serve']) {
    for (const mode of ['exit', 'crash', 'signal']) {
      const pidFile = join(root, `${kind}-${mode}.pid`);
      const childCode = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.stdout.write('server listening on http://127.0.0.1:1234 server password pw\\n'); setInterval(() => {}, 1000);`;
      const action = mode === 'exit' ? 'process.exit(0)' : mode === 'crash' ? `throw new Error('intentional crash')` : `process.emit('SIGTERM')`;
      const parentCode = `
        import { existsSync } from 'node:fs';
        import { spawn } from 'node:child_process';
        import { runOpencodeModels, startOpencodeServer } from ${JSON.stringify(opencodeModule)};
        const code = ${JSON.stringify(childCode)};
        if (${JSON.stringify(kind)} === 'models') {
          void runOpencodeModels({ binary: process.execPath, argv: ['-e', code], timeoutMs: 10000 });
          while (!existsSync(${JSON.stringify(pidFile)})) await new Promise((r) => setTimeout(r, 10));
        } else {
          await startOpencodeServer({ binary: process.execPath, spawnImpl: (_file, _args, opts) => spawn(process.execPath, ['-e', code], opts), timeoutMs: 5000 });
        }
        ${action};
      `;
      const parent = spawn(process.execPath, ['--input-type=module', '-e', parentCode], { stdio: 'ignore', windowsHide: true });
      const exit = await new Promise((resolve, reject) => {
        parent.once('error', reject);
        parent.once('exit', (code, signal) => resolve({ code, signal }));
      });
      assert.equal(mode === 'exit' ? exit.code === 0 : exit.code !== 0 || exit.signal !== null, true, `${kind}/${mode}: ${JSON.stringify(exit)}`);
      const pid = Number(await readFile(pidFile, 'utf8'));
      pids.push(pid);
      const deadline = Date.now() + 3000;
      while (alive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(alive(pid), false, `${kind}/${mode} child survived parent`);
    }
  }
});

test('parent exit kills an owned models child and its descendant', { timeout: 15000 }, async (t) => {
  const { root } = await isolatedHome(t);
  const childFile = join(root, 'tree-child.pid');
  const grandchildFile = join(root, 'tree-grandchild.pid');
  const pids = [];
  t.after(() => {
    for (const pid of pids) if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ } }
  });
  const grandchildCode = `require('node:fs').writeFileSync(${JSON.stringify(grandchildFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const childCode = `
    const { spawn } = require('node:child_process');
    require('node:fs').writeFileSync(${JSON.stringify(childFile)}, String(process.pid));
    spawn(process.execPath, ['-e', ${JSON.stringify(grandchildCode)}], { stdio: 'ignore', windowsHide: true });
    setInterval(() => {}, 1000);
  `;
  const parentCode = `
    import { existsSync } from 'node:fs';
    import { runOpencodeModels } from ${JSON.stringify(opencodeModule)};
    void runOpencodeModels({ binary: process.execPath, argv: ['-e', ${JSON.stringify(childCode)}], timeoutMs: 10000 });
    while (!existsSync(${JSON.stringify(childFile)}) || !existsSync(${JSON.stringify(grandchildFile)})) await new Promise((r) => setTimeout(r, 10));
    process.exit(0);
  `;
  const parent = spawn(process.execPath, ['--input-type=module', '-e', parentCode], { stdio: 'ignore', windowsHide: true });
  const exit = await new Promise((resolve, reject) => {
    parent.once('error', reject);
    parent.once('exit', (code, signal) => resolve({ code, signal }));
  });
  assert.deepEqual(exit, { code: 0, signal: null });
  pids.push(Number(await readFile(childFile, 'utf8')), Number(await readFile(grandchildFile, 'utf8')));
  const deadline = Date.now() + 3000;
  while (pids.some(alive) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(pids.filter(alive), [], 'an owned process survived its parent');
});

test('a real POSIX termination signal preserves signal exit and kills the owned child', { skip: process.platform === 'win32', timeout: 15000 }, async (t) => {
  const { root } = await isolatedHome(t);
  const pidFile = join(root, 'posix-signal.pid');
  let pid;
  t.after(() => { if (pid && alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ } } });
  const childCode = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const parentCode = `
    import { runOpencodeModels } from ${JSON.stringify(opencodeModule)};
    void runOpencodeModels({ binary: process.execPath, argv: ['-e', ${JSON.stringify(childCode)}], timeoutMs: 10000 });
  `;
  const parent = spawn(process.execPath, ['--input-type=module', '-e', parentCode], { stdio: 'ignore' });
  const deadline = Date.now() + 5000;
  while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  pid = Number(await readFile(pidFile, 'utf8'));
  parent.kill('SIGTERM');
  const exit = await new Promise((resolve, reject) => {
    parent.once('error', reject);
    parent.once('exit', (code, signal) => resolve({ code, signal }));
  });
  assert.deepEqual(exit, { code: null, signal: 'SIGTERM' });
  const until = Date.now() + 3000;
  while (alive(pid) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(alive(pid), false);
});

test('proxy close keeps its bounded startup wait alive without other referenced handles', { timeout: 10000 }, async (t) => {
  const { root } = await isolatedHome(t);
  const resultFile = join(root, 'proxy-closed');
  const parentCode = `
    import http from 'node:http';
    import { writeFileSync } from 'node:fs';
    import { startProxy } from ${JSON.stringify(proxyModule)};
    let started;
    const startedPromise = new Promise((resolve) => { started = resolve; });
    const proxy = await startProxy({
      providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'fixture-key', compat: 'openai' }]]),
      defaultRoute: { provider: 'opencode', modelId: 'iceman-free' },
      models: [{ id: 'opencode/iceman-free', provider: 'opencode', modelId: 'iceman-free', free: true }],
      freeLaneBases: ['https://inference.test/v1'], gatewayRetryDelayMs: 0, serveToolBridge: false,
      fetchImpl: async () => new Response(JSON.stringify({ type: 'error', error: { type: 'internal', message: 'busy' } }), { status: 503 }),
      startOpencodeServerImpl: () => { started(); return new Promise(() => {}); },
    });
    let serverSocket;
    let clientSocket;
    proxy.server.on('connection', (socket) => { serverSocket = socket; });
    const request = http.request({ host: '127.0.0.1', port: proxy.port, method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json' } });
    request.on('socket', (socket) => { clientSocket = socket; });
    request.on('error', () => {});
    request.end(JSON.stringify({ model: 'claude-code/opencode/iceman-free', stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }));
    await startedPromise;
    proxy.server.unref();
    serverSocket.unref();
    clientSocket.unref();
    await proxy.close();
    writeFileSync(${JSON.stringify(resultFile)}, 'closed');
  `;
  const parent = spawn(process.execPath, ['--input-type=module', '-e', parentCode], { stdio: 'ignore', windowsHide: true });
  const exit = await new Promise((resolve, reject) => {
    parent.once('error', reject);
    parent.once('exit', (code, signal) => resolve({ code, signal }));
  });
  assert.deepEqual(exit, { code: 0, signal: null });
  assert.equal(await readFile(resultFile, 'utf8'), 'closed');
});

test('runClaude closes the proxy when spawning throws', async () => {
  const { runClaude } = await import('../src/runner.js');
  let closed = 0;
  const code = await runClaude({ execPath: 'fake', spawnImpl: () => { throw new Error('spawn failed'); }, proxyClose: () => { closed += 1; } });
  assert.equal(code, 127);
  assert.equal(closed, 1);
});
