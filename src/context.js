// src/context.js — pure context-window and usage helpers.
//
// No model IDs, provider names, or fallback context sizes live here. Context
// limits are extracted generically from whatever metadata a provider/catalog
// exposes, and usage is normalised once so cached tokens are never double
// counted.

import { createHash, randomBytes } from 'node:crypto';

export const CONTEXT_SOURCE = Object.freeze({
  LIVE: 'live-api',
  PROVIDER: 'provider-models',
  MODELS_DEV: 'models-dev',
  CACHE: 'cache',
  CONFIG: 'config-override',
  UNKNOWN: 'unknown',
});

export const TAB_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

export function generateTabToken() {
  return randomBytes(16).toString('base64url');
}

export function isValidTabToken(token) {
  return typeof token === 'string' && TAB_TOKEN_RE.test(token);
}

export function tabIdForToken(token) {
  const digest = createHash('sha256').update(String(token || '')).digest('hex');
  return digest.slice(0, 4);
}

/**
 * Parse an optional `/s/<tabToken>/...` prefix. Returns:
 * - null for an ordinary root request
 * - { invalid: true } for a malformed scoped prefix
 * - { tabToken, path } for a valid scoped prefix (path always starts with '/')
 */
export function parseScopedPath(pathname) {
  const value = String(pathname || '');
  if (!value.startsWith('/s/')) return null;
  const rest = value.slice(3);
  const slash = rest.indexOf('/');
  const token = slash < 0 ? rest : rest.slice(0, slash);
  if (!isValidTabToken(token)) return { invalid: true };
  const tail = slash < 0 ? '/' : rest.slice(slash) || '/';
  return { tabToken: token, path: tail.startsWith('/') ? tail : `/${tail}` };
}

function positiveToken(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return null;
}

function firstPositive(...values) {
  for (const value of values) {
    const n = positiveToken(value);
    if (n !== null) return n;
  }
  return null;
}

/** Generic context-window extraction from provider/cache/config metadata. */
export function extractContextTokens(record) {
  if (!record || typeof record !== 'object') return null;
  const limit = record.limit && typeof record.limit === 'object' ? record.limit : null;
  return firstPositive(
    record.context,
    record.context_window,
    record.contextWindow,
    record.context_length,
    record.contextLength,
    record.max_context_length,
    record.maxContextLength,
    record.max_input_tokens,
    record.maxInputTokens,
    record.max_model_len,
    record.maxModelLen,
    record.inputTokenLimit,
    record.input_token_limit,
    record.limit_context,
    limit && limit.context,
    limit && limit.context_window,
    limit && limit.input,
    limit && limit.input_tokens,
    limit && limit.max_input_tokens,
    record.meta && extractContextTokens(record.meta),
  );
}

/** Generic max-output extraction from provider/cache/config metadata. */
export function extractOutputTokens(record) {
  if (!record || typeof record !== 'object') return null;
  const limit = record.limit && typeof record.limit === 'object' ? record.limit : null;
  return firstPositive(
    record.max_output_tokens,
    record.maxOutputTokens,
    record.max_output,
    record.max_output_length,
    record.output_token_limit,
    record.output_tokens_limit,
    record.outputTokenLimit,
    record.max_completion_tokens,
    record.maxCompletionTokens,
    record.top_provider && record.top_provider.max_completion_tokens,
    record.limit_output,
    limit && limit.output,
    limit && limit.output_tokens,
    limit && limit.max_output_tokens,
    record.meta && extractOutputTokens(record.meta),
  );
}

/** True when a local config override differs materially from upstream metadata. */
export function hasOverrideConflict(configContext, upstreamContext) {
  const config = positiveToken(configContext);
  const upstream = positiveToken(upstreamContext);
  if (config === null || upstream === null) return false;
  if (config === upstream) return false;
  const ratio = config / upstream;
  return ratio >= 2 || ratio <= 0.5;
}

export function overrideConflictWarning({ model = '', configContext = null, upstreamContext = null } = {}) {
  const config = positiveToken(configContext);
  const upstream = positiveToken(upstreamContext);
  if (!hasOverrideConflict(config, upstream)) return null;
  const label = String(model || 'the selected model').trim() || 'the selected model';
  return `local context override for ${label} is ${config} tokens and is being used; upstream metadata reports ${upstream} tokens — verify the override is intentional`;
}

