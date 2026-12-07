/**
 * ============================================================================
 * Brilina Forge AI — Server-Side Auth, Password Hashing & Sliding Rate Limiter
 * ============================================================================
 * Security design:
 * - Password hashing uses Node `crypto.scryptSync` with 16-byte random salt
 *   and `crypto.timingSafeEqual` verification.
 * - Session tokens are HMAC-SHA256 signed payloads using `process.env.SESSION_SECRET`
 *   with a runtime-generated `crypto.randomBytes(32)` fallback (kept in memory).
 * - Browser clients store the returned Bearer token strictly in React state
 *   memory (never in `localStorage` or `sessionStorage`).
 * - Can be swapped with Supabase Auth JWT verification (`SUPABASE_JWT_SECRET`)
 *   or Neon Auth without changing UI components.
 */

import crypto from 'crypto';

const RUNTIME_FALLBACK_SECRET = crypto.randomBytes(32).toString('hex');

function getSigningSecret(): string {
  return process.env.SESSION_SECRET?.trim() || RUNTIME_FALLBACK_SECRET;
}

export interface SessionPayload {
  userId: string;
  email: string;
  displayName: string;
  exp: number;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;

  const actualBuf = crypto.scryptSync(password, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function createSessionToken(
  user: { userId: string; email: string; displayName: string },
  ttlSeconds: number = 60 * 60 * 24 * 7,
): string {
  const payload: SessionPayload = {
    userId: user.userId,
    email: user.email,
    displayName: user.displayName,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', getSigningSecret())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${signature}`;
}

export function verifySessionToken(token: string): SessionPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, signature] = parts;
  if (!encoded || !signature) return null;

  const expectedSig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) return null;

  try {
    const payload = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    ) as SessionPayload;
    if (!payload.userId || !payload.exp) return null;
    if (payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * Safe deterministic math evaluator for Agent Tool Calling (no `eval()` or
 * `new Function()`, strictly parses numeric arithmetic + - * / ( ) % ^).
 */
export function evaluateSafeArithmetic(expression: string): number {
  const tokens = expression.match(/\d+(?:\.\d+)?|[+\-*/()%^]/g);
  if (!tokens || tokens.join('') !== expression.replace(/\s+/g, '')) {
    throw new Error('Only numbers and + - * / % ^ ( ) operators are allowed.');
  }

  let pos = 0;

  function parseExpression(): number {
    let left = parseTerm();
    while (tokens![pos] === '+' || tokens![pos] === '-') {
      const op = tokens![pos++];
      const right = parseTerm();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  function parseTerm(): number {
    let left = parsePower();
    while (
      tokens![pos] === '*' ||
      tokens![pos] === '/' ||
      tokens![pos] === '%'
    ) {
      const op = tokens![pos++];
      const right = parsePower();
      if ((op === '/' || op === '%') && right === 0) {
        throw new Error('Division by zero');
      }
      if (op === '*') left *= right;
      else if (op === '/') left /= right;
      else left %= right;
    }
    return left;
  }

  function parsePower(): number {
    const base = parseFactor();
    if (tokens![pos] === '^') {
      pos++;
      return Math.pow(base, parsePower());
    }
    return base;
  }

  function parseFactor(): number {
    const tok = tokens![pos];
    if (tok === '-') {
      pos++;
      return -parseFactor();
    }
    if (tok === '+') {
      pos++;
      return parseFactor();
    }
    if (tok === '(') {
      pos++;
      const val = parseExpression();
      if (tokens![pos] !== ')') throw new Error('Mismatched parentheses');
      pos++;
      return val;
    }
    if (tok !== undefined && /^\d+(?:\.\d+)?$/.test(tok)) {
      pos++;
      return Number(tok);
    }
    throw new Error('Unexpected token in expression');
  }

  const result = parseExpression();
  if (pos !== tokens.length) {
    throw new Error('Invalid trailing tokens in expression');
  }
  return result;
}

/**
 * In-memory sliding-window rate limiter to protect free-tier API quotas.
 */
export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly maxRequests: number = 30,
    private readonly windowMs: number = 60_000,
  ) {}

  check(key: string, now: number = Date.now()): {
    allowed: boolean;
    remaining: number;
    retryAfterSeconds: number;
  } {
    const cutoff = now - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= this.maxRequests) {
      const oldest = recent[0] ?? now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + this.windowMs - now) / 1000),
      );
      this.hits.set(key, recent);
      return { allowed: false, remaining: 0, retryAfterSeconds };
    }
    recent.push(now);
    this.hits.set(key, recent);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - recent.length),
      retryAfterSeconds: 0,
    };
  }
}

/**
 * Validates GitHub `owner/repo` identifier strictly to block SSRF or path traversal.
 */
export function parseSafeGitHubRepo(input: string): {
  owner: string;
  repo: string;
} | null {
  const cleaned = input
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');

  const parts = cleaned.split('/');
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  const safeSeg = /^[A-Za-z0-9_.-]{1,100}$/;
  if (!safeSeg.test(owner) || !safeSeg.test(repo)) return null;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    return null;
  }
  return { owner, repo };
}
