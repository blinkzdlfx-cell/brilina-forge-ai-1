import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  KeyRound,
  Loader2,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  deleteByokProviderKey,
  fetchProviderSummaries,
  saveByokProviderKey,
  verifyProviderKeyRequest,
} from '../lib/gemini';
import type { AIProviderId, ProviderConfigSummary } from '../lib/types';
import { cn } from '../lib/utils';
import { Button } from './ui/button';

interface ProviderSettingsSectionProps {
  authToken: string | null;
  encryptionConfigured?: boolean;
  onProvidersChanged?: () => void;
}

const PROVIDER_CARDS: Array<{
  id: AIProviderId;
  title: string;
  subtitle: string;
  placeholder: string;
  needsAccountId?: boolean;
  envHint: string;
}> = [
  {
    id: 'gemini',
    title: 'Google Gemini',
    subtitle: 'Gemini 4 Hydrogen, 3.1 Flash Lite, Search Grounding & Embeddings',
    placeholder: 'AIza...',
    envHint: 'GEMINI_API_KEY',
  },
  {
    id: 'groq',
    title: 'Groq LPU',
    subtitle: 'Ultra-fast Llama 3.3 70B, DeepSeek R1 Distill, Qwen QwQ',
    placeholder: 'gsk_...',
    envHint: 'GROQ_API_KEY',
  },
  {
    id: 'cloudflare',
    title: 'Cloudflare Workers AI',
    subtitle: 'Edge Llama 3.3 FP8 & Qwen 2.5 Coder (10k Neurons/day free)',
    placeholder: 'Cloudflare API Token',
    needsAccountId: true,
    envHint: 'CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN',
  },
  {
    id: 'huggingface',
    title: 'Hugging Face (Optional)',
    subtitle: 'Optional serverless open-weights router via hf_... token',
    placeholder: 'hf_...',
    envHint: 'HF_TOKEN',
  },
];

