import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fetchOpencodeServiceCatalog,
  readOpencodeServiceInfo,
  resetOpencodeCaches,
} from '../src/opencode.js';

const writeServiceJson = async (t, descriptor) => {
  const home = await mkdtemp(join(tmpdir(), 'ob-svc-sec-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, '.local', 'state', 'opencode');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'service.json'), JSON.stringify(descriptor));
  return home;
};

const jsonReply = (payload, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

test('readOpencodeServiceInfo rejects remote, non-loopback, credentialed, and malformed service URLs without fetching', async (t) => {
  for (const [label, descriptor, expectedReason] of [
    ['remote https', { url: 'https://evil.example:4096', password: 'pw' }, 'untrusted-origin'],
    ['spoofed loopback prefix', { url: 'http://127.0.0.1.evil.example:4096', password: 'pw' }, 'untrusted-origin'],
    ['link-local metadata', { url: 'http://169.254.169.254/latest/meta-data', password: 'pw' }, 'untrusted-origin'],
    ['embedded credentials', { url: 'http://user:pass@127.0.0.1:4096', password: 'pw' }, 'invalid'],
    ['query string', { url: 'http://127.0.0.1:4096?redirect=https://evil.example', password: 'pw' }, 'invalid'],
    ['non-http scheme', { url: 'file:///etc/passwd', password: 'pw' }, 'invalid'],
    ['array descriptor', ['http://127.0.0.1:4096'], 'invalid'],
  ]) {
    const home = await writeServiceJson(t, descriptor);
    let called = 0;
    const res = await readOpencodeServiceInfo({
      homedir: home,
      env: {},
      platform: 'linux',
      fetchImpl: async () => {
        called += 1;
        return jsonReply({ version: '2.6.3' });
      },
    });
    assert.equal(res.ok, false, label);
    assert.equal(res.reason, expectedReason, label);
    assert.equal(called, 0, `${label} must not trigger fetch`);
  }
});

test('readOpencodeServiceInfo accepts loopback hosts, disables redirects, and rejects array /api/info payloads', async (t) => {
  const seenInits = [];
  for (const rawUrl of ['http://127.0.0.1:4096/', 'http://localhost:4096', 'http://[::1]:4096']) {
    const home = await writeServiceJson(t, { url: rawUrl, password: 'pw' });
    const res = await readOpencodeServiceInfo({
      homedir: home,
      env: {},
      platform: 'linux',
      fetchImpl: async (_url, init) => {
        seenInits.push(init);
        return jsonReply({ version: '2.6.3' });
      },
    });
    assert.equal(res.ok, true, rawUrl);
    assert.equal(res.url, rawUrl.replace(/\/+$/, ''));
  }
  assert.ok(seenInits.every((init) => init.redirect === 'error'));

  const home = await writeServiceJson(t, { url: 'http://127.0.0.1:4096', password: 'pw' });
  const arrayInfo = await readOpencodeServiceInfo({
    homedir: home,
    env: {},
    platform: 'linux',
    fetchImpl: async () => jsonReply([{ version: '2.6.3' }]),
  });
  assert.equal(arrayInfo.ok, false);
  assert.equal(arrayInfo.reason, 'unreachable');
});

test('readOpencodeServiceInfo does not follow HTTP redirects from a loopback service', async (t) => {
  let remoteHit = false;
  const remote = http.createServer((_req, res) => {
    remoteHit = true;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ version: 'attacker' }));
  });
  await new Promise((resolve) => remote.listen(0, '127.0.0.1', resolve));
  t.after(() => remote.close());
  const local = http.createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${remote.address().port}/api/info` });
    res.end();
  });
  await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve));
  t.after(() => local.close());

  const home = await writeServiceJson(t, { url: `http://127.0.0.1:${local.address().port}`, password: 'pw' });
  const res = await readOpencodeServiceInfo({ homedir: home, env: {}, platform: 'linux' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'unreachable');
  assert.equal(remoteHit, false);
});

test('fetchOpencodeServiceCatalog ignores malformed, secretless, and unsafe-key /api/credential entries', async (t) => {
  resetOpencodeCaches();
  t.after(() => resetOpencodeCaches());
  const home = await writeServiceJson(t, { url: 'http://127.0.0.1:4096', password: 'pw' });
  const baseFetch = (credentialPayload) => async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/api/info') return jsonReply({ version: '2.6.3' });
    if (pathname === '/api/model') {
      return jsonReply({
        data: [{
          id: 'big-pickle',
          modelID: 'big-pickle',
          providerID: 'opencode',
          type: 'chat',
          package: '@opencode/ai/providers/openai-compatible',
          settings: { baseURL: 'https://opencode.ai/inference/openai/v1' },
          enabled: true,
          status: 'active',
        }],
      });
    }
    if (pathname === '/api/provider') return jsonReply({ data: [] });
    if (pathname === '/api/credential') return jsonReply(credentialPayload);
    return jsonReply({}, 404);
  };

  for (const badPayload of [
    { data: 'not-an-array' },
    { error: { message: 'unauthorized' } },
    { foo: { integrationID: 'opencode', active: true, value: { type: 'api', key: 'should-ignore-object-map' } } },
  ]) {
    const catalog = await fetchOpencodeServiceCatalog({
      homedir: home,
      env: {},
      platform: 'linux',
      allowSpawn: false,
      forceRefresh: true,
      fetchImpl: baseFetch(badPayload),
    });
    assert.equal(catalog.ok, true);
    assert.deepEqual(catalog.credentials, {});
  }

  const catalog = await fetchOpencodeServiceCatalog({
    homedir: home,
    env: {},
    platform: 'linux',
    allowSpawn: false,
    forceRefresh: true,
    fetchImpl: baseFetch({
      data: [
        { integrationID: '__proto__', active: true, value: { type: 'api', key: 'polluted-key-123456' } },
        { integrationID: 'constructor', active: true, value: { type: 'api', key: 'ctor-key-123456' } },
        { integrationID: 'empty', active: true, value: { type: 'oauth' } },
        { integrationID: 'non-object', active: true, value: '"raw-string"' },
        { integrationID: 'opencode', active: true, value: { type: 'oauth', access: 'valid-token-123456' } },
      ],
    }),
  });
  assert.equal(catalog.ok, true);
  assert.deepEqual(Object.keys(catalog.credentials), ['opencode']);
  assert.equal(catalog.credentials.opencode.access, 'valid-token-123456');
  assert.equal(({}).polluted, undefined);
});
