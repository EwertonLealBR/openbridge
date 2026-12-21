// src/runner.js — scoped child-process launcher for the `claude` CLI.
//
// Finds claude on PATH (or CLAUDE_PATH), spawns it with stdio inherited and a
// tightly scoped environment pointing at the ephemeral local proxy, forwards
// signals, and guarantees proxy shutdown when claude exits.

import { spawnSafe, spawnSyncSafe } from './spawn.js';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { constants as osConstants } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Locate the claude executable. Returns null when not installed. */
export function findClaudeExecutable({ env = process.env, platform = process.platform } = {}) {
  if (env.CLAUDE_PATH) {
    try {
      if (statSync(env.CLAUDE_PATH).isFile()) return env.CLAUDE_PATH;
    } catch {
      /* fall through to PATH scan */
    }
  }
  const pathStr = env.PATH || '';
  const exts =
    platform === 'win32'
      ? ['', ...(env.PATHEXT || '').split(';').filter(Boolean).map((e) => e.toLowerCase())]
      : [''];
  const seen = new Set();
  for (const dir of pathStr.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, `claude${ext}`);
      const key = platform === 'win32' ? p.toLowerCase() : p;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        if (statSync(p).isFile()) return p;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

export function claudeNotFoundHint() {
  return [
    'Claude Code CLI not found on PATH.',
    '',
    'Install it with one of:',
    '  npm install -g @anthropic-ai/claude-code',
    '  brew install claude-code        (macOS)',
    '  see https://docs.claude.com/en/docs/claude-code/setup',
    '',
    'If claude is installed somewhere not on PATH, set CLAUDE_PATH to the executable.',
  ].join('\n');
}

/** True when the forwarded claude args already choose a model. */
export function hasModelFlag(args = []) {
  return (args || []).some((a) => a === '--model' || a === '-m' || a.startsWith('--model='));
}

/** True when the forwarded claude args already provide `--settings`. */
export function hasSettingsFlag(args = []) {
  return (args || []).some(
    (a) => a === '--settings' || a === '-settings' || a.startsWith('--settings=') || a.startsWith('-settings='),
  );
}

/**
 * True when claude is resuming an existing conversation. In that case the
 * transcript's own model (the user's last /model pick) must win, so neither
 * ANTHROPIC_MODEL nor `--model` may be injected.
 */
export function hasResumeFlag(args = []) {
  return (args || []).some(
    (a) =>
      a === '--resume' ||
      a === '-r' ||
      a === '-c' ||
      a === '--continue' ||
      a.startsWith('--resume=') ||
      a.startsWith('-r=') ||
      a.startsWith('--continue='),
  );
}

/**
 * Explicit session id from `--resume <id>` / `-r <id>` / `--resume=<id>`.
 * Returns null for `--continue`, `-c`, or a bare `--resume` picker.
 */
export function extractResumeSessionId(args = []) {
  const list = args || [];
  for (let i = 0; i < list.length; i++) {
    const a = String(list[i] || '');
    if (a.startsWith('--resume=')) {
      const v = a.slice('--resume='.length).trim();
      return v || null;
    }
    if (a.startsWith('-r=')) {
      const v = a.slice('-r='.length).trim();
      return v || null;
    }
    if (a === '--resume' || a === '-r') {
      const next = list[i + 1];
      if (typeof next === 'string' && next && !next.startsWith('-') && !/\s/.test(next)) return next;
      return null;
    }
  }
  return null;
}

/**
 * Only pass `--model` to claude when the user explicitly passed openbridge
 * `-m/--model`. Normal fresh sessions must not receive CLI `--model` because it
 * overrides `/model` mid-session; they get their initial model from the
 * ANTHROPIC_DEFAULT_*_MODEL env vars and the isolated settings file instead.
 */
export function withInitialModel(args = [], model, { force = false } = {}) {
  if (!force || !model || hasModelFlag(args)) return args || [];
  return ['--model', model, ...(args || [])];
}

/** Prepend `--settings <path>` unless claude's own args already select one. */
export function withSettingsFile(args = [], settingsPath) {
  if (!settingsPath || hasSettingsFlag(args)) return args || [];
  return ['--settings', settingsPath, ...(args || [])];
}

const LEGACY_LAUNCH_SETTINGS_RE = /^launch-settings-\d+-\d+\.json$/;
const LAUNCH_SETTINGS_DIR_RE = /^launch-settings-\d+-\d+$/;

export function sweepStaleLaunchSettings({ env = process.env, homedir = osHomedir(), now = Date.now(), maxAgeMs = 86400000 } = {}) {
  const dir = join(String(env?.XDG_CACHE_HOME || '').trim() || join(homedir, '.cache'), 'openbridge');
  let removed = 0;
  try {
    for (const name of readdirSync(dir)) {
      const legacyFile = LEGACY_LAUNCH_SETTINGS_RE.test(name);
      const launchDir = !legacyFile && LAUNCH_SETTINGS_DIR_RE.test(name);
      if (!legacyFile && !launchDir) continue;
      const target = join(dir, name);
      try {
        const st = lstatSync(target);
        if (st.isSymbolicLink()) continue;
        if (legacyFile && !st.isFile()) continue;
        if (launchDir && !st.isDirectory()) continue;
        let newest = st.mtimeMs;
        if (launchDir) {
          try {
            for (const child of readdirSync(target)) {
              const cs = lstatSync(join(target, child));
              if (cs.mtimeMs > newest) newest = cs.mtimeMs;
            }
          } catch {
            /* unreadable directory: fall back to its own mtime */
          }
        }
        if (now - newest < maxAgeMs) continue;
        if (launchDir) rmSync(target, { recursive: true, force: true });
        else unlinkSync(target);
        removed += 1;
      } catch {
        /* best effort: another process may have cleaned or locked it */
      }
    }
  } catch {
    /* cache directory missing/unreadable */
  }
  return removed;
}

/**
 * Create a session-scoped `--settings` JSON file seeded with the initial model.
 * It lives in a dedicated per-launch directory:
 * `<cache>/openbridge/launch-settings-<pid>-<timestamp>/settings.json`.
 * The directory is mode 0700 and the file 0600 where supported. It respects
 * XDG_CACHE_HOME and must be cleaned up when openbridge exits.
 */
export function createLaunchSettings({
  model,
  allowEmpty = false,
  extraSettings = null,
  env = process.env,
  homedir = osHomedir(),
  pid = process.pid,
  now = Date.now(),
} = {}) {
  if (!model && !allowEmpty && !(extraSettings && Object.keys(extraSettings).length)) return null;
  const base = String(env?.XDG_CACHE_HOME || '').trim() || join(homedir, '.cache');
  const dir = join(base, 'openbridge');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  sweepStaleLaunchSettings({ env, homedir });
  let stamp = Number(now) || Date.now();
  let launchDir = join(dir, `launch-settings-${pid}-${stamp}`);
  while (existsSync(launchDir)) {
    stamp += 1;
    launchDir = join(dir, `launch-settings-${pid}-${stamp}`);
  }
  mkdirSync(launchDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(launchDir, 0o700);
  } catch {
    /* best effort on platforms without POSIX modes */
  }
  const file = join(launchDir, 'settings.json');
  const payload = {
    ...(extraSettings && typeof extraSettings === 'object' ? extraSettings : {}),
    ...(model ? { model } : {}),
  };
  writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* best effort on platforms without POSIX modes */
  }
  let cleaned = false;
  return {
    path: file,
    directory: launchDir,
    model,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      try {
        if (existsSync(file)) unlinkSync(file);
      } catch {
        /* best effort */
      }
      try {
        if (existsSync(launchDir)) rmSync(launchDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    },
  };
}

/** Path to Claude Code's user settings.json (respects CLAUDE_CONFIG_DIR). */
export function claudeUserSettingsPath({ env = process.env, homedir = osHomedir() } = {}) {
  const custom = String(env?.CLAUDE_CONFIG_DIR || '').trim();
  const dir = custom || join(homedir || osHomedir(), '.claude');
  return join(dir, 'settings.json');
}

/** Read the user's Claude settings without modifying them (for statusLine safety). */
export function readClaudeUserSettings({ env = process.env, homedir = osHomedir() } = {}) {
  try {
    const file = claudeUserSettingsPath({ env, homedir });
    if (!existsSync(file)) return {};
    return safeParseObject(readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
}

/** Read project Claude settings (settings.json then settings.local.json). */
export function readClaudeProjectSettings({ cwd = process.cwd() } = {}) {
  const merged = {};
  for (const name of ['settings.json', 'settings.local.json']) {
    try {
      const file = join(cwd, '.claude', name);
      if (!existsSync(file)) continue;
      const parsed = safeParseObject(readFileSync(file, 'utf8'));
      if (parsed) Object.assign(merged, parsed);
    } catch {
      /* unreadable project settings do not block launch */
    }
  }
  return merged;
}

/** Report which scope owns an existing custom Claude statusLine, if any. */
export function detectClaudeStatusLine({ env = process.env, homedir = osHomedir(), cwd = process.cwd() } = {}) {
  const project = readClaudeProjectSettings({ cwd });
  if (project && project.statusLine) return { present: true, source: 'project', statusLine: project.statusLine };
  const user = readClaudeUserSettings({ env, homedir });
  if (user && user.statusLine) return { present: true, source: 'user', statusLine: user.statusLine };
  return { present: false, source: null, statusLine: null };
}

/** Build Claude Code's per-launch statusLine settings block. */
export function buildStatusLineSettings({ url, tabId = '', timeoutMs = 300 } = {}) {
  if (!url) return null;
  const script = fileURLToPath(new URL('../bin/statusline.js', import.meta.url));
  const quote = (value) => {
    const clean = String(value ?? '').replace(/[\r\n\u0000]/g, ' ');
    if (process.platform === 'win32') return `"${clean.replace(/"/g, '""')}"`;
    return `'${clean.replace(/'/g, `'\\''`)}'`;
  };
  const command = `${quote(process.execPath)} ${quote(script)} --url ${quote(url)} --tab ${quote(tabId)} --timeout ${quote(timeoutMs)}`;
  return { type: 'command', command };
}

function isGatewayModelValue(value) {
  return typeof value === 'string' && (value.trim().startsWith('claude-code/') || value.trim().startsWith('claude-ob-'));
}

function safeParseObject(text) {
  try {
    // Windows editors may save JSON with a leading UTF-8 BOM; strip it before parsing.
    const source = typeof text === 'string' && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    const parsed = JSON.parse(source);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Read Claude Code's saved `/model` default (raw value, before sanitizing). */
export function readClaudeUserModel({ env = process.env, homedir = osHomedir() } = {}) {
  const file = claudeUserSettingsPath({ env, homedir });
  try {
    if (!existsSync(file)) return null;
    const parsed = safeParseObject(readFileSync(file, 'utf8'));
    const model = parsed && typeof parsed.model === 'string' ? parsed.model.trim() : '';
    return model || null;
  } catch {
    return null;
  }
}

/** Detect the installed Claude Code version for backward-compatible env flags. */
export function detectClaudeVersion({ execPath, env = process.env, platform = process.platform } = {}) {
  if (!execPath) return null;
  try {
    const res = spawnSyncSafe(execPath, ['--version'], { encoding: 'utf8', timeout: 5000, env, windowsHide: true }, { platform, env });
    const text = `${res.stdout || ''}${res.stderr || ''}`;
    const match = text.match(/(\d+)\.(\d+)\.(\d+)/);
    return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
  } catch {
    return null;
  }
}

/** `ANTHROPIC_DEFAULT_MODEL` exists in Claude Code v2.1.236+. */
export function claudeSupportsDefaultModel(version) {
  if (!version) return true; // unknown/new builds: use the modern, non-locking default
  const [major, minor, patch] = String(version).split('.').map((n) => Number.parseInt(n, 10) || 0);
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 236)));
}

const SETTINGS_LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(SETTINGS_LOCK_SLEEP, 0, 0, ms);
}

function withSettingsLock(file, fn) {
  const lockFile = `${file}.openbridge.lock`;
  let fd = null;
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    try {
      fd = openSync(lockFile, 'wx');
      break;
    } catch (err) {
      if (err?.code === 'ENOENT') {
        try { mkdirSync(dirname(file), { recursive: true }); } catch { /* best effort */ }
        continue;
      }
      if (err?.code === 'EEXIST') {
        try {
          const st = statSync(lockFile);
          if (Date.now() - st.mtimeMs > 5000) unlinkSync(lockFile);
        } catch { /* lock released */ }
        sleepSync(10);
        continue;
      }
      break; // unreadable/read-only settings dir: proceed best-effort
    }
  }
  try {
    return fn();
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* best effort */ }
      try { unlinkSync(lockFile); } catch { /* best effort */ }
    }
  }
}

/**
 * Snapshot `~/.claude/settings.json` before launching claude and make sure a
 * gateway model id (`claude-code/...`) is never left behind in it. Claude Code
 * writes /model picks into its global settings; our per-launch `--settings`
 * isolates that, and this guard captures/repairs any leak on launch and exit.
 */
export function createClaudeSettingsGuard({
  env = process.env,
  homedir = osHomedir(),
  onSelectedGatewayModel = null,
} = {}) {
  const file = claudeUserSettingsPath({ env, homedir });
  let snapshot = { exists: false, raw: null, json: null };
  try {
    if (existsSync(file)) {
      const raw = readFileSync(file, 'utf8');
      snapshot = { exists: true, raw, json: safeParseObject(raw) };
    }
  } catch {
    /* unreadable settings: guard becomes a no-op */
  }
  const originalModel =
    snapshot.json && typeof snapshot.json.model === 'string' && snapshot.json.model.trim() && !isGatewayModelValue(snapshot.json.model)
      ? snapshot.json.model
      : null;

  const sanitize = ({ capture = false } = {}) => {
    try {
      if (!existsSync(file)) return;
      withSettingsLock(file, () => {
        if (!existsSync(file)) return;
        const raw = readFileSync(file, 'utf8');
        const current = safeParseObject(raw);
        if (!current || !isGatewayModelValue(current.model)) return;
        if (capture && typeof onSelectedGatewayModel === 'function') {
          try { onSelectedGatewayModel(current.model); } catch { /* best effort */ }
        }
        if (originalModel) current.model = originalModel;
        else delete current.model;
        const keys = Object.keys(current);
        if (!snapshot.exists && keys.length === 0) {
          unlinkSync(file);
          return;
        }
        writeFileSync(file, JSON.stringify(current, null, 2) + '\n');
      });
    } catch {
      /* never let settings cleanup break the session */
    }
  };

  // Also repair a leak left by an earlier session before launching claude.
  sanitize();

  let cleaned = false;
  return {
    path: file,
    snapshot,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      sanitize({ capture: true });
    },
  };
}

/**
 * Scoped environment for the claude child process.
 *
 * ANTHROPIC_MODEL is deliberately NOT set for normal runs: Claude Code prints
 * "ANTHROPIC_MODEL is set to ... — new sessions use that while it is set" and
 * would override the user's /model choice every time a session is resumed.
 * It is only pinned when the user passed openbridge -m/--model explicitly.
 */
/**
 * Diagnostic note when the launch model has no context-window metadata in the
 * OpenCode catalog. The Claude Code child then has no
 * `CLAUDE_CODE_MAX_CONTEXT_TOKENS`, so Claude Code falls back to its own
 * default window for an unrecognized model id. Returning the note (instead of
 * staying silent) makes that fallback visible at launch.
 */
export function missingContextWindowNote(model, contextTokens) {
  const ctx = Number(contextTokens);
  if (Number.isFinite(ctx) && ctx > 0) return null;
  const label = String(model || 'the selected model').trim() || 'the selected model';
  return `no context-window metadata for ${label} in the OpenCode catalog; Claude Code keeps its default context window for this model id (set CLAUDE_CODE_MAX_CONTEXT_TOKENS to override)`;
}

/**
 * Claude Code v2.1.347 reserves ~33k tokens as its auto-compaction buffer. A
 * context window at or below that size leaves no usable input budget even
 * though the model may advertise it, so it cannot be a safe unpinned floor.
 */
export const CLAUDE_CODE_AUTOCOMPACT_RESERVE_TOKENS = 33000;

/**
 * Pick the context window Claude Code should assume at launch. When the user
 * did not pin a model with -m, `/model` can switch to any chat model in the
 * same provider. A launch-pinned wide window would let a smaller switched-to
 * model overrun its limit instead of compacting cleanly, so unpinned launches
 * use the narrowest usable chat-model window in the launch provider's catalog
 * as a safe floor. Windows at or below Claude Code's auto-compaction reserve
 * are skipped; if the launch model itself is that small, its exact (truthful)
 * window is kept and a compatibility warning is emitted. Explicitly locked
 * launches keep the exact launch model window.
 */
const COMPLETION_ONLY_MODEL_RE = /(starcoder|bigcode|codegen|code-completion|code_completion|bladecoder)/i;
export function resolveLaunchContextTokens({
  contextTokens = null,
  models = [],
  provider = '',
  lockModel = false,
  minUsableContextTokens = CLAUDE_CODE_AUTOCOMPACT_RESERVE_TOKENS,
} = {}) {
  const ownRaw = Number(contextTokens);
  const own = Number.isFinite(ownRaw) && ownRaw > 0 ? Math.floor(ownRaw) : null;
  if (lockModel || own === null) return own;
  const pid = String(provider || '').trim();
  const minUsableRaw = Number(minUsableContextTokens);
  const minUsable = Number.isFinite(minUsableRaw) && minUsableRaw > 0
    ? Math.floor(minUsableRaw)
    : CLAUDE_CODE_AUTOCOMPACT_RESERVE_TOKENS;
  const contexts = (Array.isArray(models) ? models : [])
    .filter((m) => {
      if (!m || m.tools === false || (pid && String(m.provider || '').trim() !== pid)) return false;
      const mid = String(m.modelId || m.id || '');
      return !COMPLETION_ONLY_MODEL_RE.test(mid);
    })
    .map((m) => Number(m.context ?? m.context_window ?? m.max_input_tokens ?? m.limit?.context))
    .filter((n) => Number.isFinite(n) && n > minUsable)
    .map((n) => Math.floor(n));
  if (!contexts.length) return own;
  return Math.min(own, ...contexts);
}

/** Warning shown at startup when in-session /model switches can hit a different context window. */
export function contextSwitchWarning({ model = '', contextTokens = null, models = [] } = {}) {
  const contexts = [...new Set((Array.isArray(models) ? models : [])
    .filter((m) => m && m.tools !== false)
    .map((m) => Number(m.context ?? m.context_window ?? m.max_input_tokens ?? m.limit?.context))
    .filter((n) => Number.isFinite(n) && n > 0)
    .map((n) => Math.floor(n)))].sort((a, b) => a - b);
  if (contexts.length < 2) return null;
  const ctx = Number(contextTokens);
  const label = String(model || 'the launch model').trim() || 'the launch model';
  const current = Number.isFinite(ctx) && ctx > 0 ? `${Math.floor(ctx)} tokens` : 'Claude Code\'s fallback window';
  return `mid-session /model switches keep the launch context window (${label}: ${current}); available models span ${contexts[0]}-${contexts[contexts.length - 1]} tokens, so a switch can hit a lower/stale window. Verify with /context; /clear and /model do not change the running process's context configuration. Restart openbridge or pass -m <model> if the window is wrong.`;
}

/** Startup tip when the safe unpinned floor is narrower than the model's own window. */
export function contextWindowTip({ model = '', contextTokens = null, ownContextTokens = null, explicitModel = false, ownWindowMode = false } = {}) {
  if (explicitModel || ownWindowMode) return null;
  const effective = Number(contextTokens);
  const own = Number(ownContextTokens);
  if (!Number.isFinite(effective) || !Number.isFinite(own) || effective <= 0 || own <= 0 || effective >= own) return null;
  const label = String(model || 'the launch model').trim() || 'the launch model';
  return `the default launch window (${Math.floor(effective)}) is narrower than ${label}'s own context window (${Math.floor(own)}). For a single-model session with the full window, run: openbridge -m ${label} claude   or set OPENBRIDGE_CONTEXT_OWN_WINDOW=1. Mid-session /model switches keep the launch window.`;
}

/** Actionable warning when the chosen launch window cannot leave usable space past Claude Code's reservation. */
export function contextWindowCompatibilityWarning({
  model = '',
  contextTokens = null,
  reserveTokens = CLAUDE_CODE_AUTOCOMPACT_RESERVE_TOKENS,
} = {}) {
  const ctx = Number(contextTokens);
  if (!Number.isFinite(ctx) || ctx <= 0) return null;
  const reserve = Number(reserveTokens);
  if (Number.isFinite(reserve) && reserve > 0 && ctx > reserve) return null;
  const label = String(model || 'the launch model').trim() || 'the launch model';
  const reserveLabel = Number.isFinite(reserve) && reserve > 0 ? `${Math.round(reserve / 1000)}k` : 'large';
  return `context window for ${label} is ${Math.floor(ctx)} tokens, not larger than Claude Code's ~${reserveLabel}-token auto-compaction reserve; Claude Code may reject prompts locally as "Context limit reached" before OpenBridge receives them. Start a new session on a model with a larger context window (or pass -m <provider>/<model>).`;
}

export function buildClaudeEnv({
  env = process.env,
  port,
  token = 'openbridge-local',
  model,
  haikuModel,
  contextTokens = null,
  lockModel = false,
  interactive = false,
  tabToken = null,
} = {}) {
  const e = { ...env };
  e.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}${tabToken ? `/s/${tabToken}` : ''}`;
  e.ANTHROPIC_AUTH_TOKEN = token;
  if (lockModel && model) e.ANTHROPIC_MODEL = model;
  else delete e.ANTHROPIC_MODEL; // never inherit/pin a stale model for /model to fight
  if (model) e.ANTHROPIC_DEFAULT_MODEL = model;
  else delete e.ANTHROPIC_DEFAULT_MODEL;
  e.ANTHROPIC_DEFAULT_SONNET_MODEL = model;
  e.ANTHROPIC_DEFAULT_OPUS_MODEL = model;
  e.ANTHROPIC_DEFAULT_HAIKU_MODEL = haikuModel || model;
  e.ANTHROPIC_SMALL_FAST_MODEL = haikuModel || model;
  const ctx = Number(contextTokens);
  if (Number.isFinite(ctx) && ctx > 0) {
    e.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(ctx);
    if (ctx < 1_000_000) e.CLAUDE_CODE_DISABLE_1M_CONTEXT = '1';
    else delete e.CLAUDE_CODE_DISABLE_1M_CONTEXT;
  } else {
    delete e.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
    delete e.CLAUDE_CODE_DISABLE_1M_CONTEXT;
  }
  e.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  // Populate Claude Code's /model picker from our /v1/models endpoint.
  e.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = '1';
  // Don't append Anthropic attribution headers to gateway (non-Anthropic) traffic.
  e.CLAUDE_CODE_ATTRIBUTION_HEADER = '0';
  // Precedence guard: ANTHROPIC_API_KEY would outrank AUTH_TOKEN in some
  // Claude Code versions and send the wrong credential to our proxy.
  delete e.ANTHROPIC_API_KEY;
  delete e.ANTHROPIC_CUSTOM_HEADERS;
  // Keep the child's stderr clean: a DEP0190/DEP0040 warning printed by claude
  // or one of its dependencies corrupts the TUI. Preserve any user NODE_OPTIONS
  // but drop flags that would turn a deprecation into a crash/trace, and make
  // sure --no-deprecation is present.
  const nodeOptions = String(e.NODE_OPTIONS || '')
    .split(/\s+/)
    .filter(Boolean)
    .filter((f) => !/^--(throw|trace)-deprecation$/.test(f))
    .join(' ');
  if (!/(^|\s)--no-deprecation(\s|$)/.test(nodeOptions)) {
    e.NODE_OPTIONS = nodeOptions ? `--no-deprecation ${nodeOptions}` : '--no-deprecation';
  } else {
    e.NODE_OPTIONS = nodeOptions;
  }
  // An interactive TUI must never receive *any* warning line on stderr.
  if (interactive) e.NODE_NO_WARNINGS = '1';
  return e;
}

// ---------------------------------------------------------------------------
// Windows-safe spawn (no DEP0190: never mix args arrays with shell:true)
// ---------------------------------------------------------------------------

function launchClaude({ execPath, args, env, platform = process.platform, spawnImpl = null }) {
  return spawnSafe(
    execPath,
    args || [],
    { stdio: 'inherit', env, windowsHide: true },
    { platform, env, ...(spawnImpl ? { spawnImpl } : {}) },
  );
}

/**
 * Spawn claude, forward SIGINT/SIGTERM/SIGHUP, and shut the proxy down when
 * claude exits. Resolves with claude's exit code (127 on spawn failure).
 */
export function runClaude({ execPath, args, env, proxyClose, logger = () => {}, platform = process.platform, spawnImpl = null } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = launchClaude({ execPath, args, env, platform, spawnImpl });
    } catch (err) {
      logger(`failed to spawn claude: ${err.message}`);
      resolve(127);
      return;
    }

    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      process.removeListener('SIGINT', forwardSigint);
      process.removeListener('SIGTERM', forwardTerm);
      process.removeListener('SIGHUP', forwardHup);
      const done = () => resolve(typeof code === 'number' ? code : 1);
      if (proxyClose) proxyClose().then(done, done);
      else done();
    };

    const forward = (sig) => {
      try {
        if (!child || child.killed || child.exitCode !== null) return;
        if (platform === 'win32') {
          // Ctrl+C already reaches the shared console group; for TERM/HUP kill
          // the whole tree (the cmd shim would otherwise survive).
          const killer = spawnSafe('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }, { platform, env });
          killer?.on?.('error', () => {});
        } else {
          child.kill(sig);
        }
      } catch { /* best effort */ }
    };
    const forwardSigint = () => forward('SIGINT');
    const forwardTerm = () => forward('SIGTERM');
    const forwardHup = () => forward('SIGHUP');
    process.on('SIGINT', forwardSigint);
    process.on('SIGTERM', forwardTerm);
    process.on('SIGHUP', forwardHup);

    child.on('error', (err) => {
      logger(`failed to run claude: ${err.message}`);
      finish(127);
    });
    child.on('exit', (code, signal) => {
      if (signal) {
        const sigNum = osConstants.signals?.[signal] ?? 0;
        finish(sigNum ? 128 + sigNum : 1);
      } else {
        finish(code);
      }
    });
  });
}

export { spawnSafe, spawnSyncSafe } from './spawn.js';
