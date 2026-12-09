import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyProviderError, parseRetryAfterHeader } from './errors';

test('classifyProviderError distinguishes quota, auth, invalid_model, capability_mismatch, malformed_request, timeout, transient', () => {
  const quota = classifyProviderError({
    provider: 'gemini',
    httpStatus: 429,
    retryAfterHeader: '12',
    err: new Error('RESOURCE_EXHAUSTED'),
  });
  assert.equal(quota.code, 'quota');
  assert.equal(quota.retryAfterSeconds, 12);
  assert.equal(quota.retryable, true);

  // Broad 400 error MUST NOT be classified as quota or auth
  const malformed = classifyProviderError({
    provider: 'gemini',
    httpStatus: 400,
    err: new Error('INVALID_ARGUMENT: JSON schema property invalid near 400 chars'),
  });
  assert.equal(malformed.code, 'malformed_request');
  assert.equal(malformed.retryable, false);

  const auth = classifyProviderError({
    provider: 'groq',
    httpStatus: 401,
    err: new Error('invalid_api_key secret-123456'),
    secretsToRedact: ['secret-123456'],
  });
  assert.equal(auth.code, 'auth');
  assert.equal(auth.message.includes('secret-123456'), false);

  const invalidModel = classifyProviderError({
    provider: 'gemini',
    httpStatus: 404,
    err: new Error('models/gemini-old is not found for api version'),
  });
  assert.equal(invalidModel.code, 'invalid_model');

  const capMismatch = classifyProviderError({
    provider: 'cloudflare',
    httpStatus: 400,
    err: new Error('tool_use_failed: function calling is not supported on this model'),
  });
  assert.equal(capMismatch.code, 'capability_mismatch');

  const timeoutErr = classifyProviderError({
    provider: 'huggingface',
    err: Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }),
  });
  assert.equal(timeoutErr.code, 'timeout_or_cancelled');
  assert.equal(timeoutErr.retryable, true);

  const transient = classifyProviderError({
    provider: 'groq',
    httpStatus: 503,
    err: new Error('Service unavailable'),
  });
  assert.equal(transient.code, 'transient');
  assert.equal(transient.retryable, true);

  assert.equal(parseRetryAfterHeader('30'), 30);
});
