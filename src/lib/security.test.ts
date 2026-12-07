import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateSafeArithmetic,
  parseSafeGitHubRepo,
  SlidingWindowRateLimiter,
  validateSafeBranch,
  validateSafeGitHubFilePath,
} from './security';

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

test('validateSafeGitHubFilePath rejects traversal and backslashes', () => {
  assert.equal(validateSafeGitHubFilePath('/src/App.tsx'), 'src/App.tsx');
  assert.equal(validateSafeGitHubFilePath('../secrets.env'), null);
  assert.equal(validateSafeGitHubFilePath('src\\bad.ts'), null);
});

test('validateSafeBranch normalizes suspicious branch names safely', () => {
  assert.equal(validateSafeBranch('feat/agent-ui'), 'feat/agent-ui');
  assert.equal(validateSafeBranch('../main'), 'main');
  assert.equal(validateSafeBranch(''), 'main');
});
