import React from 'react';
import { CheckCircle2, CircleAlert, Server } from 'lucide-react';
import type { AIProviderId } from '../lib/types';

interface ProviderSettingsSectionProps {
  providers: Record<AIProviderId, boolean>;
}

const PROVIDERS: Array<{id: AIProviderId; name: string; description: string; secretNames: string; optional?: boolean}> = [
  {id:'gemini',name:'Google Gemini',description:'Chat, grounding and embeddings',secretNames:'GEMINI_API_KEY'},
  {id:'groq',name:'Groq',description:'Fast OpenAI-compatible inference',secretNames:'GROQ_API_KEY'},
  {id:'cloudflare',name:'Cloudflare Workers AI',description:'Cloudflare-hosted open models',secretNames:'CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN'},
  {id:'huggingface',name:'Hugging Face',description:'Optional hosted open-model inference',secretNames:'HF_TOKEN',optional:true},
];

export function ProviderSettingsSection({providers}: ProviderSettingsSectionProps) {
  return (
    <section className="space-y-4">
      <div className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-4">
        <div className="flex items-center gap-2 text-sm font-medium text-zinc-100"><Server className="h-4 w-4 text-zinc-400" />Server-managed AI providers</div>
        <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">Provider credentials are configured by the application operator in the server runtime. They are never stored in browser settings or exposed to the client. This page only reports whether each provider is configured.</p>
      </div>
      <div className="space-y-2">
        {PROVIDERS.map(provider => {
          const ready=Boolean(providers[provider.id]);
          return (
            <div key={provider.id} className="flex flex-col gap-2 rounded-xl border border-zinc-800 bg-[#0b0b0b] p-3.5 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <div className="flex items-center gap-2"><p className="text-sm font-medium text-zinc-100">{provider.name}</p>{provider.optional && <span className="rounded-md border border-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-500">Optional</span>}</div>
                <p className="mt-0.5 text-xs text-zinc-400">{provider.description}</p>
                <p className="mt-1 font-mono text-[11px] text-zinc-500">{provider.secretNames}</p>
              </div>
              <span className={ready ? "inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-emerald-400" : "inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-amber-400"}>{ready ? <CheckCircle2 className="h-4 w-4" /> : <CircleAlert className="h-4 w-4" />}{ready ? 'Configured' : 'Not configured'}</span>
            </div>
          );
        })}
      </div>
      <p className="text-xs leading-relaxed text-zinc-500">Set these values as encrypted environment secrets for the Neon Functions runtime that handles provider requests. Do not add provider API keys to VITE_ variables or commit them to GitHub. The Cloudflare Worker separately needs its NEON_FUNCTIONS_URL binding to reach that runtime.</p>
    </section>
  );
}
