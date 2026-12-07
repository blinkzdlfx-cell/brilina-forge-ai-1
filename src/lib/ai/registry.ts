/**
 * ============================================================================
 * Brilina Forge AI — Unified AI Provider Registry & Capability Matrix
 * ============================================================================
 * Centralizes provider selection, model metadata, free-tier vs BYOK status,
 * and strict "no silent paid fallback" routing rules.
 */
import type { AIModelId, AIProviderId, ModelOption } from '../types';

export const PROVIDER_METADATA: Record<
  AIProviderId,
  {
    id: AIProviderId;
    label: string;
    freeTierNote: string;
    requiresAccountId?: boolean;
    envVars: string[];
  }
> = {
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    freeTierNote: 'Free tier & AI Studio key supported (Gemini 4 Hydrogen / 3.1 Flash Lite)',
    envVars: ['GEMINI_API_KEY'],
  },
  groq: {
    id: 'groq',
    label: 'Groq LPU',
    freeTierNote: 'Free developer tier via api.groq.com (fast OpenAI-compatible LPU streaming)',
    envVars: ['GROQ_API_KEY'],
  },
  cloudflare: {
    id: 'cloudflare',
    label: 'Cloudflare Workers AI',
    freeTierNote: '10,000 free Neurons/day via Workers [ai] binding or Cloudflare API token',
    requiresAccountId: true,
    envVars: ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'],
  },
  huggingface: {
    id: 'huggingface',
    label: 'Hugging Face (Optional)',
    freeTierNote: 'Optional community serverless inference router via HF_TOKEN',
    envVars: ['HF_TOKEN'],
  },
};

