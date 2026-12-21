// src/spawn.js — cross-platform child_process helpers.
//
// Node 22+ emits [DEP0190] when `spawn(bin, argsArray, { shell: true })` is
// called. Windows npm shims are `.cmd`/`.bat` scripts that cannot be executed
// directly by CreateProcess, so instead of mixing `args` with `shell: true` we
// invoke `cmd.exe /d /s /c <quoted command>` ourselves with `shell: false`.
// All other binaries (and every non-Windows platform) spawn directly with
// `shell: false`.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

/** Resolve an extensionless Windows npm shim to its executable sibling. */
export function resolveExecutablePath(binary, platform = process.platform) {
  if (!binary) return binary;
  const raw = String(binary);
  if (platform !== 'win32') return raw;
  if (/\.(exe|cmd|bat|com)$/i.test(raw)) return raw;
  for (const ext of ['.exe', '.cmd', '.bat', '.com']) {
    try {
      if (existsSync(raw + ext)) return raw + ext;
    } catch {
      /* ignore unreadable path */
    }
  }
  return raw;
}

const CMD_SPECIAL_CHARS = /[\s"&|<>^()%!]/;
const CMD_META_CHARS = /([()%!^"<>&|])/g;

/** Quote one argument for a command line interpreted by cmd.exe. */
export function quoteCmdArg(arg) {
  const s = String(arg ?? '');
  if (s !== '' && !CMD_SPECIAL_CHARS.test(s)) return s;
  const quoted = `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  return quoted.replace(CMD_META_CHARS, '^^^$1');
}

/** Build the { file, args } invocation for a Windows .cmd/.bat shim. */
export function buildCmdInvocation(binary, args = [], env = process.env) {
  const comspec = env?.ComSpec || env?.COMSPEC || 'cmd.exe';
  const exe = `"${String(binary).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  const quotedArgs = (args || []).map((a) => quoteCmdArg(a));
  const fullCommand = [exe, ...quotedArgs].join(' ');
  return {
    file: comspec,
    args: ['/d', '/s', '/c', `"${fullCommand}"`],
  };
}

function splitMeta(options = {}, meta = {}) {
  const env = meta.env || options.env || process.env;
  const platform = meta.platform || process.platform;
  return { env, platform };
}

/**
 * Never let a caller re-enable `shell`: mixing an args array with shell:true is
 * exactly what triggers Node's DEP0190 warning (and its injection hazard).
 */
function withoutShell(options = {}) {
  const { shell: _shell, ...rest } = options;
  return rest;
}

export function spawnSafe(binary, args = [], options = {}, meta = {}) {
  const { env, platform } = splitMeta(options, meta);
  const spawnImpl = meta.spawnImpl || spawn;
  const exe = resolveExecutablePath(binary, platform);
  const base = withoutShell(options);
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(String(exe))) {
    const invocation = buildCmdInvocation(exe, args, env);
    return spawnImpl(invocation.file, invocation.args, {
      ...base,
      shell: false,
      windowsVerbatimArguments: true,
      windowsHide: base.windowsHide ?? true,
    });
  }
  return spawnImpl(exe, args, {
    ...base,
    shell: false,
    ...(platform === 'win32' ? { windowsHide: base.windowsHide ?? true } : {}),
  });
}

export function spawnSyncSafe(binary, args = [], options = {}, meta = {}) {
  const { env, platform } = splitMeta(options, meta);
  const spawnSyncImpl = meta.spawnSyncImpl || spawnSync;
  const exe = resolveExecutablePath(binary, platform);
  const base = withoutShell(options);
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(String(exe))) {
    const invocation = buildCmdInvocation(exe, args, env);
    return spawnSyncImpl(invocation.file, invocation.args, {
      ...base,
      shell: false,
      windowsVerbatimArguments: true,
      windowsHide: base.windowsHide ?? true,
    });
  }
  return spawnSyncImpl(exe, args, {
    ...base,
    shell: false,
    ...(platform === 'win32' ? { windowsHide: base.windowsHide ?? true } : {}),
  });
}
