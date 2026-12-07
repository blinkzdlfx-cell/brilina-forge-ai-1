import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getSystemProviderReadiness,
  ProviderConfigurationError,
  resolveModelAndProvider,
  resolveProviderCredentials,
} from './registry';

test('resolveModelAndProvider maps models strictly to their declared provider', () => {
  assert.deepEqual(resolveModelAndProvider('gemini-4-hydrogen'), {
    model: 'gemini-4-hydrogen',
    provider: 'gemini',
  });
  assert.deepEqual(resolveModelAndProvider('llama-3.3-70b-versatile'), {
    model: 'llama-3.3-70b-versatile',
    provider: 'groq',
  });
  assert.deepEqual(
    resolveModelAndProvider('@cf/qwen/qwen2.5-coder-32b-instruct'),
    {
      model: '@cf/qwen/qwen2.5-coder-32b-instruct',
      provider: 'cloudflare',
    },
  );
  assert.deepEqual(resolveModelAndProvider('Qwen/Qwen2.5-Coder-32B-Instruct'), {
    model: 'Qwen/Qwen2.5-Coder-32B-Instruct',
    provider: 'huggingface',
  });
});

test('resolveProviderCredentials never silently falls back across providers', () => {
  assert.throws(
    () =>
      resolveProviderCredentials({
        provider: 'groq',
        env: { GEMINI_API_KEY: 'AIza-system-key' },
      }),
    (err: unknown) =>
      err instanceof ProviderConfigurationError && err.provider === 'groq',
  );

  assert.throws(
    () =>
      resolveProviderCredentials({
        provider: 'huggingface',
        env: { GEMINI_API_KEY: 'AIza-system-key', GROQ_API_KEY: 'gsk-sys' },
      }),
    (err: unknown) =>
      err instanceof ProviderConfigurationError &&
      err.provider === 'huggingface',
  );
});

test('resolveProviderCredentials prefers BYOK over system env for the same provider', () => {
  const creds = resolveProviderCredentials({
    provider: 'groq',
    byok: { apiKey: 'gsk_user_byok' },
    env: { GROQ_API_KEY: 'gsk_system_key' },
  });
  assert.equal(creds.apiKey, 'gsk_user_byok');
  assert.equal(creds.source, 'byok');
});

test('getSystemProviderReadiness ignores template placeholder GEMINI_API_KEY', () => {
  const readiness = getSystemProviderReadiness({
    GEMINI_API_KEY: 'MY_GEMINI_API_KEY',
    GROQ_API_KEY: 'gsk_live_key',
  });
  assert.equal(readiness.gemini, false);
  assert.equal(readiness.groq, true);
  assert.equal(readiness.cloudflare, false);
  assert.equal(readiness.huggingface, false);
});
