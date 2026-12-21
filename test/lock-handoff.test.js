import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeSettingsGuard } from '../src/runner.js';
import { updateOpenbridgeStateAsync } from '../src/opencode.js';

async function fixture(t) {
  const home = await fs.mkdtemp(join(tmpdir(), 'ob-handoff-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const file = join(home, 'settings.json');
  const lock = `${file}.openbridge.lock`;
  const env = { CLAUDE_CONFIG_DIR: home, XDG_CACHE_HOME: home };
  return { home, env, file, lock };
}

const gateway = JSON.stringify({ model: 'claude-code/google/example', theme: 'dark' });

test('a slow live settings owner outlasts the legacy empty-lock threshold', async (t) => {
  const { env, file, lock } = await fixture(t);
  await fs.writeFile(file, gateway);
  const other = `${process.pid} capturing\n`;
  await fs.writeFile(lock, other);
  const old = new Date(Date.now() - 10000);
  await fs.utimes(lock, old, old);
  createClaudeSettingsGuard({ env });
  assert.equal(await fs.readFile(file, 'utf8'), gateway);
  assert.equal(await fs.readFile(lock, 'utf8'), other);
});

test('a displaced async writer cannot commit its older snapshot', async (t) => {
  const { env, home } = await fixture(t);
  const file = join(home, 'openbridge', 'state.json');
  const lock = `${file}.lock`;
  const successor = `${process.pid} replacement\n`;
  const ok = await updateOpenbridgeStateAsync(async () => {
    await fs.unlink(lock);
    await fs.writeFile(lock, successor, { flag: 'wx' });
    await fs.writeFile(file, '{"winner":true}');
    return { winner: false };
  }, { env });
  assert.equal(ok, false);
  assert.equal(await fs.readFile(file, 'utf8'), '{"winner":true}');
  assert.equal(await fs.readFile(lock, 'utf8'), successor);
});

test('settings cleanup skips capture and writing when another owner holds the lock', async (t) => {
  const { env, file, lock } = await fixture(t);
  const captured = [];
  const guard = createClaudeSettingsGuard({ env, onSelectedGatewayModel: (id) => captured.push(id) });
  await fs.writeFile(file, gateway);
  const other = `${process.pid} other\n`;
  await fs.writeFile(lock, other);
  guard.cleanup();
  assert.deepEqual(captured, []);
  assert.equal(await fs.readFile(file, 'utf8'), gateway);
  assert.equal(await fs.readFile(lock, 'utf8'), other);
});

test('settings cleanup leaves a same-PID successor and its edits intact', async (t) => {
  const { env, file, lock } = await fixture(t);
  const successor = `${process.pid} replacement\n`;
  const edited = JSON.stringify({ model: 'sonnet', theme: 'light' });
  let token;
  const guard = createClaudeSettingsGuard({
    env,
    onSelectedGatewayModel() {
      token = readFileSync(lock, 'utf8');
      unlinkSync(lock);
      writeFileSync(lock, successor, { flag: 'wx' });
      writeFileSync(file, edited);
    },
  });
  await fs.writeFile(file, gateway);
  guard.cleanup();
  assert.equal(await fs.readFile(file, 'utf8'), edited);
  assert.equal(await fs.readFile(lock, 'utf8'), successor);
  assert.equal(token.trim().split(' ')[0], String(process.pid));
  assert.match(token, /^\d+ [\da-f-]{36}\n$/);
});

test('settings guard reclaims an abandoned empty lock left by an older launcher', async (t) => {
  const { env, file, lock } = await fixture(t);
  await fs.writeFile(file, gateway);
  await fs.writeFile(lock, '');
  const old = new Date(Date.now() - 120000);
  await fs.utimes(lock, old, old);
  createClaudeSettingsGuard({ env });
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { theme: 'dark' });
  await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
});

for (const reacquired of [false, true]) {
  test(`async stale reclaim preserves a replacement when the path is ${reacquired ? 'reclaimed' : 'free'}`, async (t) => {
    const { home, env } = await fixture(t);
    const dir = join(home, 'openbridge');
    await fs.mkdir(dir);
    const lock = join(dir, 'state.json.lock');
    await fs.writeFile(lock, '');
    let now = Date.now();
    const old = new Date(now - 120000);
    await fs.utimes(lock, old, old);
    t.mock.method(Date, 'now', () => now);
    const rename = fs.rename;
    let moved;
    const mock = t.mock.method(fs, 'rename', async (from, to) => {
      if (from !== lock || moved) return rename(from, to);
      // A new writer takes the path just before the stale move, and a
      // third writer may take it again before the attempted restore.
      await fs.unlink(lock);
      await fs.writeFile(lock, 'second', { flag: 'wx' });
      await rename(from, to);
      moved = to;
      if (reacquired) await fs.writeFile(lock, 'third', { flag: 'wx' });
      now += 20000; // stop this waiter after its first recovery attempt
    });
    syncBuiltinESMExports();
    t.after(() => {
      mock.mock.restore();
      syncBuiltinESMExports();
    });
    const ok = await updateOpenbridgeStateAsync(() => ({ saved: true }), { env });
    assert.ok(moved);
    assert.equal(ok, false);
    assert.equal(await fs.readFile(lock, 'utf8'), reacquired ? 'third' : 'second');
    if (reacquired) assert.equal(await fs.readFile(moved, 'utf8'), 'second');
    else await assert.rejects(fs.stat(moved), { code: 'ENOENT' });
    await assert.rejects(fs.stat(join(dir, 'state.json')), { code: 'ENOENT' });
  });
}
