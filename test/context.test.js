import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT_SOURCE,
  extractContextTokens,
  extractOutputTokens,
  generateTabToken,
  hasOverrideConflict,
  isValidTabToken,
  normalizeUsage,
  parseScopedPath,
  resolveContextReserve,
  tabIdForToken,
  withContextLimit,
} from '../src/context.js';

test('context metadata extraction accepts generic provider aliases and rejects junk', () => {
  assert.equal(extractContextTokens({ context: 200000 }), 200000);
  assert.equal(extractContextTokens({ context_window: '524288' }), 524288);
  assert.equal(extractContextTokens({ context_length: 131072 }), 131072);
  assert.equal(extractContextTokens({ max_input_tokens: 1000000 }), 1000000);
  assert.equal(extractContextTokens({ max_model_len: 750000 }), 750000);
  assert.equal(extractContextTokens({ limit: { context: 900000 } }), 900000);
  assert.equal(extractContextTokens({ limit: { output: 8192 } }), null);
  assert.equal(extractContextTokens({ context: 'not-a-number' }), null);
  assert.equal(extractContextTokens(null), null);
  assert.equal(extractOutputTokens({ max_output_tokens: 16384 }), 16384);
  assert.equal(extractOutputTokens({ limit: { output: 4096 } }), 4096);
});

test('override conflict detects material local/upstream divergence only', () => {
  assert.equal(hasOverrideConflict(32768, 262144), true);
  assert.equal(hasOverrideConflict(262144, 32768), true);
  assert.equal(hasOverrideConflict(200000, 262144), false);
  assert.equal(hasOverrideConflict(200000, 200000), false);
  assert.equal(hasOverrideConflict(null, 200000), false);
});

test('usage normalization counts cached tokens once for normalized and prompt_tokens forms', () => {
  const anthropic = normalizeUsage({
    input_tokens: 100,
    cache_read_input_tokens: 50,
    cache_creation_input_tokens: 25,
    output_tokens: 7,
  });
  assert.equal(anthropic.inputTokens, 100);
  assert.equal(anthropic.cacheReadTokens, 50);
  assert.equal(anthropic.cacheCreationTokens, 25);
  assert.equal(anthropic.outputTokens, 7);
  assert.equal(anthropic.contextUsedTokens, 175);
  assert.equal(anthropic.usageSource, 'upstream');

  const openai = normalizeUsage({
    prompt_tokens: 175,
    prompt_tokens_details: { cached_tokens: 50, cache_write_tokens: 25 },
    completion_tokens: 7,
  });
  assert.equal(openai.inputTokens, 100);
  assert.equal(openai.cacheReadTokens, 50);
  assert.equal(openai.cacheCreationTokens, 25);
  assert.equal(openai.contextUsedTokens, 175);

  const estimated = normalizeUsage({}, { fallbackInputTokens: 1200 });
  assert.equal(estimated.contextUsedTokens, 1200);
  assert.equal(estimated.usageSource, 'estimated');
  const limited = withContextLimit(estimated, 200000);
  assert.equal(limited.freeTokens, 198800);
  assert.equal(limited.utilizationPct, 0.6);
  assert.equal(withContextLimit(estimated, null).utilizationPct, null);
});

test('scoped path parsing and tab tokens are strict and deterministic', () => {
  const token = generateTabToken();
  assert.equal(isValidTabToken(token), true);
  assert.equal(token.length, 22);
  assert.equal(/^#?[0-9a-f]{4}$/.test(tabIdForToken(token)), true);
  assert.equal(isValidTabToken('../evil'), false);
  assert.equal(isValidTabToken(''), false);
  assert.deepEqual(parseScopedPath(`/s/${token}/v1/messages`), { tabToken: token, path: '/v1/messages' });
  assert.deepEqual(parseScopedPath(`/s/${token}/openbridge/context`), { tabToken: token, path: '/openbridge/context' });
  assert.deepEqual(parseScopedPath('/s/bad/v1/messages'), { invalid: true });
  assert.equal(parseScopedPath('/v1/messages'), null);
});

test('context reserve is configurable and defaults relative to window', () => {
  assert.equal(resolveContextReserve(200000, {}), 10000);
  assert.equal(resolveContextReserve(1000000, {}), 33000);
  assert.equal(resolveContextReserve(1000, {}), 512);
  assert.equal(resolveContextReserve(200000, { OPENBRIDGE_CONTEXT_RESERVE_TOKENS: '0' }), 0);
  assert.equal(resolveContextReserve(200000, { OPENBRIDGE_CONTEXT_RESERVE_TOKENS: '1234' }), 1234);
  assert.equal(CONTEXT_SOURCE.UNKNOWN, 'unknown');
});
