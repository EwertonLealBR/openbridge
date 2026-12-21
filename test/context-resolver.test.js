import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createModelContextResolver,
  resolveModelContextInfoFromModels,
} from '../src/context-resolver.js';
import {
  createModelContextResolver as createViaOpencodeExport,
} from '../src/opencode.js';

test('context resolver tracks provenance and detects config override conflicts', () => {
  const models = [
    {
      id: 'live/model-a', provider: 'live', modelId: 'model-a', name: 'Model A',
      context: 900000, contextSource: 'live-api', upstreamContextTokens: 850000,
      configContext: 32768, overrideConflict: true,
    },
    {
      id: 'prov/model-b', provider: 'prov', modelId: 'model-b',
      context: 524288, contextSource: 'provider-models',
    },
  ];
  const live = resolveModelContextInfoFromModels(models, 'live', 'model-a');
  assert.equal(live.contextTokens, 900000);
  assert.equal(live.source, 'live-api');
  assert.equal(live.overrideConflict, true);
  const provider = resolveModelContextInfoFromModels(models, 'prov', 'model-b');
  assert.equal(provider.contextTokens, 524288);
  assert.equal(provider.source, 'provider-models');
  const unknown = resolveModelContextInfoFromModels(models, 'prov', 'missing');
  assert.deepEqual(unknown, {
    contextTokens: null, outputTokens: null, source: 'unknown', upstreamContextTokens: null, overrideConflict: false,
  });
});

test('createModelContextResolver discovers a brand-new model via single-flight refresh', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const resolver = createModelContextResolver({
    models: [],
    refreshFn: async () => {
      calls += 1;
      await gate;
      return [{ id: 'future-lab/nova-x-900k', provider: 'future-lab', modelId: 'nova-x-900k', context: 900000, contextSource: 'live-api' }];
    },
    timeoutMs: 500,
  });
  const first = resolver.resolve({ provider: 'future-lab', modelId: 'nova-x-900k' });
  const second = resolver.resolve({ provider: 'future-lab', modelId: 'nova-x-900k' });
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1, 'concurrent unknown lookups share one refresh');
  assert.equal(a.contextTokens, 900000);
  assert.equal(a.source, 'live-api');
  assert.equal(b.contextTokens, 900000);
});

test('context resolver respects cooldown after refresh failure and can reset', async () => {
  let calls = 0;
  let clock = 1000;
  const resolver = createModelContextResolver({
    models: [],
    now: () => clock,
    cooldownMs: 1000,
    timeoutMs: 50,
    refreshFn: async () => { calls += 1; throw new Error('network down'); },
  });
  const a = await resolver.resolve({ provider: 'p', modelId: 'm' });
  assert.equal(a.contextTokens, null);
  assert.equal(calls, 1);
  const b = await resolver.resolve({ provider: 'p', modelId: 'm' });
  assert.equal(b.contextTokens, null);
  assert.equal(calls, 1, 'cooldown suppresses repeated refresh storms');
  clock += 2000;
  await resolver.resolve({ provider: 'p', modelId: 'm' });
  assert.equal(calls, 2);
  resolver.reset([{ id: 'p/m', provider: 'p', modelId: 'm', context: 64000, contextSource: 'cache' }]);
  const c = await resolver.resolve({ provider: 'p', modelId: 'm' });
  assert.equal(c.contextTokens, 64000);
});

test('context resolver cooldown also applies when refresh finds no matching model', async () => {
  let calls = 0;
  let clock = 100;
  const resolver = createModelContextResolver({
    models: [], now: () => clock, cooldownMs: 500,
    refreshFn: async () => { calls += 1; return []; },
  });
  await resolver.resolve({ provider: 'p', modelId: 'still-missing' });
  await resolver.resolve({ provider: 'p', modelId: 'still-missing' });
  assert.equal(calls, 1);
});

test('context resolver is re-exported from opencode module', () => {
  assert.equal(createViaOpencodeExport, createModelContextResolver);
});

test('catalog parsers preserve context metadata aliases and provenance', async () => {
  const { modelIdsFromCache, fetchZenModels, syncProviderCatalog } = await import('../src/opencode.js');
  const cache = {
    p: {
      models: {
        'cache-model': { name: 'Cache Model', limit: { context: 524288 }, tool_call: true },
      },
    },
  };
  const cached = modelIdsFromCache(cache, { provider: 'p' });
  assert.equal(cached[0].context, 524288);
  assert.equal(cached[0].contextSource, 'models-dev');

  const live = await fetchZenModels({
    baseUrl: 'http://mock/v1', token: 'x', providerId: 'p',
    fetchImpl: async () => ({ ok: true, json: async () => ({ data: [{ id: 'live-model', context_length: 750000, max_output_tokens: 8192 }] }) }),
  });
  assert.equal(live.ok, true);
  assert.equal(live.models[0].context, 750000);
  assert.equal(live.models[0].contextSource, 'provider-models');
  assert.equal(live.models[0].outputTokens, 8192);

  const syncedLive = await syncProviderCatalog({
    provider: {
      id: 'p', liveModels: [{ modelId: 'svc', provider: 'p', name: 'Svc', context: 32768, tools: true }],
    },
    discovery: {
      config: { provider: { p: { models: { svc: { limit: { context: 262144 } } } } } },
      modelsCache: { p: { models: { svc: { limit: { context: 262144 }, tool_call: true } } } },
    },
  });
  assert.equal(syncedLive.models[0].context, 262144);
  assert.equal(syncedLive.models[0].contextSource, 'config-override');
  assert.equal(syncedLive.models[0].upstreamContextTokens, 32768);
  assert.equal(syncedLive.models[0].overrideConflict, true);
});

test('provider-direct config/cache models carry provenance and conflict flags', async () => {
  const { syncProviderCatalog } = await import('../src/opencode.js');
  const cacheResult = await syncProviderCatalog({
    provider: { id: 'p', baseUrl: 'http://mock/v1', token: 'x', authScheme: 'bearer' },
    discovery: {
      config: {},
      modelsCache: { p: { models: { cached: { context_window: 90000, tool_call: true } } } },
    },
    fetchImpl: async () => ({ ok: false, status: 500 }),
  });
  const cached = cacheResult.models.find((m) => m.modelId === 'cached');
  assert.equal(cached.context, 90000);
  assert.equal(cached.contextSource, 'models-dev');

  const configResult = await syncProviderCatalog({
    provider: { id: 'p', baseUrl: 'http://mock/v1', token: 'x', authScheme: 'bearer' },
    discovery: {
      config: { provider: { p: { models: { custom: { limit: { context: 64000 } } } } } },
      modelsCache: {},
    },
    fetchImpl: async () => ({ ok: false, status: 500 }),
  });
  const custom = configResult.models.find((m) => m.modelId === 'custom');
  assert.equal(custom.context, 64000);
  assert.equal(custom.contextSource, 'config-override');
});
