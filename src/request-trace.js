// OpenBridge request tracing (`--log-requests`).
//
// One entry per proxied request, for debugging routing and failover. Entries
// are built field by field below from ids, numbers and fixed words. Bodies,
// headers, query strings and error text are never copied, so a new field has to
// be added here on purpose.

import { appendFileSync, closeSync, mkdirSync, openSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { parseScopedPath } from './context.js';
import { normalizeCanonicalUsage } from './protocols/index.js';
import { redactSecrets } from './redact.js';

const MAX_LABEL = 200;
// Polled by health checks and the status line; they never reach a model.
const UNTRACED_PATHS = new Set(['/healthz', '/openbridge/context']);
// The only path segments that are written. Clients choose the rest.
const PATH_WORDS = new Set([
  'v1', 'v1beta', 'messages', 'count_tokens', 'models', 'openai', 'chat', 'completions', 'responses', 'embeddings',
  'openbridge', 'context', 'healthz',
]);
const RETRY_REASONS = new Set(['stream_usage_rejected', 'effort_rejected', 'serve_restarted', 'stream_truncated']);

/**
 * Provider and model ids can come from the client, so bound and mask them.
 * Anything that is not shaped like an id, such as a sentence, is masked whole.
 */
function label(value) {
  const text = String(value ?? '');
  if (!text) return null;
  return /^[\w.:@/+~#-]+$/.test(text) ? redactSecrets(text).slice(0, MAX_LABEL) : '***';
}

const routeLabel = (route) => label(`${route.provider}/${route.modelId}`);

/** Request path without the query string, the per-session `/s/<token>` and unknown segments. */
function tracePath(rawUrl) {
  try {
    const { pathname } = new URL(String(rawUrl || '/').replace(/^\/+/, '/'), 'http://127.0.0.1');
    const scoped = parseScopedPath(pathname);
    if (scoped?.invalid) return '/s/***';
    return (scoped ? scoped.path : pathname)
      .split('/')
      .map((part) => {
        const [, word, action = ''] = /^(.*?)(:generateContent|:streamGenerateContent)?$/.exec(part);
        return !word || PATH_WORDS.has(word) ? part : `***${action}`;
      })
      .join('/')
      .slice(0, MAX_LABEL);
  } catch {
    return '[invalid]';
  }
}

function traceUsage(outcome) {
  const usage = normalizeCanonicalUsage(outcome?.usage);
  const counts = {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    cache_read_tokens: usage.cacheReadTokens,
    cache_write_tokens: usage.cacheWriteTokens,
  };
  // All zero means the upstream reported nothing.
  if (!Object.values(counts).some(Boolean)) return null;
  return { ...counts, estimated: Boolean(outcome.estimatedInput || outcome.estimatedOutput) };
}

/** Count body bytes written to the client without touching the data. */
function countResponseBytes(res) {
  let bytes = 0;
  const count = (chunk, encoding) => {
    if (typeof chunk === 'string') bytes += Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8');
    else if (chunk?.byteLength) bytes += chunk.byteLength;
  };
  const { write, end } = res;
  res.write = function tracedWrite(chunk, ...args) {
    count(chunk, args[0]);
    return write.call(this, chunk, ...args);
  };
  res.end = function tracedEnd(chunk, ...args) {
    count(chunk, args[0]);
    return end.call(this, chunk, ...args);
  };
  return () => bytes;
}

/**
 * Start tracing one request. Returns null for polling endpoints. The caller
 * reports route attempts and calls `finish()` once its handler has settled;
 * `emit` then gets the entry as soon as the response is closed as well.
 */
export function startRequestTrace({ req, res, emit }) {
  const path = tracePath(req.url);
  if (UNTRACED_PATHS.has(path)) return null;
  const startedAt = Date.now();
  const start = performance.now();
  const elapsed = (since) => Math.round(performance.now() - since);
  const responseBytes = countResponseBytes(res);
  const attempts = [];
  const failovers = [];
  let usage = null;
  let lastOk = true;
  let openAttempt = null;
  // Read when the response closes: `end()` on an abandoned response still sets
  // `writableFinished` later.
  let closed = false;
  let clientLeft = false;
  res.once('close', () => {
    closed = true;
    clientLeft = !res.writableFinished;
  });

  const build = () => {
    const status = res.headersSent ? res.statusCode : null;
    const last = attempts[attempts.length - 1];
    return {
      time: new Date(startedAt).toISOString(),
      request_id: `obreq_${randomUUID().replace(/-/g, '')}`,
      method: label(req.method),
      path,
      status,
      // A stream can fail after its 200 was sent, so status alone is not enough.
      outcome: clientLeft ? 'client_closed' : status >= 400 || !lastOk ? 'error' : 'ok',
      duration_ms: elapsed(start),
      request_bytes: req.openbridgeBodyBytes ?? 0,
      response_bytes: responseBytes(),
      provider: last?.provider ?? null,
      model: last?.model ?? null,
      attempts,
      failovers,
      usage,
    };
  };

  return {
    /** Record one route attempt; call `done(outcome)` when it returns. */
    attempt(route) {
      const attemptStart = performance.now();
      const entry = { provider: label(route.provider), model: label(route.modelId), status: null, duration_ms: null, retries: [] };
      attempts.push(entry);
      const done = (outcome) => {
        openAttempt = null;
        entry.duration_ms = elapsed(attemptStart);
        usage = traceUsage(outcome) || usage;
        // The client left first, which says nothing about the upstream.
        if (outcome?.downstreamAborted || outcome?.aborted || clientLeft) return;
        lastOk = Boolean(outcome?.ok);
        const status = Number(outcome?.status);
        // A failure after a 200 was relayed still counts as a bad gateway.
        entry.status = lastOk ? 200 : status >= 400 && status <= 599 ? status : 502;
      };
      openAttempt = done;
      return {
        done,
        /** Backends can call this too, so anything but a known word is dropped. */
        retry(reason) {
          if (RETRY_REASONS.has(reason)) entry.retries.push(reason);
        },
      };
    },
    failover(from, to, reason) {
      failovers.push({ from: routeLabel(from), to: routeLabel(to), reason });
    },
    finish() {
      // Still open when the handler threw in the middle of the attempt.
      openAttempt?.(null);
      const send = () => emit(build());
      if (closed) send();
      else res.once('close', send);
    },
  };
}

/**
 * Append entries to `file` as JSON Lines. Throws when the file cannot be
 * opened, so a bad path is reported at launch. Later write errors are passed
 * to `onError` once and never fail a request.
 */
export function createRequestLogWriter(file, { onError = () => {} } = {}) {
  const path = resolve(file);
  // Windows opens a directory without an error and only fails on the write.
  if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error('it is a directory');
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  closeSync(openSync(path, 'a', 0o600));
  let failed = false;
  return {
    path,
    write(entry) {
      try {
        appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      } catch (err) {
        if (!failed) onError(err);
        failed = true;
      }
    },
  };
}