function finiteCount(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value);
  if (typeof value === 'string' && value.trim() && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

/**
 * Normalise upstream usage once into Anthropic-style accounting:
 * inputTokens is uncached input, cacheReadTokens/cacheCreationTokens are
 * separate, and contextUsedTokens is their prompt-occupancy sum. This works for
 * both normalized Anthropic usage and raw OpenAI prompt_tokens details.
 */
export function normalizeUsage(raw, { fallbackInputTokens = 0, fallbackOutputTokens = 0 } = {}) {
  const usage = raw && typeof raw === 'object' ? raw : {};
  const prompt = finiteCount(usage.prompt_tokens);
  const promptDetails = usage.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object'
    ? usage.prompt_tokens_details
    : {};
  const rawInput = finiteCount(usage.input_tokens);
  const cacheRead = finiteCount(usage.cache_read_input_tokens)
    ?? finiteCount(usage.cache_read_tokens)
    ?? finiteCount(promptDetails.cached_tokens)
    ?? 0;
  const cacheCreation = finiteCount(usage.cache_creation_input_tokens)
    ?? finiteCount(usage.cache_creation_tokens)
    ?? finiteCount(promptDetails.cache_write_tokens)
    ?? 0;
  const output = finiteCount(usage.completion_tokens)
    ?? finiteCount(usage.output_tokens);
  const hasInputSignal = rawInput !== null || prompt !== null || finiteCount(usage.cache_read_input_tokens) !== null
    || finiteCount(usage.cache_read_tokens) !== null || finiteCount(usage.cache_creation_input_tokens) !== null
    || finiteCount(usage.cache_creation_tokens) !== null || finiteCount(promptDetails.cached_tokens) !== null
    || finiteCount(promptDetails.cache_write_tokens) !== null;
  const hasUsage = hasInputSignal || output !== null;
  let input;
  if (rawInput !== null) input = rawInput;
  else if (prompt !== null) input = Math.max(0, prompt - cacheRead - cacheCreation);
  else input = finiteCount(fallbackInputTokens) ?? 0;
  const outputTokens = output !== null ? output : (finiteCount(fallbackOutputTokens) ?? 0);
  const estimated = !hasUsage;
  const normalized = {
    inputTokens: input,
    cacheReadTokens: cacheRead,
    cacheCreationTokens: cacheCreation,
    outputTokens,
    contextUsedTokens: input + cacheRead + cacheCreation,
    projectedNextTurnTokens: input + cacheRead + cacheCreation + outputTokens,
    usageSource: estimated ? (input || outputTokens ? 'estimated' : 'none') : 'upstream',
  };
  return normalized;
}

export function withContextLimit(usage, contextLimit) {
  const limit = positiveToken(contextLimit);
  const used = finiteCount(usage?.contextUsedTokens) ?? 0;
  return {
    ...usage,
    freeTokens: limit === null ? null : Math.max(0, limit - used),
    utilizationPct: limit === null ? null : Number(((used / limit) * 100).toFixed(1)),
  };
}

export function contextInfoFromRecord(record, {
  source = CONTEXT_SOURCE.UNKNOWN,
  upstreamContextTokens = undefined,
  configContext = undefined,
} = {}) {
  const contextTokens = extractContextTokens(record);
  const outputTokens = extractOutputTokens(record);
  const upstream = upstreamContextTokens === undefined ? null : positiveToken(upstreamContextTokens);
  const config = configContext === undefined ? null : positiveToken(configContext);
  return {
    contextTokens,
    outputTokens,
    source: contextTokens === null ? CONTEXT_SOURCE.UNKNOWN : source,
    upstreamContextTokens: upstream,
    overrideConflict: hasOverrideConflict(config ?? contextTokens, upstream),
  };
}

/** Default overflow safety reserve, relative to window size, overrideable via env. */
export function resolveContextReserve(limit, env = process.env) {
  const configured = finiteCount(String(env?.OPENBRIDGE_CONTEXT_RESERVE_TOKENS ?? '').trim());
  if (configured !== null) return configured;
  const n = positiveToken(limit);
  if (n === null) return 0;
  return Math.min(33000, Math.max(512, Math.floor(n * 0.05)));
}

export function isOwnWindowLaunchEnabled(env = process.env) {
  return env?.OPENBRIDGE_CONTEXT_OWN_WINDOW === '1';
}

export function isContextGuardEnabled(env = process.env) {
  const value = String(env?.OPENBRIDGE_CONTEXT_GUARD ?? '').trim();
  return value !== '0' && value.toLowerCase() !== 'false';
}
