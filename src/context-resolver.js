// src/context-resolver.js — catalog context matching with provenance and
// bounded single-flight live refresh. No model/provider names are hardcoded.

import { extractContextTokens, extractOutputTokens, hasOverrideConflict } from './context.js';

const slug = (value) => String(value || '')
  .trim()
  .toLowerCase()
  .replace(/[^a-z0-9.]+/g, '-')
  .replace(/^-+|-+$/g, '');

function normalizeSource(entry) {
  const direct = typeof entry?.contextSource === 'string' ? entry.contextSource : '';
  if (['live-api', 'provider-models', 'models-dev', 'cache', 'config-override', 'unknown'].includes(direct)) return direct;
  if (direct === 'provider-api') return 'provider-models';
  switch (entry?.source) {
    case 'opencode-service':
    case 'opencode':
      return 'live-api';
    case 'live':
      return 'provider-models';
    case 'cache':
      return 'models-dev';
    case 'config':
      return 'config-override';
    default:
      return 'unknown';
  }
}

function findContextEntry(models, provider, modelId) {
  const targetProvider = String(provider || '').trim();
  const targetModel = String(modelId || '').trim().replace(/^claude-code\//, '').replace(/\[[^\]]*\]$/, '');
  if (!targetProvider || !targetModel) return null;
  const targetSlug = slug(targetModel);
  let own = null;
  let cross = null;
  for (const m of models || []) {
    if (!m) continue;
    const rawId = String(m.modelId || m.id || '');
    const normalized = rawId.replace(/^claude-code\//, '');
    const owner = String(m.provider || '').trim();
    const collapsed = normalized.startsWith(`${targetProvider}/`) ? normalized.slice(targetProvider.length + 1) : normalized;
    const bare = owner && normalized.startsWith(`${owner}/`) ? normalized.slice(owner.length + 1) : normalized;
    const idMatch = normalized === targetModel || collapsed === targetModel || bare === targetModel;
    const nameMatch = !idMatch && targetSlug && slug(m.name) === targetSlug;
    if (!idMatch && !nameMatch) continue;
    const hasContext = extractContextTokens(m) !== null;
    if (owner === targetProvider) {
      if (!own || (extractContextTokens(own) === null && hasContext)) own = m;
    } else if (hasContext && !cross) {
      cross = m;
    }
  }
  return own || cross;
}

export function resolveModelContextInfoFromModels(models, provider, modelId) {
  const entry = findContextEntry(models, provider, modelId);
  if (!entry) {
    return {
      contextTokens: null,
      outputTokens: null,
      source: 'unknown',
      upstreamContextTokens: null,
      overrideConflict: false,
    };
  }
  const contextTokens = extractContextTokens(entry);
  const outputTokens = extractOutputTokens(entry);
  const upstream = extractContextTokens({ context: entry.upstreamContextTokens ?? entry.upstreamContext }) ?? null;
  const configContext = extractContextTokens({ context: entry.configContext })
    ?? (entry.contextSource === 'config-override' ? contextTokens : null);
  const overrideConflict = Boolean(entry.overrideConflict)
    || hasOverrideConflict(configContext, upstream ?? (contextTokens !== configContext ? contextTokens : null));
  return {
    contextTokens,
    outputTokens,
    source: contextTokens === null ? 'unknown' : normalizeSource(entry),
    upstreamContextTokens: upstream,
    overrideConflict,
  };
}

/**
 * Create a resolver using the in-memory catalog first, with a bounded,
 * single-flight refresh for missing/stale/unknown models. refreshFn is
 * injected by callers/tests so network/discovery behavior is explicit.
 */
export function createModelContextResolver({
  models = [],
  refreshFn = null,
  timeoutMs = 2000,
  cooldownMs = 60000,
  refreshTtlMs = 5 * 60 * 1000,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  let catalog = Array.isArray(models) ? [...models] : [];
  let catalogLoadedAt = now();
  const inflight = new Map();
  const cooldownUntil = new Map();
  const verifiedAt = new Map();
  const modelKey = (provider, modelId) => `${provider}/${modelId}`;

  const mergeOne = (existing, incoming) => {
    if (!existing) return incoming;
    if (!incoming || typeof incoming !== 'object') return existing;
    const out = { ...existing };
    for (const [key, value] of Object.entries(incoming)) {
      if (value === undefined || value === null) {
        if (!(key in out) || out[key] === undefined || out[key] === null) out[key] = value;
        continue;
      }
      out[key] = value;
    }
    // Never overwrite richer context metadata with a refresh entry that lacks it.
    if (extractContextTokens(incoming) === null && extractContextTokens(existing) !== null) {
      for (const key of ['context', 'contextSource', 'upstreamContextTokens', 'configContext', 'overrideConflict', 'outputTokens']) {
        if (existing[key] !== undefined && existing[key] !== null) out[key] = existing[key];
      }
    }
    // Explicit local config overrides retain precedence over refreshed upstream
    // metadata, while still tracking the upstream number for conflict warnings.
    if (existing.contextSource === 'config-override' && extractContextTokens(existing) !== null) {
      const configContext = extractContextTokens({ context: existing.configContext }) ?? extractContextTokens(existing);
      const upstreamFromIncoming = extractContextTokens(incoming) ?? extractContextTokens({ context: incoming?.upstreamContextTokens }) ?? null;
      const upstreamContext = upstreamFromIncoming ?? extractContextTokens({ context: existing.upstreamContextTokens }) ?? null;
      out.context = configContext;
      out.contextSource = 'config-override';
      out.configContext = configContext;
      out.upstreamContextTokens = upstreamContext;
      out.overrideConflict = hasOverrideConflict(configContext, upstreamContext);
    }
    return out;
  };

  const mergeModels = (incoming) => {
    const list = Array.isArray(incoming) ? incoming : Array.isArray(incoming?.models) ? incoming.models : [];
    if (!list.length) return;
    const byKey = new Map();
    for (const m of catalog) {
      if (!m) continue;
      byKey.set(`${m.provider || ''}|${m.modelId || m.id || ''}`, m);
    }
    for (const m of list) {
      if (!m) continue;
      const key = `${m.provider || ''}|${m.modelId || m.id || ''}`;
      byKey.set(key, mergeOne(byKey.get(key), m));
    }
    catalog = [...byKey.values()];
  };

  const isStale = (info, key) => {
    if (!info || info.contextTokens === null) return true;
    const verified = verifiedAt.get(key);
    if (verified !== undefined) return now() - verified >= refreshTtlMs;
    const source = info.source || 'unknown';
    if (source === 'live-api' || source === 'provider-models') {
      return now() - catalogLoadedAt >= refreshTtlMs;
    }
    // Cache/config-derived entries should be verified against live metadata
    // on first lookup, unless a recent refresh already verified them.
    return true;
  };

  const refresh = async (provider, modelId, { force = false } = {}) => {
    if (typeof refreshFn !== 'function') return;
    const key = modelKey(provider, modelId);
    if (!force && (cooldownUntil.get(key) || 0) > now()) return;
    // One in-flight catalog refresh per provider dedupes concurrent misses for
    // different models of the same provider.
    const flightKey = String(provider || 'unknown');
    if (inflight.has(flightKey)) return inflight.get(flightKey);
    const task = (async () => {
      let timer = null;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      try {
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => {
            try { controller?.abort(); } catch { /* best effort */ }
            reject(new Error('context refresh timed out'));
          }, timeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
        });
        const result = await Promise.race([
          Promise.resolve().then(() => refreshFn({ provider, modelId, signal: controller?.signal })),
          timeout,
        ]);
        mergeModels(result);
        const current = resolveModelContextInfoFromModels(catalog, provider, modelId);
        if (current.contextTokens !== null) verifiedAt.set(key, now());
        else cooldownUntil.set(key, now() + cooldownMs);
      } catch (err) {
        cooldownUntil.set(key, now() + cooldownMs);
        log(`[openbridge] context refresh unavailable for ${provider}: ${err?.message || err}`);
      } finally {
        if (timer) clearTimeout(timer);
        inflight.delete(flightKey);
      }
    })();
    inflight.set(flightKey, task);
    return task;
  };

  return {
    async resolve({ provider, modelId, allowRefresh = true } = {}) {
      let info = resolveModelContextInfoFromModels(catalog, provider, modelId);
      const key = modelKey(provider, modelId);
      if (allowRefresh && typeof refreshFn === 'function' && isStale(info, key)) {
        await refresh(provider, modelId);
        info = resolveModelContextInfoFromModels(catalog, provider, modelId);
        if (info.contextTokens === null) cooldownUntil.set(key, now() + cooldownMs);
      }
      return info;
    },
    async refresh(provider, modelId) {
      await refresh(provider, modelId, { force: true });
      return resolveModelContextInfoFromModels(catalog, provider, modelId);
    },
    reset(nextModels = null) {
      if (Array.isArray(nextModels)) {
        catalog = [...nextModels];
        catalogLoadedAt = now();
      }
      inflight.clear();
      cooldownUntil.clear();
      verifiedAt.clear();
    },
    snapshot() {
      return catalog.slice();
    },
  };
}
