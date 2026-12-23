import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { readSessionModel, readSessionModelAsync, rememberSessionModelAsync, updateOpenbridgeState } from '../src/opencode.js';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'ob-state-lock-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, 'openbridge');
  await mkdir(dir);
  return { env: { XDG_CACHE_HOME: home }, dir, lock: join(dir, 'state.json.lock') };
}

test('sync reclaim waits for the owner that replaced a dead lock during the PID probe', async (t) => {
  const { env, lock } = await fixture(t);
  await writeFile(lock, '101 old\n');
  const probes = [];
  let observed;
  t.mock.method(process, 'kill', (pid, signal) => {
    probes.push([pid, signal]);
    if (pid === 101) {
      unlinkSync(lock);
      writeFileSync(lock, '102 new\n', { flag: 'wx' });
      throw Object.assign(new Error('owner exited'), { code: 'ESRCH' });
    }
    // The new owner releases voluntarily when the waiter next polls it.
    observed = readFileSync(lock, 'utf8');
    unlinkSync(lock);
    return true;
  });

  assert.equal(updateOpenbridgeState(() => ({ saved: true }), { env }), true);
  assert.deepEqual(probes, [[101, 0], [102, 0]]);
  assert.equal(observed, '102 new\n');
});

test('sync release leaves a replacement with the same PID and another token intact', async (t) => {
  const { env, lock } = await fixture(t);
  const replacement = `${process.pid} replacement\n`;
  assert.equal(updateOpenbridgeState(() => {
    unlinkSync(lock);
    writeFileSync(lock, replacement, { flag: 'wx' });
    return false;
  }, { env }), false);
  assert.equal(await readFile(lock, 'utf8'), replacement);
});

test('sync reclaim removes an abandoned empty lock and cleans up after writing', async (t) => {
  const { env, dir, lock } = await fixture(t);
  await writeFile(lock, '');
  const old = new Date(Date.now() - 120000);
  await utimes(lock, old, old);
  assert.equal(updateOpenbridgeState(() => ({ saved: true }), { env }), true);
  assert.deepEqual(await readdir(dir), ['state.json']);
});

for (const [mode, read, nextRead] of [
  ['sync', readSessionModel, readSessionModelAsync],
  ['async', readSessionModelAsync, readSessionModel],
]) {
  test(`${mode} state read does not cache old pins under a replacement file's metadata`, async (t) => {
    const { env, dir } = await fixture(t);
    const file = join(dir, 'state.json');
    const old = JSON.stringify({ sessions: { tab: 'google/old' } });
    await writeFile(file, old);
    await writeFile(file + '.tmp', JSON.stringify({ sessions: { tab: 'google/replacement' } }));

    // Simulate another process committing after the bytes were read, before cache insertion.
    const parse = JSON.parse;
    let replaced = false;
    t.mock.method(JSON, 'parse', (text, reviver) => {
      const data = parse(text, reviver);
      if (!replaced && text === old) {
        renameSync(file + '.tmp', file);
        replaced = true;
      }
      return data;
    });

    await read('tab', { env });
    assert.ok(replaced);
    assert.equal((await nextRead('tab', { env })).model, 'claude-code/google/replacement');
  });
}

test('sync and async writers preserve all session pins and unrelated state', async (t) => {
  const { env, dir } = await fixture(t);
  assert.equal(updateOpenbridgeState(() => ({ favorites: ['keep'] }), { env }), true);
  const url = new URL('../src/opencode.js', import.meta.url).href;
  const child = `import { rememberSessionModel } from ${JSON.stringify(url)};
    if (!rememberSessionModel(JSON.parse(process.argv[1]))) process.exitCode = 1;`;
  const run = promisify(execFile);
  const pins = Array.from({ length: 10 }, (_, i) => ({ sessionId: `s${i}`, model: `google/m${i}`, env }));
  await Promise.all(pins.map(async (pin, i) => {
    if (i % 2 === 0) {
      await run(process.execPath, ['--input-type=module', '-e', child, JSON.stringify(pin)]);
    } else {
      assert.equal(await rememberSessionModelAsync(pin), true);
    }
  }));
  const state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
  assert.deepEqual(state.favorites, ['keep']);
  assert.equal(state.revision, pins.length);
  assert.equal(Object.keys(state.sessions).length, pins.length);
  for (const { sessionId, model } of pins) {
    assert.equal(state.sessions[sessionId].model, `claude-code/${model}`);
    assert.equal(state.sessions[sessionId].revision, 1);
  }
});
