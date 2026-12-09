/**
 * ============================================================================
 * Brilina Forge AI — Central Secret Redaction & Exposure Detection
 * ============================================================================
 * Ensures provider API keys, installation tokens, PEM private keys, Bearer
 * tokens, and database credentials never enter graph state, checkpoints, logs,
 * Inngest step results, Supabase task events, or browser error payloads.
 */

const SECRET_PATTERNS: Array<{ kind: string; regex: RegExp; replacement: string }> = [
  {
    kind: 'private_key',
    regex:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    kind: 'gemini_api_key',
    regex: /\bAIza[0-9A-Za-z\-_]{16,}\b/g,
    replacement: '[REDACTED_GEMINI_KEY]',
  },
  {
    kind: 'groq_api_key',
    regex: /\bgsk_[0-9A-Za-z_\-]{12,}\b/g,
    replacement: '[REDACTED_GROQ_KEY]',
  },
  {
    kind: 'hf_token',
    regex: /\bhf_[0-9A-Za-z]{12,}\b/g,
    replacement: '[REDACTED_HF_TOKEN]',
  },
  {
    kind: 'github_token',
    regex: /\b(?:gh[pousr]_[0-9A-Za-z_]{12,}|github_pat_[0-9A-Za-z_]{16,})\b/g,
    replacement: '[REDACTED_GITHUB_TOKEN]',
  },
  {
    kind: 'postgres_url_credentials',
    regex: /postgres(?:ql)?:\/\/[^:\s"']+:[^@\s"']+@/gi,
    replacement: 'postgresql://[REDACTED]@',
  },
  {
    kind: 'bearer_token',
    regex: /\b(Bearer\s+)[A-Za-z0-9._\-+/=]{12,}\b/gi,
    replacement: '$1[REDACTED]',
  },
  {
    kind: 'query_api_key',
    regex: /([?&](?:key|api_key|token|access_token)=)[^&\s"']+/gi,
    replacement: '$1[REDACTED]',
  },
  {
    kind: 'json_secret_field',
    regex:
      /("?(?:apiKey|api_key|encryptedApiKey|encrypted_api_key|serviceRoleKey|service_role_key|clientSecret|client_secret|privateKey|private_key|accessToken|access_token)"?\s*:\s*")[^"]{6,}(")/gi,
    replacement: '$1[REDACTED]$2',
  },
];

const SENSITIVE_OBJECT_KEY_RE =
  /^(?:byok|apiKey|api_key|encryptedApiKey|encrypted_api_key|serviceRoleKey|service_role_key|privateKey|private_key|accessToken|access_token|secret|password|clientSecret|client_secret)$/i;

export function maskSecretSample(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-2)}`;
}

/**
 * Redacts both known runtime secrets and standard secret patterns from text.
 */
export function redactSecrets(
  input: string,
  knownSecrets: Array<string | null | undefined> = [],
): string {
  if (!input) return input;
  let output = input;

  for (const secret of knownSecrets) {
    const trimmed = secret?.trim();
    if (!trimmed || trimmed.length < 6) continue;
    output = output.split(trimmed).join('[REDACTED_SECRET]');
  }

  for (const rule of SECRET_PATTERNS) {
    output = output.replace(rule.regex, rule.replacement);
  }

  return output;
}

/**
 * Recursively clones and redacts unknown JSON/state structures before logging
 * or projecting across persistence boundaries.
 */
export function redactUnknown<T>(
  value: T,
  knownSecrets: Array<string | null | undefined> = [],
  seen = new WeakSet<object>(),
): T {
  if (typeof value === 'string') {
    return redactSecrets(value, knownSecrets) as T;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value as object)) {
    return '[Circular]' as unknown as T;
  }
  seen.add(value as object);

  if (Array.isArray(value)) {
    return value.map((item) =>
      redactUnknown(item, knownSecrets, seen),
    ) as unknown as T;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_OBJECT_KEY_RE.test(k) && v !== null && v !== undefined) {
      out[k] = '[REDACTED]';
      continue;
    }
    out[k] = redactUnknown(v, knownSecrets, seen);
  }
  return out as T;
}

/**
 * Read-only detector used by legacy exposure audits and credential-leak tests.
 * Never returns raw matched secrets in `preview`.
 */
export function detectSecretExposures(
  text: string,
): Array<{ kind: string; preview: string }> {
  if (!text) return [];
  const hits: Array<{ kind: string; preview: string }> = [];

  for (const rule of SECRET_PATTERNS) {
    const re = new RegExp(rule.regex.source, rule.regex.flags);
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      hits.push({
        kind: rule.kind,
        preview: maskSecretSample(match[0]),
      });
      if (hits.length >= 20) return hits;
    }
  }

  return hits;
}
