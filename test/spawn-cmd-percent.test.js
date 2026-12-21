import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildCmdInvocation, quoteCmdArg, spawnSafe, spawnSyncSafe } from '../src/spawn.js';

const windowsOnly = { skip: process.platform !== 'win32' };

const TRICKY_ARGS = [
  '%USERNAME%',
  '%PATH%',
  '%OB_DEFINED%',
  '%OB_EVIL%',
  '100%',
  '%',
  '%%',
  '50% off 20%',
  '%~dp0',
  '%*',
  '%1',
  '!OB_DEFINED!',
  'a&b',
  'a|b',
  '<in >out',
  'x^y',
  '^^',
  '(a)',
  'x)',
  'say "hi"',
  'a "&" b',
  '"',
  '\\"',
  'a\\\\"b',
  'trailing\\',
  '',
  'hi there',
  'C:\\Users\\Some Name\\launch-settings.json',
  'tiếng Việt',
];

const NPM_CMD_SHIM = (target) =>
  [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    `  SET "_prog=${process.execPath}"`,
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*`,
    '',
  ].join('\r\n');

test('quoteCmdArg: leaves plain arguments bare and caret-escapes cmd.exe metacharacters for %* forwarding', () => {
  assert.equal(quoteCmdArg('--model'), '--model');
  assert.equal(quoteCmdArg('opencode/big-pickle'), 'opencode/big-pickle');
  assert.equal(quoteCmdArg(''), '^^^"^^^"');
  assert.equal(quoteCmdArg(undefined), '^^^"^^^"');
  assert.equal(quoteCmdArg('%USERNAME%'), '^^^"^^^%USERNAME^^^%^^^"');
  assert.equal(quoteCmdArg('100%'), '^^^"100^^^%^^^"');
  assert.equal(quoteCmdArg('!VAR!'), '^^^"^^^!VAR^^^!^^^"');
  assert.equal(quoteCmdArg('hi there'), '^^^"hi there^^^"');
  assert.equal(quoteCmdArg('a&b|c<d>e^f(g)'), '^^^"a^^^&b^^^|c^^^<d^^^>e^^^^f^^^(g^^^)^^^"');
  assert.equal(quoteCmdArg('say "hi"'), '^^^"say \\^^^"hi\\^^^"^^^"');
  assert.equal(quoteCmdArg('C:\\dir\\'), 'C:\\dir\\');
  assert.equal(quoteCmdArg('C:\\my dir\\'), '^^^"C:\\my dir\\\\^^^"');
});

test('buildCmdInvocation: no percent sign in a shim argument is left where cmd.exe can expand it', () => {
  const { file, args } = buildCmdInvocation('C:\\tools\\claude.cmd', ['-p', '%PATH% and %OB_EVIL%'], {
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
  });
  assert.equal(file, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(args[3], '""C:\\tools\\claude.cmd" -p ^^^"^^^%PATH^^^% and ^^^%OB_EVIL^^^%^^^""');
  assert.doesNotMatch(args[3], /(?<!\^)%/);
});

test('spawn helpers: non-Windows platforms still pass percent and metacharacter arguments through untouched', () => {
  const args = ['%PATH%', 'a&b', 'say "hi"', ''];

  let asyncCall = null;
  spawnSafe('/usr/local/bin/claude', args, { shell: true }, {
    platform: 'linux',
    spawnImpl: (cmd, argv, opts) => {
      asyncCall = { cmd, argv, opts };
      return new EventEmitter();
    },
  });
  assert.equal(asyncCall.cmd, '/usr/local/bin/claude');
  assert.deepEqual(asyncCall.argv, args);
  assert.equal(asyncCall.opts.shell, false);

  let syncCall = null;
  spawnSyncSafe('/opt/bin/tool.cmd', args, {}, {
    platform: 'darwin',
    spawnSyncImpl: (cmd, argv, opts) => {
      syncCall = { cmd, argv, opts };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(syncCall.cmd, '/opt/bin/tool.cmd');
  assert.deepEqual(syncCall.argv, args);
  assert.equal(syncCall.opts.shell, false);
  assert.equal(syncCall.opts.windowsVerbatimArguments, undefined);
});

test('spawn helpers: real .cmd shims receive percent patterns and metacharacters literally with no injected command', windowsOnly, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ob-spawn-percent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const capture = join(dir, 'node_modules', 'pkg', 'capture.mjs');
  await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true });
  await writeFile(capture, 'console.log(JSON.stringify(process.argv.slice(2)));');

  const plainShim = join(dir, 'plain shim.cmd');
  await writeFile(plainShim, `@echo off\r\n"${process.execPath}" "${capture}" %*\r\n`);
  const npmShim = join(dir, 'npm shim.cmd');
  await writeFile(npmShim, NPM_CMD_SHIM('node_modules\\pkg\\capture.mjs'));
  const batShim = join(dir, 'plain shim.bat');
  await writeFile(batShim, `@echo off\r\n"${process.execPath}" "${capture}" %*\r\n`);

  const env = {
    ...process.env,
    ComSpec: process.env.ComSpec || 'cmd.exe',
    OB_DEFINED: 'expanded-value',
    OB_EVIL: 'x" & echo OB_INJECTED & rem "',
  };

  for (const shim of [plainShim, npmShim, batShim]) {
    const sync = spawnSyncSafe(shim, TRICKY_ARGS, { encoding: 'utf8', env }, { env });
    assert.equal(sync.status, 0, `${shim}: ${sync.stderr}`);
    assert.doesNotMatch(sync.stdout + sync.stderr, /OB_INJECTED/, `${shim}: injected command ran`);
    assert.deepEqual(JSON.parse(sync.stdout.trim()), TRICKY_ARGS, `${shim}: spawnSyncSafe arguments changed`);

    const child = spawnSafe(shim, TRICKY_ARGS, { env, stdio: ['ignore', 'pipe', 'pipe'] }, { env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    const code = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    assert.equal(code, 0, `${shim}: ${stderr}`);
    assert.doesNotMatch(stdout + stderr, /OB_INJECTED/, `${shim}: injected command ran`);
    assert.deepEqual(JSON.parse(stdout.trim()), TRICKY_ARGS, `${shim}: spawnSafe arguments changed`);
  }
});
