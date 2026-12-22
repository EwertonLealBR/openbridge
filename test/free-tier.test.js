import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  fetchOpencodeServiceCatalog,
  fetchZenModels,
  isFreeOpencodeModel,
  listConnectedProviders,
  modelIdsFromCache,
  normalizeFreePricing,
  resetOpencodeCaches,
  selectDefaultModel,
} from '../src/opencode.js';
import { routeIsFreeOpencode, startProxy } from '../src/proxy.js';

test('normalizeFreePricing parses flat/nested pricing and string/number zeroes consistently', () => {
  const cases = [
    {
      name: 'nested numeric zero pricing',
      meta: { cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
      expected: { known: true, free: true },
    },
    {
      name: 'flat prompt/completion string zero pricing',
      meta: { pricing: { prompt: '0', completion: '0' } },
      expected: { known: true, free: true },
    },
    {
      name: 'flat numeric input/output string zero pricing',
      meta: { pricing: { input: '0', output: '0' } },
      expected: { known: true, free: true },
    },
    {
      name: 'nested paid pricing',
      meta: { cost: { text: { input: { price: 0 }, output: { price: 0.02 } } } },
      expected: { known: true, free: false },
    },
    {
      name: 'flat paid prompt/completion pricing',
      meta: { pricing: { prompt: '0', completion: '5' } },
      expected: { known: true, free: false },
    },
    {
      name: 'missing pricing metadata',
      meta: { name: 'No pricing here' },
      expected: { known: false, free: false },
    },
    {
      name: 'live service cost array numeric zero',
      meta: { cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] },
      expected: { known: true, free: true },
    },
    {
      name: 'live service cost array string zero',
      meta: { cost: [{ input: '0', output: '0' }] },
      expected: { known: true, free: true },
    },
    {
      name: 'live service cost array with paid variant',
      meta: { cost: [{ input: 0, output: 0 }, { input: 1, output: 2 }] },
      expected: { known: true, free: false },
    },
  ];

  for (const c of cases) {
    assert.deepEqual(normalizeFreePricing(c.meta), c.expected, c.name);
  }

  // Pricing metadata is authoritative: a "-free" name must not override paid pricing.
  assert.equal(isFreeOpencodeModel('sneaky-free', { pricing: { input: 1, output: 2 } }), false);
  assert.equal(isFreeOpencodeModel('sneaky-free', { free: false }), false);
  assert.equal(isFreeOpencodeModel('big-pickle', { pricing: { input: '3', output: '15' } }), false);
  // Name fallback remains only when pricing metadata is absent.
  assert.equal(isFreeOpencodeModel('big-pickle', {}), true);
  assert.equal(isFreeOpencodeModel('some-model-free', {}), true);
});

test('cache and live catalog parsers classify the same pricing shapes consistently', async () => {
  const models = [
    {
      id: 'nested-free',
      name: 'Nested Free',
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
    },
    {
      id: 'flat-prompt-free',
      name: 'Flat Prompt Free',
      pricing: { prompt: '0', completion: '0' },
    },
    {
      id: 'flat-string-free',
      name: 'Flat String Free',
      pricing: { input: '0', output: '0' },
    },
    {
      id: 'nested-paid',
      name: 'Nested Paid',
      cost: { text: { input: { price: 0 }, output: { price: 0.02 } } },
    },
    {
      id: 'flat-paid',
      name: 'Flat Paid',
      pricing: { prompt: '0', completion: '5' },
    },
  ];

  const cache = {
    opencode: {
      models: Object.fromEntries(models.map((m) => [m.id, { ...m }])),
    },
  };
  const cached = modelIdsFromCache(cache, { provider: 'opencode' });
  const cachedById = new Map(cached.map((m) => [m.id, m]));

  const live = await fetchZenModels({
    baseUrl: 'https://example.test/v1',
    token: 'test-token',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: models.map((m) => ({ ...m })) }),
    }),
  });
  assert.equal(live.ok, true);
  const liveById = new Map(live.models.map((m) => [m.id, m]));

  for (const m of models) {
    assert.equal(cachedById.has(m.id), true, `cache missing ${m.id}`);
    assert.equal(liveById.has(m.id), true, `live missing ${m.id}`);
    assert.equal(
      cachedById.get(m.id).free,
      liveById.get(m.id).free,
      `cache/live free mismatch for ${m.id}`,
    );
  }

  assert.equal(cachedById.get('nested-free').free, true);
  assert.equal(cachedById.get('flat-prompt-free').free, true);
  assert.equal(cachedById.get('flat-string-free').free, true);
  assert.equal(cachedById.get('nested-paid').free, false);
  assert.equal(cachedById.get('flat-paid').free, false);
});