export function ProviderSettingsSection({
  authToken,
  encryptionConfigured = false,
  onProvidersChanged,
}: ProviderSettingsSectionProps) {
  const [summaries, setSummaries] = useState<ProviderConfigSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [draftKeys, setDraftKeys] = useState<Record<string, string>>({});
  const [draftAccountIds, setDraftAccountIds] = useState<Record<string, string>>({});
  const [busyProvider, setBusyProvider] = useState<string | null>(null);
  const [messages, setMessages] = useState<
    Record<string, { ok: boolean; text: string }>
  >({});

  const loadSummaries = async () => {
    setLoading(true);
    try {
      const res = await fetchProviderSummaries(authToken);
      setSummaries(res.providers);
      const nextAcc: Record<string, string> = {};
      for (const p of res.providers) {
        if (p.accountId) nextAcc[p.provider] = p.accountId;
      }
      setDraftAccountIds((prev) => ({ ...nextAcc, ...prev }));
    } catch {
      // Keep empty list cleanly
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadSummaries();
  }, [authToken]);

  const handleSaveByok = async (provider: AIProviderId) => {
    if (!authToken) return;
    const rawKey = (draftKeys[provider] || '').trim();
    if (!rawKey) return;

    setBusyProvider(`save:${provider}`);
    try {
      await saveByokProviderKey(authToken, {
        provider,
        apiKey: rawKey,
        accountId: draftAccountIds[provider]?.trim() || undefined,
      });
      setDraftKeys((prev) => ({ ...prev, [provider]: '' }));
      setMessages((prev) => ({
        ...prev,
        [provider]: {
          ok: true,
          text: 'Encrypted with AES-256-GCM and saved to Supabase.',
        },
      }));
      await loadSummaries();
      onProvidersChanged?.();
    } catch (err) {
      setMessages((prev) => ({
        ...prev,
        [provider]: {
          ok: false,
          text: err instanceof Error ? err.message : 'Failed to save key.',
        },
      }));
    } finally {
      setBusyProvider(null);
    }
  };

  const handleVerify = async (provider: AIProviderId) => {
    setBusyProvider(`verify:${provider}`);
    try {
      const result = await verifyProviderKeyRequest(
        {
          provider,
          apiKey: draftKeys[provider]?.trim() || undefined,
          accountId: draftAccountIds[provider]?.trim() || undefined,
        },
        authToken,
      );
      setMessages((prev) => ({
        ...prev,
        [provider]: { ok: result.valid, text: result.message },
      }));
    } catch (err) {
      setMessages((prev) => ({
        ...prev,
        [provider]: {
          ok: false,
          text: err instanceof Error ? err.message : 'Verification error.',
        },
      }));
    } finally {
      setBusyProvider(null);
    }
  };

  const handleDelete = async (provider: AIProviderId) => {
    if (!authToken) return;
    setBusyProvider(`delete:${provider}`);
    try {
      await deleteByokProviderKey(authToken, provider);
      setMessages((prev) => ({
        ...prev,
        [provider]: { ok: true, text: 'Personal BYOK key removed.' },
      }));
      await loadSummaries();
      onProvidersChanged?.();
    } catch (err) {
      setMessages((prev) => ({
        ...prev,
        [provider]: {
          ok: false,
          text: err instanceof Error ? err.message : 'Failed to delete key.',
        },
      }));
    } finally {
      setBusyProvider(null);
    }
  };

  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-3.5 text-xs text-zinc-400 space-y-1">
        <p className="font-medium text-zinc-200 flex items-center gap-1.5">
          <ShieldCheck className="h-4 w-4 text-emerald-400" />
          <span>Encrypted BYOK Provider Vault (Zero Silent Fallbacks)</span>
        </p>
        <p>
          Save your own API keys (encrypted server-side via AES-256-GCM before
          storage in Supabase <code className="font-mono">provider_configs</code>).
          Selected models never silently fall back across providers if a key is
          missing.
        </p>
        {!authToken && (
          <p className="text-amber-300">
            Sign in with Supabase Auth to persist encrypted BYOK keys per
            account. Server environment secrets apply when signed out.
          </p>
        )}
        {authToken && !encryptionConfigured && (
          <p className="text-amber-300">
            Server <code className="font-mono">ENCRYPTION_KEY</code> (min 16
            chars) must be set before storing BYOK keys.
          </p>
        )}
      </div>

      {loading && summaries.length === 0 ? (
        <div className="flex items-center justify-center py-6 text-xs text-zinc-400 gap-2">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>Checking provider readiness...</span>
        </div>
      ) : (
        <div className="space-y-3">
          {PROVIDER_CARDS.map((card) => {
            const info = summaries.find((s) => s.provider === card.id);
            const status = info?.status ?? 'not_configured';
            const feedback = messages[card.id];

            return (
              <div
                key={card.id}
                className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-3.5 space-y-2.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <p className="text-sm font-medium text-white">
                      {card.title}
                    </p>
                    <p className="text-xs text-zinc-400">{card.subtitle}</p>
                  </div>
                  <div className="flex items-center gap-2 text-xs">
                    {status === 'connected' ? (
                      <span className="inline-flex items-center gap-1 font-medium text-emerald-400">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        <span>
                          {info?.hasByokKey ? 'BYOK Connected' : 'System Ready'}
                        </span>
                      </span>
                    ) : status === 'invalid' ? (
                      <span className="inline-flex items-center gap-1 font-medium text-red-400">
                        <XCircle className="h-3.5 w-3.5" />
                        <span>Invalid</span>
                      </span>
                    ) : (
                      <span className="text-zinc-500">Not configured</span>
                    )}
                  </div>
                </div>

                {info?.keyHint && (
                  <p className="text-xs font-mono text-zinc-400">
                    Saved BYOK hint: {info.keyHint}
                  </p>
                )}

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                  {card.needsAccountId && (
                    <input
                      type="text"
                      value={draftAccountIds[card.id] || ''}
                      onChange={(e) =>
                        setDraftAccountIds((prev) => ({
                          ...prev,
                          [card.id]: e.target.value,
                        }))
                      }
                      placeholder="Cloudflare Account ID"
                      aria-label="Cloudflare Account ID"
                      className="h-9 rounded-lg border border-zinc-800 bg-black px-3 text-xs text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none sm:col-span-5"
                    />
                  )}
                  <input
                    type="password"
                    value={draftKeys[card.id] || ''}
                    onChange={(e) =>
                      setDraftKeys((prev) => ({
                        ...prev,
                        [card.id]: e.target.value,
                      }))
                    }
                    placeholder={
                      info?.hasByokKey
                        ? `Replace saved key (${card.placeholder})`
                        : card.placeholder
                    }
                    aria-label={`${card.title} API key`}
                    className={cn(
                      'h-9 rounded-lg border border-zinc-800 bg-black px-3 text-xs text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none',
                      card.needsAccountId ? 'sm:col-span-7' : 'sm:col-span-12',
                    )}
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <span className="font-mono text-[11px] text-zinc-500">
                    Server fallback: {card.envHint}
                  </span>
                  <div className="flex items-center gap-1.5">
                    {info?.hasByokKey && authToken && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={busyProvider !== null}
                        onClick={() => void handleDelete(card.id)}
                        className="h-8 gap-1 text-xs text-zinc-400 hover:text-red-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        <span>Remove</span>
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busyProvider !== null}
                      onClick={() => void handleVerify(card.id)}
                      className="h-8 text-xs"
                    >
                      {busyProvider === `verify:${card.id}` ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <span>Verify</span>
                      )}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      disabled={
                        !authToken ||
                        !(draftKeys[card.id] || '').trim() ||
                        busyProvider !== null
                      }
                      onClick={() => void handleSaveByok(card.id)}
                      className="h-8 gap-1 text-xs"
                    >
                      {busyProvider === `save:${card.id}` ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <KeyRound className="h-3.5 w-3.5" />
                      )}
                      <span>Save Encrypted</span>
                    </Button>
                  </div>
                </div>

                {feedback && (
                  <p
                    className={cn(
                      'text-xs',
                      feedback.ok ? 'text-emerald-400' : 'text-red-400',
                    )}
                  >
                    {feedback.text}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
