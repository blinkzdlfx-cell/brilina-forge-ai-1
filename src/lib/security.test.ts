import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionToken,
  evaluateSafeArithmetic,
  hashPassword,
  parseSafeGitHubRepo,
  SlidingWindowRateLimiter,
  verifyPassword,
  verifySessionToken,
} from './security';

test('hashPassword and verifyPassword validate scrypt hashes securely', () => {
  const hash = hashPassword('BrilinaForge2026!');
  assert.ok(hash.includes(':'));
  assert.equal(verifyPassword('BrilinaForge2026!', hash), true);
  assert.equal(verifyPassword('WrongPassword', hash), false);
});

test('createSessionToken and verifySessionToken round-trip and reject tampering', () => {
  const token = createSessionToken({
    userId: 'u-123',
    email: 'dev@brilina.ai',
    displayName: 'Brilina Dev',
  });
  const payload = verifySessionToken(token);
  assert.ok(payload);
  assert.equal(payload.userId, 'u-123');
  assert.equal(payload.email, 'dev@brilina.ai');

  const tampered = `${token.slice(0, -3)}xxx`;
  assert.equal(verifySessionToken(tampered), null);
});

test('evaluateSafeArithmetic computes expressions without eval', () => {
  assert.equal(evaluateSafeArithmetic('(12 + 8) * 3 - 4 / 2'), 58);
  assert.equal(evaluateSafeArithmetic('2 ^ 5'), 32);
  assert.throws(() => evaluateSafeArithmetic('process.exit(1)'));
  assert.throws(() => evaluateSafeArithmetic('10 / 0'));
});

test('SlidingWindowRateLimiter enforces per-key quota', () => {
  const limiter = new SlidingWindowRateLimiter(2, 1000);
  const t0 = 10_000;
  assert.equal(limiter.check('user1', t0).allowed, true);
  assert.equal(limiter.check('user1', t0 + 100).allowed, true);
  const blocked = limiter.check('user1', t0 + 200);
  assert.equal(blocked.allowed, false);
  assert.equal(limiter.check('user1', t0 + 1200).allowed, true);
});

test('parseSafeGitHubRepo accepts valid repos and rejects SSRF/traversal', () => {
  assert.deepEqual(parseSafeGitHubRepo('vercel/next.js'), {
    owner: 'vercel',
    repo: 'next.js',
  });
  assert.deepEqual(
    parseSafeGitHubRepo('https://github.com/openai/codex.git'),
    { owner: 'openai', repo: 'codex' },
  );
  assert.equal(parseSafeGitHubRepo('../../etc/passwd'), null);
  assert.equal(parseSafeGitHubRepo('http://127.0.0.1/repo'), null);
});