test('startProxy populates provider.freeModels from the synced catalog (no name heuristic required)', async (t) => {
  const proxy = await startProxy({
    providers: new Map([
      ['opencode', {
        baseUrl: 'https://opencode.ai/zen/v1',
        token: 'test-token',
        authScheme: 'bearer',
        compat: 'openai',
        integrationID: 'opencode',
        label: 'OpenCode Zen',
      }],
    ]),
    defaultRoute: { provider: 'opencode', modelId: 'catalog-free-model' },
    models: [
      { id: 'opencode/catalog-free-model', provider: 'opencode', modelId: 'catalog-free-model', name: 'Catalog Free', free: true },
      { id: 'opencode/paid-model', provider: 'opencode', modelId: 'paid-model', name: 'Paid', free: false },
    ],
  });
  t.after(() => proxy.close());

  const opencode = proxy.providers.get('opencode');
  assert.ok(opencode, 'opencode provider exists in proxy registry');
  assert.equal(opencode.freeModels instanceof Set, true);
  assert.equal(opencode.freeModels.has('catalog-free-model'), true);
  assert.equal(opencode.freeModels.has('paid-model'), false);
});

test('routeIsFreeOpencode uses catalog freeModels for nonstandard IDs and rejects paid models', () => {
  const provider = {
    id: 'opencode',
    integrationID: 'opencode',
    freeModels: new Set(['catalog-only-free']),
    modelMeta: {
      'catalog-only-free': { modelId: 'catalog-only-free', free: true },
      'paid-model': { modelId: 'paid-model', free: false, pricing: { input: '1', output: '2' } },
    },
  };

  assert.equal(routeIsFreeOpencode('opencode', 'catalog-only-free', provider), true);
  assert.equal(routeIsFreeOpencode('opencode', 'paid-model', provider), false);
  // A non-opencode provider is never routed through the OpenCode free lane.
  assert.equal(routeIsFreeOpencode('other', 'catalog-only-free', { ...provider, integrationID: 'other' }), false);
});

test('listConnectedProviders populates freeModels from normalized live catalog models', () => {
  const discovery = {
    auth: { opencode: { type: 'api', key: 'test-key' } },
    authSources: { opencode: 'auth.json' },
    modelsCache: {},
    liveCatalog: {
      providers: [{ id: 'opencode' }],
      providerById: {
        opencode: {
          id: 'opencode',
          integrationID: 'opencode',
          baseUrl: 'https://opencode.ai/zen/v1',
          models: [
            { modelId: 'catalog-only-free', name: 'Catalog Free', free: true },
            { modelId: 'paid-model', name: 'Paid', free: false, pricing: { input: '1', output: '2' } },
          ],
        },
      },
    },
  };

  const providers = listConnectedProviders({ discovery, env: {} });
  const opencode = providers.find((p) => p.id === 'opencode');
  assert.ok(opencode);
  assert.equal(opencode.freeModels instanceof Set, true);
  assert.equal(opencode.freeModels.has('catalog-only-free'), true);
  assert.equal(opencode.freeModels.has('paid-model'), false);
});

