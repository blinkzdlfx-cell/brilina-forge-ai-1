/**
 * ============================================================================
 * Brilina Forge AI — Structured Provider Error Classification & Usage Types
 * ============================================================================
 * Distinguishes quota exhaustion cleanly from auth, invalid_model,
 * capability_mismatch, transient, timeout_or_cancelled, malformed_request, and
 * unknown errors. Never infers quota exhaustion from arbitrary 400s.
 */
import { redactSecrets } from '../redaction';
import type { AIProviderId, TokenUsage } from '../types';

export type ProviderErrorCode =
  | 'quota'
  | 'auth'
  | 'invalid_model'
  | 'capability_mismatch'
  | 'transient'
  | 'timeout_or_cancelled'
  | 'malformed_request'
  | 'unknown';

export type UsageSource = 'reported' | 'estimated' | 'unknown';

export interface DetailedTokenUsage extends TokenUsage {
  thinkingTokens?: number;
  source: UsageSource;
}

export class StructuredProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly provider: AIProviderId;
  readonly httpStatus?: number;
  readonly retryAfterSeconds?: number;
  readonly retryable: boolean;

  constructor(params: {
    code: ProviderErrorCode;
    provider: AIProviderId;
    message: string;
    httpStatus?: number;
    retryAfterSeconds?: number;
    secretsToRedact?: string[];
  }) {
    const cleanMsg = redactSecrets(params.message, params.secretsToRedact ?? []);
    super(cleanMsg);
    this.name = 'StructuredProviderError';
    this.code = params.code;
    this.provider = params.provider;
    this.httpStatus = params.httpStatus;
    this.retryAfterSeconds = params.retryAfterSeconds;
    this.retryable =
      params.code === 'quota' ||
      params.code === 'transient' ||
      params.code === 'timeout_or_cancelled';
  }
}

export function parseRetryAfterHeader(
  retryAfterHeader?: string | null,
  nowMs: number = Date.now(),
): number | undefined {
  if (!retryAfterHeader) return undefined;
  const trimmed = retryAfterHeader.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diffSec = Math.ceil((dateMs - nowMs) / 1000);
    return diffSec > 0 ? diffSec : 0;
  }
  return undefined;
}

function extractHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const obj = err as Record<string, unknown>;
  if (typeof obj.status === 'number') return obj.status;
  if (typeof obj.httpStatus === 'number') return obj.httpStatus;
  if (typeof obj.code === 'number') return obj.code;
  const nested = obj.error as Record<string, unknown> | undefined;
  if (nested && typeof nested.code === 'number') return nested.code;
  return undefined;
}

function extractRawMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

export function classifyProviderError(params: {
  provider: AIProviderId;
  err: unknown;
  httpStatus?: number;
  retryAfterHeader?: string | null;
  secretsToRedact?: string[];
}): StructuredProviderError {
  if (params.err instanceof StructuredProviderError) {
    return params.err;
  }

  const status = params.httpStatus ?? extractHttpStatus(params.err);
  const raw = redactSecrets(
    extractRawMessage(params.err),
    params.secretsToRedact ?? [],
  );
  const lower = raw.toLowerCase();
  const retryAfterSeconds = parseRetryAfterHeader(params.retryAfterHeader);

  // Timeout or explicit cancellation
  if (
    (params.err instanceof Error &&
      (params.err.name === 'AbortError' || params.err.name === 'TimeoutError')) ||
    /\b(aborted|timeout|timed out|deadline_exceeded|etimedout|cancel(?:led|ed))\b/i.test(
      raw,
    )
  ) {
    return new StructuredProviderError({
      code: 'timeout_or_cancelled',
      provider: params.provider,
      httpStatus: status ?? 408,
      message: `${params.provider} request timed out or was cancelled: ${raw}`,
      secretsToRedact: params.secretsToRedact,
    });
  }

  // Auth / credential errors (strictly separated from malformed 400 and quota 429)
  if (
    status === 401 ||
    status === 403 ||
    /\b(api_key_invalid|invalid api key|unauthorized|unauthenticated|permission_denied|invalid_api_key|incorrect api key|authentication failed|forbidden)\b/i.test(
      lower,
    )
  ) {
    return new StructuredProviderError({
      code: 'auth',
      provider: params.provider,
      httpStatus: status ?? 401,
      message: `${params.provider} authentication failed. Check the configured API key or Account ID.`,
      secretsToRedact: params.secretsToRedact,
    });
  }

  // Quota / rate-limit errors (429 / RESOURCE_EXHAUSTED / explicit rate/quota messages)
  if (
    status === 429 ||
    /\b(resource_exhausted|rate_limit|rate limit|too many requests|quota exceeded|insufficient_quota|tokens per minute|requests per minute)\b/i.test(
      lower,
    )
  ) {
    return new StructuredProviderError({
      code: 'quota',
      provider: params.provider,
      httpStatus: status ?? 429,
      retryAfterSeconds,
      message: retryAfterSeconds
        ? `${params.provider} quota or rate limit reached. Retry after ${retryAfterSeconds}s.`
        : `${params.provider} quota or rate limit reached.`,
      secretsToRedact: params.secretsToRedact,
    });
  }

  // Capability mismatch (unsupported tool calls / thinking / json mode / context limit)
  if (
    /\b(does not support|not supported|unsupported|tool_use_failed|function calling is not supported|response_format|thinkingconfig|context_length_exceeded|context length|maximum context)\b/i.test(
      lower,
    )
  ) {
    return new StructuredProviderError({
      code: 'capability_mismatch',
      provider: params.provider,
      httpStatus: status ?? 400,
      message: `${params.provider} capability or context mismatch: ${raw}`,
      secretsToRedact: params.secretsToRedact,
    });
  }

  // Invalid / retired / unknown model (404 or explicit model not found)
  if (
    status === 404 ||
    /\b(model_not_found|model not found|is not found for api version|no longer available to new users|unknown model|not_found)\b/i.test(
      lower,
    )
  ) {
    return new StructuredProviderError({
      code: 'invalid_model',
      provider: params.provider,
      httpStatus: status ?? 404,
      message: `${params.provider} model not found or unavailable: ${raw}`,
      secretsToRedact: params.secretsToRedact,
    });
  }

  // Malformed 400 request (NOT misclassified as auth or quota!)
  if (status === 400 || status === 422 || /\b(invalid_argument|bad request|malformed)\b/i.test(lower)) {
    return new StructuredProviderError({
      code: 'malformed_request',
      provider: params.provider,
      httpStatus: status ?? 400,
      message: `${params.provider} rejected malformed request: ${raw}`,
      secretsToRedact: params.secretsToRedact,
    });
  }

  // Transient upstream server or network errors
  if (
    (status !== undefined && status >= 500 && status < 600) ||
    /\b(econnreset|econnrefused|enotfound|fetch failed|network error|bad gateway|service unavailable|internal server error|overloaded|502|503|504)\b/i.test(
      lower,
    )
  ) {
    return new StructuredProviderError({
      code: 'transient',
      provider: params.provider,
      httpStatus: status ?? 503,
      retryAfterSeconds,
      message: `${params.provider} transient upstream error: ${raw}`,
      secretsToRedact: params.secretsToRedact,
    });
  }

  return new StructuredProviderError({
    code: 'unknown',
    provider: params.provider,
    httpStatus: status,
    message: raw || `${params.provider} encountered an unknown error.`,
    secretsToRedact: params.secretsToRedact,
  });
}