export const MODEL_REGISTRY: ModelOption[] = [
  {
    id: 'gemini-4-hydrogen',
    provider: 'gemini',
    providerLabel: 'Google Gemini',
    label: 'gemini-4-hydrogen',
    description: 'Fast flagship model for reasoning, Agent Tools & Search grounding',
    supportsThinking: true,
    supportsGrounding: true,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
  {
    id: 'gemini-3.1-flash-lite',
    provider: 'gemini',
    providerLabel: 'Google Gemini',
    label: 'gemini-3.1-flash-lite',
    description: 'Lightweight ultra-low-latency edge responses & tool calls',
    supportsThinking: false,
    supportsGrounding: true,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
  {
    id: 'llama-3.3-70b-versatile',
    provider: 'groq',
    providerLabel: 'Groq',
    label: 'llama-3.3-70b-versatile',
    description: 'High-speed 70B inference on Groq LPU free tier',
    supportsThinking: false,
    supportsGrounding: false,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
  {
    id: 'deepseek-r1-distill-llama-70b',
    provider: 'groq',
    providerLabel: 'Groq',
    label: 'deepseek-r1-distill-llama-70b',
    description: 'Deep step-by-step reasoning distilled onto Groq LPU',
    supportsThinking: true,
    supportsGrounding: false,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
  {
    id: 'qwen-qwq-32b',
    provider: 'groq',
    providerLabel: 'Groq',
    label: 'qwen-qwq-32b',
    description: 'Compact QwQ reasoning & coding model on Groq',
    supportsThinking: true,
    supportsGrounding: false,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
  {
    id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    provider: 'cloudflare',
    providerLabel: 'Cloudflare Workers AI',
    label: 'llama-3.3-70b-fp8-fast',
    description: 'Edge-native Llama 3.3 (10,000 Neurons/day free)',
    supportsThinking: false,
    supportsGrounding: false,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
  {
    id: '@cf/qwen/qwen2.5-coder-32b-instruct',
    provider: 'cloudflare',
    providerLabel: 'Cloudflare Workers AI',
    label: 'qwen2.5-coder-32b',
    description: 'Edge code generation & PR review on Cloudflare Workers AI',
    supportsThinking: false,
    supportsGrounding: false,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
  {
    id: 'meta-llama/Llama-3.3-70B-Instruct',
    provider: 'huggingface',
    providerLabel: 'Hugging Face',
    label: 'Llama-3.3-70B-Instruct',
    description: 'Optional serverless OpenAI-compatible router on Hugging Face',
    supportsThinking: false,
    supportsGrounding: false,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
  {
    id: 'Qwen/Qwen2.5-Coder-32B-Instruct',
    provider: 'huggingface',
    providerLabel: 'Hugging Face',
    label: 'Qwen2.5-Coder-32B-Instruct',
    description: 'Optional open-weights code & TypeScript specialist via Hugging Face',
    supportsThinking: false,
    supportsGrounding: false,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
];

export const MODEL_PROVIDER_MAP: Record<AIModelId, AIProviderId> =
  MODEL_REGISTRY.reduce(
    (acc, item) => {
      acc[item.id] = item.provider;
      return acc;
    },
    {} as Record<AIModelId, AIProviderId>,
  );

export function resolveModelAndProvider(requestedModel?: string): {
  model: AIModelId;
  provider: AIProviderId;
} {
  if (requestedModel && requestedModel in MODEL_PROVIDER_MAP) {
    const model = requestedModel as AIModelId;
    return { model, provider: MODEL_PROVIDER_MAP[model] };
  }
  return { model: 'gemini-4-hydrogen', provider: 'gemini' };
}

export function getSystemProviderReadiness(
  env: Record<string, string | undefined> = process.env,
): Record<AIProviderId, boolean> {
  const geminiKey = env.GEMINI_API_KEY?.trim() || '';
  return {
    gemini: Boolean(
      geminiKey &&
        geminiKey !== 'MY_GEMINI_API_KEY' &&
        geminiKey !== 'YOUR_GEMINI_API_KEY',
    ),
    groq: Boolean(env.GROQ_API_KEY?.trim()),
    cloudflare: Boolean(
      env.CLOUDFLARE_ACCOUNT_ID?.trim() && env.CLOUDFLARE_API_TOKEN?.trim(),
    ),
    huggingface: Boolean(env.HF_TOKEN?.trim()),
  };
}

export interface ResolvedProviderCredentials {
  provider: AIProviderId;
  apiKey: string;
  accountId?: string;
  source: 'byok' | 'system';
}

/**
 * Strictly resolves provider credentials with NO silent fallback to another
 * provider or paid tier. If neither user BYOK nor system secret exists for the
 * chosen provider, throws an explicit configuration error.
 */
export function resolveProviderCredentials(params: {
  provider: AIProviderId;
  byok?: { apiKey: string; accountId?: string } | null;
  env?: Record<string, string | undefined>;
}): ResolvedProviderCredentials {
  const env = params.env ?? process.env;

  if (params.byok?.apiKey?.trim()) {
    if (
      params.provider === 'cloudflare' &&
      !params.byok.accountId?.trim() &&
      !env.CLOUDFLARE_ACCOUNT_ID?.trim()
    ) {
      throw new ProviderConfigurationError(
        'cloudflare',
        'Cloudflare Workers AI requires both Account ID and API Token.',
      );
    }
    return {
      provider: params.provider,
      apiKey: params.byok.apiKey.trim(),
      accountId:
        params.byok.accountId?.trim() || env.CLOUDFLARE_ACCOUNT_ID?.trim(),
      source: 'byok',
    };
  }

  if (params.provider === 'gemini') {
    const k = env.GEMINI_API_KEY?.trim() || '';
    if (!k || k === 'MY_GEMINI_API_KEY' || k === 'YOUR_GEMINI_API_KEY') {
      throw new ProviderConfigurationError(
        'gemini',
        'GEMINI_API_KEY is not configured. Add it in server secrets or configure a Gemini BYOK key in Settings > AI Providers.',
      );
    }
    return { provider: 'gemini', apiKey: k, source: 'system' };
  }

  if (params.provider === 'groq') {
    const k = env.GROQ_API_KEY?.trim() || '';
    if (!k) {
      throw new ProviderConfigurationError(
        'groq',
        'GROQ_API_KEY is not configured. Add it in server secrets or save a Groq BYOK key in Settings > AI Providers.',
      );
    }
    return { provider: 'groq', apiKey: k, source: 'system' };
  }

  if (params.provider === 'cloudflare') {
    const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim() || '';
    const token = env.CLOUDFLARE_API_TOKEN?.trim() || '';
    if (!accountId || !token) {
      throw new ProviderConfigurationError(
        'cloudflare',
        'CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are not configured. Configure them in server secrets or Settings > AI Providers.',
      );
    }
    return {
      provider: 'cloudflare',
      apiKey: token,
      accountId,
      source: 'system',
    };
  }

  const hf = env.HF_TOKEN?.trim() || '';
  if (!hf) {
    throw new ProviderConfigurationError(
      'huggingface',
      'HF_TOKEN is not configured. Hugging Face is optional—add HF_TOKEN in Settings > AI Providers or select another provider.',
    );
  }
  return { provider: 'huggingface', apiKey: hf, source: 'system' };
}

export class ProviderConfigurationError extends Error {
  constructor(
    public readonly provider: AIProviderId,
    message: string,
  ) {
    super(message);
    this.name = 'ProviderConfigurationError';
  }
}