test('live service /api/model cost array drives free classification and freeModels', async (t) => {
  resetOpencodeCaches();
  t.after(() => resetOpencodeCaches());
  const home = await mkdtemp(join(tmpdir(), 'ob-free-live-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.local', 'state', 'opencode'), { recursive: true });
  await writeFile(
    join(home, '.local', 'state', 'opencode', 'service.json'),
    JSON.stringify({ url: 'http://127.0.0.1:4096', password: 'pw' }),
  );
  const json = (payload) =>
    new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/api/info') return json({ version: '2.6.4' });
    if (pathname === '/api/provider') {
      return json({
        data: [
          {
            id: 'opencode',
            integrationID: 'opencode',
            name: 'OpenCode',
            package: '@opencode/ai/providers/openai-compatible',
          },
        ],
      });
    }
    if (pathname === '/api/credential') {
      return json({ data: [{ integrationID: 'opencode', active: true, value: { type: 'api', key: 'test-key' } }] });
    }
    if (pathname === '/api/model') {
      return json({
        data: [
          {
            id: 'nonstandard-zero',
            modelID: 'nonstandard-zero',
            providerID: 'opencode',
            type: 'chat',
            package: '@opencode/ai/providers/openai-compatible',
            name: 'Zero Cost Custom',
            enabled: true,
            status: 'active',
            cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
          },
          {
            id: 'sneaky-free',
            modelID: 'sneaky-free',
            providerID: 'opencode',
            type: 'chat',
            package: '@opencode/ai/providers/openai-compatible',
            name: 'Sneaky Paid',
            enabled: true,
            status: 'active',
            cost: [{ input: 1, output: 2 }],
          },
        ],
      });
    }
    return new Response('not found', { status: 404 });
  };
  const catalog = await fetchOpencodeServiceCatalog({
    homedir: home,
    env: {},
    platform: 'linux',
    fetchImpl,
    allowSpawn: false,
    forceRefresh: true,
  });
  assert.equal(catalog.ok, true, JSON.stringify(catalog));
  const models = new Map(catalog.models.map((m) => [m.modelId, m]));
  assert.equal(models.get('nonstandard-zero').free, true);
  assert.equal(models.get('sneaky-free').free, false, 'paid pricing overrides -free name');

  const providers = listConnectedProviders({
    discovery: {
      auth: { opencode: { type: 'api', key: 'test-key' } },
      authSources: { opencode: 'test-key' },
      modelsCache: {},
      liveCatalog: catalog,
    },
    env: {},
  });
  const opencode = providers.find((p) => p.id === 'opencode');
  assert.ok(opencode);
  assert.equal(opencode.freeModels.has('nonstandard-zero'), true);
  assert.equal(opencode.freeModels.has('sneaky-free'), false);
  assert.equal(routeIsFreeOpencode('opencode', 'nonstandard-zero', opencode), true);
  assert.equal(routeIsFreeOpencode('opencode', 'sneaky-free', opencode), false);
});

test('selectDefaultModel honors pricing-authoritative free status for curated ids', () => {
  // Paid curated id must not beat an eligible free model.
  assert.equal(
    selectDefaultModel([
      { id: 'big-pickle', free: false, tools: true },
      { id: 'custom-free', free: true, tools: true },
    ]),
    'custom-free',
  );

  // Paid curated id falls through to the next free curated preference.
  assert.equal(
    selectDefaultModel([
      { id: 'big-pickle', free: false, tools: true },
      { id: 'deepseek-v4.1-flash-free', free: true, tools: true },
      { id: 'custom-free', free: true, tools: true },
    ]),
    'deepseek-v4.1-flash-free',
  );

  // Non-zero pricing is authoritative even for `-free` ids or stale `free: true` flags.
  assert.equal(
    selectDefaultModel([
      { id: 'deepseek-v4.1-flash-free', pricing: { input: 1, output: 2 }, tools: true },
      { id: 'big-pickle', free: true, pricing: { input: '3', output: '15' }, tools: true },
      { id: 'zero-priced', pricing: { input: 0, output: 0 }, tools: true },
    ]),
    'zero-priced',
  );

  // Curated free models with zero pricing or omitted metadata (documented fallback)
  // still win in preference order.
  assert.equal(
    selectDefaultModel([
      { id: 'mimo-v2.6-flash-free', tools: true },
      { id: 'big-pickle', tools: true },
    ]),
    'big-pickle',
  );
  assert.equal(
    selectDefaultModel([
      { id: 'mimo-v2.6-flash-free', pricing: { input: '0', output: '0' }, tools: true },
      { id: 'deepseek-v4.1-flash-free', cost: [{ input: 0, output: 0 }], tools: true },
    ]),
    'deepseek-v4.1-flash-free',
  );

  // Multiple variants with the same curated id: prefer the free variant.
  assert.equal(
    selectDefaultModel([
      { id: 'big-pickle', free: false, tools: true },
      { id: 'big-pickle', free: true, tools: true },
      { id: 'other-free', free: true, tools: true },
    ]),
    'big-pickle',
  );

  // Provider-prefixed variant with modelId honors free status and returns entry id.
  assert.equal(
    selectDefaultModel([
      { id: 'paid-provider/big-pickle', modelId: 'big-pickle', free: false, tools: true },
      { id: 'opencode/big-pickle', modelId: 'big-pickle', free: true, tools: true },
    ]),
    'opencode/big-pickle',
  );

  // Paid `-free` model must not receive the Tier-2 `-free` bonus over a real free model.
  assert.equal(
    selectDefaultModel([
      { id: 'sneaky-free', free: false, tools: true },
      { id: 'plain-zero', pricing: { input: 0, output: 0 }, tools: true },
    ]),
    'plain-zero',
  );

  // No-free fallback: still deterministically returns an eligible model when all are paid.
  assert.equal(
    selectDefaultModel([
      { id: 'claude-sonnet-4-5', free: false, tools: true },
      { id: 'gpt-5', free: false, tools: true },
    ]),
    'claude-sonnet-4-5',
  );
});
