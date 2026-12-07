/**
 * ============================================================================
 * Brilina Forge AI — Input Validation, Safe Math & Rate Limiting Utilities
 * ============================================================================
 * Authentication & session identity are delegated exclusively to Supabase Auth
 * (`src/lib/supabase/client.ts` + `src/lib/supabase/server.ts`).
 */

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

export function validateSafeGitHubFilePath(filePath: string): string | null {
  const trimmed = filePath.trim().replace(/^\/+/, '');
  if (!trimmed || trimmed.length > 300) return null;
  if (
    trimmed.includes('..') ||
    trimmed.includes('\0') ||
    trimmed.includes('\\')
  ) {
    return null;
  }
  if (!/^[A-Za-z0-9_.\-/+@]+$/.test(trimmed)) return null;
  return trimmed;
}

export function validateSafeBranch(branch?: string): string {
  const b = (branch || 'main').trim();
  if (
    !b ||
    b.length > 100 ||
    !/^[A-Za-z0-9_.\-/]+$/.test(b) ||
    b.includes('..')
  ) {
    return 'main';
  }
  return b;
}
