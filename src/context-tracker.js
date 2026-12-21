// src/context-tracker.js — per-tab, per-model live context state.
//
// The tracker is in-memory only and owned by one proxy instance. It never
// writes to OpenBridge's global state.json and never exposes prompt text or
// credentials through its snapshot API.

import {
  normalizeUsage,
  tabIdForToken,
  withContextLimit,
} from './context.js';

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_TABS = 100;

function modelKey(model) {
  return model?.fullModelId || `${model?.provider || 'unknown'}/${model?.modelId || 'unknown'}`;
}

function normalizeModel(model = {}) {
  const provider = String(model.provider || '').trim() || 'unknown';
  const modelId = String(model.modelId || model.id || '').trim() || 'unknown';
  const fullModelId = String(model.fullModelId || model.servedModel || `claude-code/${provider}/${modelId}`);
  const limit = Number.isFinite(Number(model.contextLimit)) && Number(model.contextLimit) > 0
    ? Math.floor(Number(model.contextLimit))
    : null;
  return {
    provider,
    modelId,
    fullModelId,
    contextLimit: limit,
    limitSource: model.limitSource || model.source || 'unknown',
    upstreamContextTokens: Number.isFinite(Number(model.upstreamContextTokens)) && Number(model.upstreamContextTokens) > 0
      ? Math.floor(Number(model.upstreamContextTokens))
      : null,
    overrideConflict: Boolean(model.overrideConflict),
  };
}

function emptyUsage() {
  return {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    contextUsedTokens: 0,
    projectedNextTurnTokens: 0,
    freeTokens: null,
    utilizationPct: null,
    usageSource: 'none',
    turnCount: 0,
    lastMessageCount: null,
    updatedAt: null,
  };
}

function emptyByModelEntry(model) {
  return {
    contextLimit: model.contextLimit,
    limitSource: model.limitSource,
    upstreamContextTokens: model.upstreamContextTokens,
    overrideConflict: model.overrideConflict,
    contextUsedTokens: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    utilizationPct: model.contextLimit === null ? null : 0,
    turnCount: 0,
    updatedAt: null,
  };
}

function shouldResetConversation(previous, current) {
  if (!Number.isFinite(previous) || !Number.isFinite(current)) return false;
  // Only treat a return to a single-message fresh conversation after a
  // multi-message conversation as a reset. Modest history reductions (e.g.
  // subagent/tool helper calls with a few messages) must not wipe usage.
  return previous >= 2 && current === 1;
}

