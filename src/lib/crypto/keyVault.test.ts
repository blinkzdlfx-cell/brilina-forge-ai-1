import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decryptApiKey,
  encryptApiKey,
  maskApiKeyHint,
} from './keyVault';

const TEST_SECRET = 'brilina-test-encryption-key-32-chars-ok';

test('encryptApiKey and decryptApiKey round-trip BYOK secret with AES-256-GCM', () => {
  const plaintext = 'AIzaSyTestSecretKey_1234567890';
  const ciphertext = encryptApiKey(plaintext, TEST_SECRET);
  assert.ok(ciphertext.startsWith('v1:'));
  assert.notEqual(ciphertext.includes(plaintext), true);

  const decrypted = decryptApiKey(ciphertext, TEST_SECRET);
  assert.equal(decrypted, plaintext);
});

test('decryptApiKey fails when using a wrong encryption key or tampered ciphertext', () => {
  const ciphertext = encryptApiKey('gsk_test_groq_key_9988', TEST_SECRET);
  assert.throws(() => decryptApiKey(ciphertext, 'another-wrong-secret-key-value'));

  const parts = ciphertext.split(':');
  parts[3] = `${parts[3].slice(0, -4)}AAAA`;
  assert.throws(() => decryptApiKey(parts.join(':'), TEST_SECRET));
});

test('encryptApiKey fails clearly when ENCRYPTION_KEY is missing or short', () => {
  assert.throws(() => encryptApiKey('secret', ''));
  assert.throws(() => encryptApiKey('secret', 'too-short'));
});

test('maskApiKeyHint obscures middle characters while preserving minimal hint', () => {
  assert.equal(maskApiKeyHint('gsk_1234567890abcdef'), 'gsk_••••cdef');
  assert.equal(maskApiKeyHint('short'), '••••');
});
