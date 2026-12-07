import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  assertNonDefaultSafeBranch,
  createGitHubAppJwt,
  getGitHubAppStatus,
  isGitHubAppConfigured,
  normalizePrivateKeyPem,
  verifyGitHubWebhookSignature,
} from './app';

test('normalizePrivateKeyPem handles escaped \\n newlines cleanly', () => {
  const normalized = normalizePrivateKeyPem(
    '"-----BEGIN RSA PRIVATE KEY-----\\nABC\\n-----END RSA PRIVATE KEY-----"',
  );
  assert.equal(
    normalized,
    '-----BEGIN RSA PRIVATE KEY-----\nABC\n-----END RSA PRIVATE KEY-----',
  );
});

test('createGitHubAppJwt generates a verifiable RS256 App JWT with proper claims', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const fixedNow = 1_760_000_000;
  const jwt = createGitHubAppJwt('123456', privateKey, fixedNow);
  const parts = jwt.split('.');
  assert.equal(parts.length, 3);

  const header = JSON.parse(
    Buffer.from(parts[0], 'base64url').toString('utf8'),
  ) as { alg: string; typ: string };
  const payload = JSON.parse(
    Buffer.from(parts[1], 'base64url').toString('utf8'),
  ) as { iss: string; iat: number; exp: number };

  assert.equal(header.alg, 'RS256');
  assert.equal(header.typ, 'JWT');
  assert.equal(payload.iss, '123456');
  assert.equal(payload.iat, fixedNow - 60);
  assert.equal(payload.exp, fixedNow + 540);

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`);
  verifier.end();
  assert.equal(
    verifier.verify(publicKey, Buffer.from(parts[2], 'base64url')),
    true,
  );
});

test('verifyGitHubWebhookSignature validates authentic sha256 HMAC and rejects tampering', () => {
  const secret = 'whsec_test_github_app_secret_987654';
  const payload = JSON.stringify({
    action: 'created',
    installation: { id: 999111 },
  });
  const digest = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex');

  assert.equal(
    verifyGitHubWebhookSignature(payload, `sha256=${digest}`, secret),
    true,
  );
  assert.equal(
    verifyGitHubWebhookSignature(`${payload} `, `sha256=${digest}`, secret),
    false,
  );
  assert.equal(
    verifyGitHubWebhookSignature(payload, digest, secret),
    false,
  );
  assert.equal(
    verifyGitHubWebhookSignature(payload, `sha256=${digest}`, 'wrong-secret'),
    false,
  );
});

test('assertNonDefaultSafeBranch strictly blocks direct writes to main/master/default branch', () => {
  assert.throws(() => assertNonDefaultSafeBranch('main', 'main'));
  assert.throws(() => assertNonDefaultSafeBranch('master', 'main'));
  assert.throws(() => assertNonDefaultSafeBranch('develop', 'develop'));
  assert.throws(() => assertNonDefaultSafeBranch('../weird', 'main'));
  assert.equal(
    assertNonDefaultSafeBranch('brilina/task-abcd1234', 'main'),
    'brilina/task-abcd1234',
  );
});

test('getGitHubAppStatus reports honest readiness without throwing', () => {
  const emptyStatus = getGitHubAppStatus({});
  assert.equal(emptyStatus.configured, false);
  assert.equal(emptyStatus.webhookConfigured, false);
  assert.equal(isGitHubAppConfigured({}), false);

  const configuredStatus = getGitHubAppStatus({
    GITHUB_APP_ID: '42',
    GITHUB_APP_SLUG: 'brilina-forge-app',
    GITHUB_APP_PRIVATE_KEY:
      '-----BEGIN PRIVATE KEY-----\\nMII...\\n-----END PRIVATE KEY-----',
    GITHUB_WEBHOOK_SECRET: 'secret123',
  });
  assert.equal(configuredStatus.configured, true);
  assert.equal(configuredStatus.webhookConfigured, true);
  assert.equal(
    configuredStatus.installUrl,
    'https://github.com/apps/brilina-forge-app/installations/new',
  );
});
