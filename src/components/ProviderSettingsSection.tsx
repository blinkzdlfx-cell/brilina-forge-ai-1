import React, { useEffect, useState } from 'react';
import { CheckCircle2, KeyRound, Loader2, RefreshCw, ShieldCheck, Trash2, XCircle } from 'lucide-react';
import { Button } from './ui/button';
import {
  deleteByokProviderKey,
  fetchProviderSummaries,
  saveByokProviderKey,
  verifyProviderKeyRequest,
} from '../lib/gemini';
import type { AIProviderId, ProviderConfigSummary } from '../lib/types';

const PROVIDERS: Array<{ id: AIProviderId; name: string; description: string; needsAccountId?: boolean }> = [
  { id: 'gemini', name: 'Google Gemini', description: 'Gemini models through Google AI Studio.' },
  { id: 'groq', name: 'Groq', description: 'Fast inference using Groq-hosted models.' },
  { id: 'cloudflare', name: 'Cloudflare Workers AI', description: 'Cloudflare-hosted open models.', needsAccountId: true },
  { id: 'huggingface', name: 'Hugging Face', description: 'Optional community-hosted inference models.' },
];

type Verification = { valid: boolean; message: string };

export function ProviderSettingsSection({ authToken }: { authToken: string | null }) {
  const [providers, setProviders] = useState<ProviderConfigSummary[]>([]);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [accountIds, setAccountIds] = useState<Record<string, string>>({});
  const [verification, setVerification] = useState<Record<string, Verification>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const refresh = async () => {
    setLoading(true);
    setError('');
    try {
      const result = await fetchProviderSummaries(authToken);
      setProviders(result.providers);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load provider status.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, [authToken]);

  const updateKey = (provider: AIProviderId, value: string) => {
    setKeys((current) => ({ ...current, [provider]: value }));
    setVerification((current) => ({ ...current, [provider]: { valid: false, message: '' } }));
    setNotice('');
  };

  const verify = async (provider: AIProviderId) => {
    const apiKey = keys[provider]?.trim() || '';
    const accountId = accountIds[provider]?.trim() || providers.find((entry) => entry.provider === provider)?.accountId || '';
    if (!apiKey) {
      setError('Enter your API key before verifying it.');
      return;
    }
    setBusy(provider);
    setError('');
    setNotice('');
    try {
      const result = await verifyProviderKeyRequest({ provider, apiKey, accountId: accountId || undefined }, authToken);
      setVerification((current) => ({
        ...current,
        [provider]: { valid: result.valid, message: result.message },
      }));
      if (!result.valid) setError(result.message);
    } catch (err) {
      setVerification((current) => ({
        ...current,
        [provider]: { valid: false, message: err instanceof Error ? err.message : 'Verification failed.' },
      }));
      setError(err instanceof Error ? err.message : 'Verification failed.');
    } finally {
      setBusy(null);
    }
  };

  const save = async (provider: AIProviderId) => {
    if (!authToken) {
      setError('Sign in to save a personal provider key.');
      return;
    }
    if (!verification[provider]?.valid) {
      setError('Verify this API key successfully before saving it.');
      return;
    }
    setBusy(provider);
    setError('');
    setNotice('');
    try {
      await saveByokProviderKey(authToken, {
        provider,
        apiKey: keys[provider].trim(),
        accountId: accountIds[provider]?.trim() || providers.find((entry) => entry.provider === provider)?.accountId || undefined,
      });
      setKeys((current) => ({ ...current, [provider]: '' }));
      setVerification((current) => ({ ...current, [provider]: { valid: false, message: '' } }));
      await refresh();
      setNotice('Provider key encrypted and saved. The raw key is not shown again.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save provider key.');
    } finally {
      setBusy(null);
    }
  };

  const remove = async (provider: AIProviderId) => {
    if (!authToken) return;
    setBusy(provider);
    setError('');
    setNotice('');
    try {
      await deleteByokProviderKey(authToken, provider);
      await refresh();
      setNotice('Personal key removed. Brilina will use its backend provider credentials when available.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove provider key.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="space-y-4">
      <div className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-4">
        <div className="flex items-start gap-3">
          <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
          <div>
            <p className="text-sm font-medium text-white">Brilina-managed AI and optional personal keys</p>
            <p className="mt-1 text-xs leading-relaxed text-zinc-400">
              Brilina can use provider credentials configured by the platform in its backend. You can optionally add your own key for a provider; your personal key takes priority for that provider until you remove it.
            </p>
            <p className="mt-2 text-xs text-zinc-500">
              Personal keys are encrypted on the server before storage. Only a masked hint and connection status are returned to this interface.
            </p>
          </div>
        </div>
      </div>

      {!authToken && (
        <div className="rounded-xl border border-amber-900/60 bg-amber-950/20 p-3 text-xs text-amber-200">
          Sign in to add, verify, or remove personal API keys. Brilina-managed providers can still be available without BYOK.
        </div>
      )}
      {error && <p role="alert" className="rounded-lg border border-red-900/60 bg-red-950/20 p-3 text-xs text-red-300">{error}</p>}
      {notice && <p role="status" className="rounded-lg border border-emerald-900/60 bg-emerald-950/20 p-3 text-xs text-emerald-300">{notice}</p>}

      <div className="flex items-center justify-between">
        <p className="text-xs font-medium uppercase tracking-wide text-zinc-400">AI providers</p>
        <Button type="button" size="sm" variant="outline" onClick={() => void refresh()} disabled={loading || Boolean(busy)} className="gap-1.5">
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </Button>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 py-8 text-sm text-zinc-400"><Loader2 className="h-4 w-4 animate-spin" /> Loading provider status…</div>
      ) : (
        <div className="space-y-3">
          {PROVIDERS.map((item) => {
            const summary = providers.find((entry) => entry.provider === item.id);
            const hasPersonalKey = Boolean(summary?.hasByokKey);
            const busyThis = busy === item.id;
            const verified = verification[item.id]?.valid;
            return (
              <div key={item.id} className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-white">{item.name}</p>
                    <p className="mt-1 text-xs text-zinc-500">{item.description}</p>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {summary?.systemConfigured && <span className="rounded-full border border-sky-900/70 bg-sky-950/30 px-2 py-1 text-[10px] text-sky-300">Brilina backend ready</span>}
                    {hasPersonalKey && <span className="rounded-full border border-emerald-900/70 bg-emerald-950/30 px-2 py-1 text-[10px] text-emerald-300">Personal key saved</span>}
                    {!summary?.systemConfigured && !hasPersonalKey && <span className="rounded-full border border-zinc-700 px-2 py-1 text-[10px] text-zinc-400">Not configured</span>}
                  </div>
                </div>

                {hasPersonalKey && (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-black/40 px-3 py-2">
                    <div className="flex items-center gap-2 text-xs text-zinc-300">
                      <KeyRound className="h-3.5 w-3.5 text-emerald-400" />
                      <span>Saved key: {summary?.keyHint || '••••'}</span>
                      {summary?.lastVerifiedAt && <span className="text-zinc-600">Verified previously</span>}
                    </div>
                    <Button type="button" size="sm" variant="ghost" disabled={busyThis || !authToken} onClick={() => void remove(item.id)} className="h-7 gap-1 text-xs text-red-300 hover:text-red-200">
                      {busyThis ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
                      Remove
                    </Button>
                  </div>
                )}

                <div className="mt-3 space-y-2">
                  <label className="block text-xs font-medium text-zinc-300" htmlFor={`provider-key-${item.id}`}>
                    Add or replace personal API key
                  </label>
                  <input
                    id={`provider-key-${item.id}`}
                    type="password"
                    autoComplete="new-password"
                    value={keys[item.id] || ''}
                    onChange={(event) => updateKey(item.id, event.target.value)}
                    placeholder={hasPersonalKey ? 'Enter a new key to replace the saved key' : 'Paste your provider API key'}
                    disabled={!authToken || busyThis}
                    className="h-10 w-full rounded-lg border border-zinc-800 bg-[#080808] px-3 text-sm text-white placeholder:text-zinc-600 focus:border-zinc-600 focus:outline-none disabled:opacity-50"
                  />
                  {item.needsAccountId && (
                    <input
                      type="text"
                      value={accountIds[item.id] || summary?.accountId || ''}
                      onChange={(event) => {
                        setAccountIds((current) => ({ ...current, [item.id]: event.target.value }));
                        setVerification((current) => ({ ...current, [item.id]: { valid: false, message: '' } }));
                      }}
                      placeholder="Cloudflare Account ID"
                      aria-label="Cloudflare Account ID"
                      disabled={!authToken || busyThis}
                      className="h-10 w-full rounded-lg border border-zinc-800 bg-[#080808] px-3 text-sm text-white placeholder:text-zinc-600 focus:border-zinc-600 focus:outline-none disabled:opacity-50"
                    />
                  )}
                  {verification[item.id]?.message && (
                    <p className={`flex items-center gap-1.5 text-xs ${verified ? 'text-emerald-300' : 'text-red-300'}`}>
                      {verified ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
                      {verification[item.id].message}
                    </p>
                  )}
                  <div className="flex flex-wrap justify-end gap-2">
                    <Button type="button" size="sm" variant="outline" disabled={!authToken || !keys[item.id]?.trim() || busyThis} onClick={() => void verify(item.id)}>
                      {busyThis ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="mr-1.5 h-3.5 w-3.5" />}
                      Verify key
                    </Button>
                    <Button type="button" size="sm" disabled={!authToken || !keys[item.id]?.trim() || !verified || busyThis} onClick={() => void save(item.id)}>
                      Save encrypted key
                    </Button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
