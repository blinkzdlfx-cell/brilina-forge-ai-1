/**
 * ============================================================================
 * Brilina Forge AI — Server-Side AES-256-GCM BYOK Key Vault
 * ============================================================================
 * Encrypts user-supplied AI provider API keys before persisting them in
 * Supabase `provider_configs.encrypted_api_key`.
 *
 * Security guarantees:
 * - Never returns decrypted keys to browser API responses.
 * - Requires `ENCRYPTION_KEY` in production/runtime secrets (no weak hardcoded
 *   fallback secret when encrypting/decrypting stored keys).
 * - Uses unique 12-byte random IV per encryption and GCM 16-byte auth tag.
 */
import crypto from 'crypto';

const CIPHER_ALGO = 'aes-256-gcm';
const KEY_VERSION_PREFIX = 'v1';

export function deriveEncryptionKey(secret: string): Buffer {
  const trimmed = secret.trim();
  if (trimmed.length < 16) {
    throw new Error(
      'ENCRYPTION_KEY must be at least 16 characters (recommend 32+ random bytes).',
    );
  }
  return crypto.createHash('sha256').update(trimmed, 'utf8').digest();
}

export function isEncryptionConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.ENCRYPTION_KEY?.trim() || '';
  return raw.length >= 16;
}

export function encryptApiKey(
  plaintext: string,
  secret: string | undefined = process.env.ENCRYPTION_KEY,
): string {
  const cleanText = plaintext.trim();
  if (!cleanText) {
    throw new Error('API key value cannot be empty.');
  }
  if (!secret || !secret.trim()) {
    throw new Error(
      'Server ENCRYPTION_KEY is not configured. Add ENCRYPTION_KEY to server secrets before storing BYOK keys.',
    );
  }
  const key = deriveEncryptionKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(CIPHER_ALGO, key, iv);
  const encrypted = Buffer.concat([
    cipher.update(cleanText, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    KEY_VERSION_PREFIX,
    iv.toString('base64url'),
    tag.toString('base64url'),
    encrypted.toString('base64url'),
  ].join(':');
}

export function decryptApiKey(
  ciphertext: string,
  secret: string | undefined = process.env.ENCRYPTION_KEY,
): string {
  if (!secret || !secret.trim()) {
    throw new Error(
      'Server ENCRYPTION_KEY is not configured. Cannot decrypt stored provider key.',
    );
  }
  const parts = ciphertext.split(':');
  if (parts.length !== 4 || parts[0] !== KEY_VERSION_PREFIX) {
    throw new Error('Invalid encrypted API key envelope.');
  }
  const [, ivB64, tagB64, dataB64] = parts;
  const key = deriveEncryptionKey(secret);
  const iv = Buffer.from(ivB64, 'base64url');
  const tag = Buffer.from(tagB64, 'base64url');
  const encrypted = Buffer.from(dataB64, 'base64url');

  const decipher = crypto.createDecipheriv(CIPHER_ALGO, key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([
    decipher.update(encrypted),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function maskApiKeyHint(apiKey: string): string {
  const clean = apiKey.trim();
  if (clean.length <= 8) {
    return '••••';
  }
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}
