import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildClaudeEnv,
  buildStatusLineSettings,
  createLaunchSettings,
  readClaudeUserSettings,
} from '../src/runner.js';

test('launch settings merge statusLine with model precedence and cleanup', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ob-context-launch-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { XDG_CACHE_HOME: join(home, 'cache') };
  const statusLine = buildStatusLineSettings({ url: 'http://127.0.0.1:1234/s/token', tabId: 'a1b2' });
  assert.equal(statusLine.type, 'command');
  assert.match(statusLine.command, /statusline\.js/);
  assert.match(statusLine.command, /http:\/\/127\.0\.0\.1:1234\/s\/token/);
  assert.match(statusLine.command, /--tab ["']a1b2["']/);

  const launch = createLaunchSettings({
    model: 'claude-code/p/m',
    extraSettings: { statusLine },
    env,
    homedir: home,
    pid: 111,
    now: 1700000000000,
  });
  assert.ok(launch);
  const parsed = JSON.parse(await readFile(launch.path, 'utf8'));
  assert.equal(parsed.model, 'claude-code/p/m');
  assert.deepEqual(parsed.statusLine, statusLine);
  launch.cleanup();

  const statusOnly = createLaunchSettings({
    model: null,
    allowEmpty: false,
    extraSettings: { statusLine },
    env,
    homedir: home,
    pid: 112,
    now: 1700000000001,
  });
  assert.ok(statusOnly, 'statusLine is enough to require isolated launch settings');
  assert.deepEqual(JSON.parse(await readFile(statusOnly.path, 'utf8')), { statusLine });
  statusOnly.cleanup();
});

test('buildClaudeEnv scopes base URL with tabToken and preserves root default', () => {
  const scoped = buildClaudeEnv({ env: {}, port: 4321, model: 'm', tabToken: 'abcdefghijklmnopqrstuv' });
  assert.equal(scoped.ANTHROPIC_BASE_URL, 'http://127.0.0.1:4321/s/abcdefghijklmnopqrstuv');
  const legacy = buildClaudeEnv({ env: {}, port: 4321, model: 'm' });
  assert.equal(legacy.ANTHROPIC_BASE_URL, 'http://127.0.0.1:4321');
});

test('readClaudeUserSettings reads custom statusLine without modification', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ob-context-user-settings-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const customStatusLine = { type: 'command', command: 'echo custom' };
  const parsed = await import('node:fs/promises').then(({ mkdir, writeFile }) =>
    mkdir(join(home, '.claude'), { recursive: true }).then(() =>
      writeFile(join(home, '.claude', 'settings.json'), JSON.stringify({ statusLine: customStatusLine }))));
  void parsed;
  const settings = readClaudeUserSettings({ env: {}, homedir: home });
  assert.deepEqual(settings.statusLine, customStatusLine);
});
