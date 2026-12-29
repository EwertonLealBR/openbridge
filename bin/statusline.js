#!/usr/bin/env node
// bin/statusline.js — Claude Code statusLine helper backed by the scoped
// OpenBridge context endpoint. Reads the statusLine JSON from stdin and prints
// one concise line; never logs prompt text or credentials.

import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    const stdin = process.stdin;
    if (!stdin || stdin.isTTY) {
      resolve('');
      return;
    }
    stdin.setEncoding('utf8');
    stdin.on('data', (chunk) => { data += chunk; });
    stdin.on('end', () => resolve(data));
    stdin.on('error', () => resolve(data));
  });
}

function extractModelId(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const candidates = [
    payload.model?.id,
    payload.model?.display_name,
    payload.model?.displayName,
    payload.model,
    payload.modelId,
    payload.model_id,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

export function extractReportedUsage(payload) {
  const usage = payload?.context_window?.current_usage;
  if (usage && typeof usage === 'object') {
    const total = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
      .map((key) => Number(usage[key]))
      .filter(Number.isFinite)
      .reduce((sum, n) => sum + n, 0);
    if (total > 0) return total;
  }
  const total = Number(payload?.context_window?.total_input_tokens ?? payload?.tokens ?? NaN);
  return Number.isFinite(total) && total > 0 ? total : null;
}

function formatTokens(n) {
  if (!Number.isFinite(n)) return 'unknown';
  const trim = (value) => value.replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');
  if (n >= 1_000_000_000) return `${trim((n / 1_000_000_000).toFixed(2))}b`;
  if (n >= 1_000_000) {
    const m = trim((n / 1_000_000).toFixed(2));
    return Number(m) >= 1_000 ? `${trim((n / 1_000_000_000).toFixed(2))}b` : `${m}m`;
  }
  if (n >= 1_000) {
    const k = n / 1_000;
    const formattedK = k >= 100 ? String(Math.round(k)) : k.toFixed(1);
    return Number(formattedK) >= 1_000
      ? `${trim((n / 1_000_000).toFixed(2))}m`
      : `${formattedK}k`;
  }
  return String(Math.floor(n));
}

function sourceLabel(source) {
  switch (source) {
    case 'live-api': return 'live';
    case 'provider-models': return 'provider';
    case 'models-dev':
    case 'cache': return 'cache';
    case 'config-override': return 'config';
    default: return 'unknown';
  }
}

function shortModel(model) {
  return String(model || 'unknown').replace(/^claude-code\//, '');
}

export function render({ tabId = '', model = '', used = 0, limit = null, pct = null, source = 'unknown', mismatch = null, launchWindow = null, compactSoon = false, preTurn = false } = {}) {
  const tag = tabId ? `#${tabId} ` : '';
  const modelLabel = shortModel(model);
  const limitLabel = limit === null || limit === undefined ? 'unknown' : formatTokens(limit);
  const usedLabel = formatTokens(used);
  const pctLabel = pct === null || pct === undefined ? '' : ` (${pct.toFixed(1)}%)`;
  let line = `${tag}${modelLabel} · ${usedLabel}/${limitLabel}${pctLabel}`;
  if (limit !== null && limit !== undefined || source !== 'unknown') line += ` [${sourceLabel(source)}]`;
  if (preTurn) line += ' [pre-turn]';
  if (mismatch) {
    const launch = launchWindow === null || launchWindow === undefined ? '?' : formatTokens(launchWindow);
    line += ` [≠launch:${launch} → /context stale]`;
  }
  if (compactSoon) line += ' [compact soon]';
  return line;
}

async function main() {
  const { values } = parseArgs({
    options: {
      url: { type: 'string' },
      tab: { type: 'string' },
      timeout: { type: 'string', default: '300' },
    },
    allowPositionals: false,
  });
  const raw = await readStdin();
  let payload = {};
  try {
    payload = raw ? JSON.parse(raw.replace(/^\uFEFF/, '')) : {};
  } catch {
    payload = {};
  }
  const model = extractModelId(payload);
  const fallbackUsed = extractReportedUsage(payload) ?? 0;
  const timeout = Math.max(50, Number(values.timeout) || 300);
  const url = values.url;
  if (!url) {
    process.stdout.write(render({ tabId: values.tab, model, used: fallbackUsed }));
    return;
  }
  const endpoint = new URL(`${String(url).replace(/\/+$/, '')}/openbridge/context`);
  if (model) endpoint.searchParams.set('model', model);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(endpoint, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const active = json.activeModel || {};
    const usage = json.usage || {};
    const mismatch = Boolean(active.windowMismatch);
    const reported = extractReportedUsage(payload);
    const trackerUsed = Number(usage.contextUsedTokens);
    const turnCount = Number.isFinite(Number(json.turnCount))
      ? Number(json.turnCount)
      : Number.isFinite(Number(usage.turnCount)) ? Number(usage.turnCount) : null;
    const hasTrackerUsage = (Number.isFinite(trackerUsed) && trackerUsed > 0) || (turnCount !== null && turnCount > 0);
    // Prefer the tracker once a conversation turn has been observed; before
    // that, use the current usage Claude Code reports in statusLine stdin (or
    // an honest zero/pre-turn state rather than letting a 0 baseline win).
    const used = hasTrackerUsage ? (Number.isFinite(trackerUsed) ? trackerUsed : 0) : reported ?? 0;
    const preTurn = !hasTrackerUsage && reported !== null;
    const limit = active.contextLimit ?? null;
    const pct = Number.isFinite(Number(limit)) && Number(limit) > 0 && used > 0
      ? (used / Number(limit)) * 100
      : usage.utilizationPct ?? null;
    process.stdout.write(render({
      tabId: json.tabId || values.tab,
      model: (active.provider && active.modelId ? `${active.provider}/${active.modelId}` : model) +
        (active.variant ? `#${active.variant}` : ''),
      used,
      limit,
      pct,
      source: active.limitSource || 'unknown',
      mismatch,
      launchWindow: json.launchWindowTokens ?? null,
      compactSoon: compactSoonFor({ used, limit, pct }),
      preTurn,
    }));
  } catch {
    process.stdout.write(render({ tabId: values.tab, model, used: fallbackUsed }));
  } finally {
    clearTimeout(timer);
  }
}

function compactSoonFor({ used, limit, pct }) {
  if (Number.isFinite(Number(pct)) && Number(pct) >= 85) return true;
  return Number.isFinite(Number(limit)) && Number(limit) > 0 && Number(used) >= Number(limit) * 0.85;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch(() => {
    // StatusLine must never crash the TUI or emit error noise.
    process.stdout.write('openbridge context unavailable\n');
  });
}