export function createContextTracker({ ttlMs = DEFAULT_TTL_MS, maxTabs = DEFAULT_MAX_TABS, now = () => Date.now() } = {}) {
  const tabs = new Map();

  const evictIdle = (current = now()) => {
    for (const [token, tab] of tabs) {
      if (current - tab.updatedAt > ttlMs) tabs.delete(token);
    }
    if (tabs.size > maxTabs) {
      const ordered = [...tabs.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      for (const [token] of ordered.slice(0, tabs.size - maxTabs)) tabs.delete(token);
    }
  };

  const applyLaunch = (tab, launch = {}) => {
    if (launch.launchModel) tab.launchModel = String(launch.launchModel);
    if (Number.isFinite(Number(launch.launchWindowTokens)) && Number(launch.launchWindowTokens) > 0) {
      tab.launchWindowTokens = Math.floor(Number(launch.launchWindowTokens));
    } else if (launch.launchWindowTokens === null) {
      tab.launchWindowTokens = null;
    }
    if (launch.launchLimitSource) tab.launchLimitSource = String(launch.launchLimitSource);
    if (launch.overrideConflict !== undefined) tab.overrideConflict = Boolean(launch.overrideConflict);
    if (launch.sessionId && !tab.sessionId) tab.sessionId = String(launch.sessionId);
    if (launch.tabId && !tab.tabId) tab.tabId = String(launch.tabId);
  };

  const ensureTab = (token, launch = {}) => {
    if (typeof token !== 'string' || !token) return null;
    const current = now();
    evictIdle(current);
    let tab = tabs.get(token);
    if (!tab) {
      tab = {
        tabId: launch.tabId || tabIdForToken(token),
        sessionId: launch.sessionId ? String(launch.sessionId) : null,
        launchModel: launch.launchModel ? String(launch.launchModel) : null,
        launchWindowTokens: Number.isFinite(Number(launch.launchWindowTokens)) && Number(launch.launchWindowTokens) > 0
          ? Math.floor(Number(launch.launchWindowTokens))
          : null,
        launchLimitSource: launch.launchLimitSource || 'unknown',
        overrideConflict: Boolean(launch.overrideConflict),
        activeModel: null,
        usage: emptyUsage(),
        byModel: {},
        updatedAt: current,
      };
      tabs.set(token, tab);
    } else {
      applyLaunch(tab, launch);
    }
    tab.updatedAt = current;
    // Trim after insertion/update too, so ephemeral session keys cannot exceed
    // the configured tab cap before the next request arrives.
    evictIdle(current);
    return tab;
  };

  const windowMismatch = (tab, model) => {
    if (!tab || !model || model.contextLimit === null || tab.launchWindowTokens === null) return false;
    return model.contextLimit !== tab.launchWindowTokens;
  };

  const applyModel = (tab, modelInput) => {
    const model = normalizeModel(modelInput);
    model.windowMismatch = windowMismatch(tab, model);
    tab.activeModel = model;
    const existing = tab.byModel[modelKey(model)];
    if (!existing) {
      tab.byModel[modelKey(model)] = emptyByModelEntry(model);
    } else {
      existing.contextLimit = model.contextLimit;
      existing.limitSource = model.limitSource;
      existing.upstreamContextTokens = model.upstreamContextTokens;
      existing.overrideConflict = model.overrideConflict;
    }
    return model;
  };

  const recomputeUsage = (tab) => {
    const limit = tab.activeModel?.contextLimit ?? null;
    const usage = withContextLimit({
      ...tab.usage,
      contextUsedTokens: tab.usage.contextUsedTokens || 0,
    }, limit);
    tab.usage = { ...tab.usage, freeTokens: usage.freeTokens, utilizationPct: usage.utilizationPct };
    const key = tab.activeModel ? modelKey(tab.activeModel) : null;
    if (key && tab.byModel[key]) {
      tab.byModel[key].utilizationPct = usage.utilizationPct;
    }
  };

  const resetConversation = (tab) => {
    tab.usage = emptyUsage();
    tab.lastMessageCount = null;
    for (const entry of Object.values(tab.byModel)) {
      entry.contextUsedTokens = 0;
      entry.inputTokens = 0;
      entry.cacheReadTokens = 0;
      entry.cacheCreationTokens = 0;
      entry.outputTokens = 0;
      entry.turnCount = 0;
      entry.updatedAt = null;
      entry.utilizationPct = entry.contextLimit === null ? null : 0;
    }
  };

  const snapshot = (tab) => {
    if (!tab) return null;
    return {
      tabId: tab.tabId,
      sessionId: tab.sessionId,
      launchModel: tab.launchModel,
      launchWindowTokens: tab.launchWindowTokens,
      launchLimitSource: tab.launchLimitSource,
      overrideConflict: tab.overrideConflict,
      activeModel: tab.activeModel ? { ...tab.activeModel } : null,
      usage: {
        inputTokens: tab.usage.inputTokens,
        cacheReadTokens: tab.usage.cacheReadTokens,
        cacheCreationTokens: tab.usage.cacheCreationTokens,
        outputTokens: tab.usage.outputTokens,
        contextUsedTokens: tab.usage.contextUsedTokens,
        projectedNextTurnTokens: tab.usage.projectedNextTurnTokens,
        freeTokens: tab.usage.freeTokens,
        utilizationPct: tab.usage.utilizationPct,
        usageSource: tab.usage.usageSource,
        turnCount: tab.usage.turnCount,
        lastMessageCount: tab.usage.lastMessageCount,
        updatedAt: tab.usage.updatedAt,
      },
      byModel: Object.fromEntries(Object.entries(tab.byModel).map(([key, value]) => [key, { ...value }])),
      updatedAt: tab.updatedAt,
    };
  };

  const getOrCreate = (token, launch = {}) => snapshot(ensureTab(token, launch));

  const project = (token, modelInput, launch = {}) => {
    if (typeof token !== 'string' || !token) return null;
    const existing = tabs.get(token);
    // Pure read/projection: never create/update a tab, activeModel, usage,
    // byModel, or TTL timestamp from a status GET query.
    const view = existing
      ? {
          ...existing,
          usage: { ...existing.usage },
          byModel: Object.fromEntries(Object.entries(existing.byModel).map(([key, value]) => [key, { ...value }])),
          activeModel: existing.activeModel ? { ...existing.activeModel } : null,
        }
      : {
          tabId: launch.tabId || tabIdForToken(token),
          sessionId: launch.sessionId ? String(launch.sessionId) : null,
          launchModel: launch.launchModel ? String(launch.launchModel) : null,
          launchWindowTokens: Number.isFinite(Number(launch.launchWindowTokens)) && Number(launch.launchWindowTokens) > 0
            ? Math.floor(Number(launch.launchWindowTokens))
            : null,
          launchLimitSource: launch.launchLimitSource || 'unknown',
          overrideConflict: Boolean(launch.overrideConflict),
          activeModel: null,
          usage: emptyUsage(),
          byModel: {},
          updatedAt: now(),
        };
    if (modelInput) {
      const model = normalizeModel(modelInput);
      model.windowMismatch = windowMismatch(view, model);
      view.activeModel = model;
      const usage = withContextLimit({ ...view.usage }, model.contextLimit);
      view.usage = { ...view.usage, freeTokens: usage.freeTokens, utilizationPct: usage.utilizationPct };
    }
    return snapshot(view);
  };

  const updateAfterResponse = (token, {
    model,
    usage,
    fallbackInputTokens = 0,
    estimatedInput = false,
    estimatedOutput = false,
    messageCount = null,
    isConversationTurn = true,
    sessionId = null,
    launch = {},
  } = {}) => {
    const tab = ensureTab(token, launch);
    if (!tab) return null;
    if (isConversationTurn) {
      const currentSession = sessionId ? String(sessionId) : null;
      const sameSession = !currentSession || !tab.sessionId || tab.sessionId === currentSession;
      const previous = tab.lastMessageCount;
      if (sameSession && shouldResetConversation(previous, messageCount)) resetConversation(tab);
      if (currentSession && !tab.sessionId) tab.sessionId = currentSession;
      if (Number.isFinite(messageCount)) tab.lastMessageCount = messageCount;
    }
    if (!isConversationTurn) return snapshot(tab);
    applyModel(tab, model);

    const normalized = normalizeUsage(usage, {
      fallbackInputTokens,
      fallbackOutputTokens: 0,
    });
    const estimated = Boolean(estimatedInput || estimatedOutput || normalized.usageSource === 'estimated');
    const usageSnapshot = withContextLimit({
      ...normalized,
      usageSource: estimated ? (normalized.inputTokens || normalized.outputTokens ? 'estimated' : 'none') : normalized.usageSource,
    }, tab.activeModel?.contextLimit ?? null);
    const timestamp = new Date(now()).toISOString();
    tab.usage = {
      ...usageSnapshot,
      turnCount: (tab.usage.turnCount || 0) + 1,
      lastMessageCount: Number.isFinite(messageCount) ? messageCount : tab.usage.lastMessageCount,
      updatedAt: timestamp,
    };
    const key = modelKey(tab.activeModel);
    const entry = tab.byModel[key] || emptyByModelEntry(tab.activeModel);
    tab.byModel[key] = {
      ...entry,
      contextLimit: tab.activeModel.contextLimit,
      limitSource: tab.activeModel.limitSource,
      upstreamContextTokens: tab.activeModel.upstreamContextTokens,
      overrideConflict: tab.activeModel.overrideConflict,
      contextUsedTokens: usageSnapshot.contextUsedTokens,
      inputTokens: usageSnapshot.inputTokens,
      cacheReadTokens: usageSnapshot.cacheReadTokens,
      cacheCreationTokens: usageSnapshot.cacheCreationTokens,
      outputTokens: usageSnapshot.outputTokens,
      utilizationPct: usageSnapshot.utilizationPct,
      turnCount: (entry.turnCount || 0) + 1,
      updatedAt: timestamp,
    };
    tab.updatedAt = now();
    return snapshot(tab);
  };

  const evict = (current = now()) => {
    evictIdle(current);
    return tabs.size;
  };

  const dispose = () => {
    tabs.clear();
  };

  const summary = () => ({ tabCount: tabs.size });

  return {
    ensureTab,
    getOrCreate,
    project,
    updateAfterResponse,
    evictIdle: evict,
    dispose,
    summary,
  };
}
