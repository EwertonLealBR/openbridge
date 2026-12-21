import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateTabToken } from '../src/context.js';
import { createContextTracker } from '../src/context-tracker.js';

const model = (id, limit, source = 'live-api') => ({
  provider: 'p', modelId: id, fullModelId: `claude-code/p/${id}`, contextLimit: limit,
  limitSource: source, upstreamContextTokens: limit, overrideConflict: false,
});

function launch(token, modelId, window) {
  return { tabToken: token, launchModel: `claude-code/p/${modelId}`, launchWindowTokens: window, launchLimitSource: 'live-api', overrideConflict: false };
}

test('tracker isolates concurrent tabs even on the same model', () => {
  let now = 1000;
  const tracker = createContextTracker({ now: () => now });
  const t1 = generateTabToken();
  const t2 = generateTabToken();
  const t3 = generateTabToken();
  tracker.updateAfterResponse(t1, {
    model: model('a', 200000), usage: { input_tokens: 1000, cache_read_input_tokens: 500 }, messageCount: 1,
    launch: launch(t1, 'a', 200000),
  });
  tracker.updateAfterResponse(t2, {
    model: model('a', 200000), usage: { input_tokens: 50, cache_read_input_tokens: 10 }, messageCount: 1,
    launch: launch(t2, 'a', 200000),
  });
  tracker.updateAfterResponse(t3, {
    model: model('b', 4194304), usage: { input_tokens: 3000 }, messageCount: 1,
    launch: launch(t3, 'b', 4194304),
  });
  const s1 = tracker.getOrCreate(t1);
  const s2 = tracker.getOrCreate(t2);
  const s3 = tracker.getOrCreate(t3);
  assert.notEqual(s1.tabId, s2.tabId);
  assert.equal(s1.usage.contextUsedTokens, 1500);
  assert.equal(s2.usage.contextUsedTokens, 60);
  assert.equal(s3.usage.contextUsedTokens, 3000);
  assert.equal(s1.usage.utilizationPct, 0.8);
  assert.equal(s3.activeModel.contextLimit, 4194304);
  assert.equal(s1.byModel['claude-code/p/a'].contextUsedTokens, 1500);
  assert.equal(s2.byModel['claude-code/p/a'].contextUsedTokens, 60);
});

test('tracker updates selected model total window and preserves byModel across A -> B -> A -> unknown', () => {
  const token = generateTabToken();
  const tracker = createContextTracker();
  tracker.updateAfterResponse(token, {
    model: model('a', 4194304), usage: { input_tokens: 10000 }, messageCount: 1,
    launch: launch(token, 'a', 4194304),
  });
  const b = tracker.project(token, model('b', 200000), launch(token, 'a', 4194304));
  assert.equal(b.activeModel.contextLimit, 200000);
  assert.equal(b.activeModel.windowMismatch, true);
  assert.equal(b.usage.utilizationPct, 5);
  assert.equal(b.usage.freeTokens, 190000);
  const a = tracker.project(token, model('a', 4194304), launch(token, 'a', 4194304));
  assert.equal(a.activeModel.contextLimit, 4194304);
  assert.equal(a.activeModel.windowMismatch, false);
  assert.equal(a.usage.utilizationPct, 0.2);
  const unknown = tracker.project(token, {
    provider: 'p', modelId: 'new', fullModelId: 'claude-code/p/new', contextLimit: null, limitSource: 'unknown',
  }, launch(token, 'a', 4194304));
  assert.equal(unknown.activeModel.contextLimit, null);
  assert.equal(unknown.usage.utilizationPct, null);
  assert.equal(unknown.usage.freeTokens, null);
});

test('A/B same window is not flagged as /context stale, different limit is', () => {
  const token = generateTabToken();
  const tracker = createContextTracker();
  const same = tracker.project(token, model('b', 200000), launch(token, 'a', 200000));
  assert.equal(same.activeModel.windowMismatch, false);
  const different = tracker.project(token, model('c', 100000), launch(token, 'a', 200000));
  assert.equal(different.activeModel.windowMismatch, true);
});

test('conversation reset clears only the cleared tab and keeps model metadata', () => {
  const token = generateTabToken();
  const other = generateTabToken();
  const tracker = createContextTracker();
  for (const tab of [token, other]) {
    tracker.updateAfterResponse(tab, {
      model: model('a', 200000), usage: { input_tokens: 1000 }, messageCount: 4,
      launch: launch(tab, 'a', 200000),
    });
  }
  tracker.updateAfterResponse(token, {
    model: model('a', 200000), usage: { input_tokens: 80 }, messageCount: 1,
    launch: launch(token, 'a', 200000),
  });
  const cleared = tracker.getOrCreate(token);
  const untouched = tracker.getOrCreate(other);
  assert.equal(cleared.usage.contextUsedTokens, 80, 'fresh turn after /clear is recorded, prior turns reset');
  assert.equal(cleared.usage.turnCount, 1);
  assert.equal(cleared.byModel['claude-code/p/a'].turnCount, 1);
  assert.equal(untouched.usage.contextUsedTokens, 1000);
  assert.equal(untouched.usage.turnCount, 1);
});

test('background requests do not overwrite tab usage and TTL eviction removes closed tabs', () => {
  let now = 5000;
  const tracker = createContextTracker({ ttlMs: 1000, maxTabs: 2, now: () => now });
  const token = generateTabToken();
  tracker.updateAfterResponse(token, {
    model: model('a', 200000), usage: { input_tokens: 500 }, messageCount: 1,
    launch: launch(token, 'a', 200000),
  });
  tracker.updateAfterResponse(token, {
    model: model('a', 200000), usage: { input_tokens: 9999 }, messageCount: 1,
    isConversationTurn: false, launch: launch(token, 'a', 200000),
  });
  assert.equal(tracker.getOrCreate(token).usage.contextUsedTokens, 500);
  assert.equal(tracker.evictIdle(now + 2000), 0);
});
