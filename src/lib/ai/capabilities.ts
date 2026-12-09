/**
 * ============================================================================
 * Brilina Forge AI — Static Provider Capability Registry & Context Guard
 * ============================================================================
 * Static versioned capability registry — NEVER runs automatic paid probes.
 * Native tool calling is enabled ONLY when `supportsNativeTools` is verified
 * (`evidenceLevel === 'tested' | 'documented'`) in this registry. All other
 * models run safely via the universal JSON action envelope.
 */
import type { AIModelId, AIProviderId } from '../types';

export const CAPABILITY_REGISTRY_VERSION = '2026.12.1';

export type CapabilityEvidenceLevel = 'documented' | 'tested' | 'unknown';

export interface ModelCapabilities {
  provider: AIProviderId;
  model: AIModelId;
  contextWindow: number;
  maxOutputTokens: number;
  supportsNativeTools: boolean;
  supportsStructuredOutput: boolean;
  supportsThinking: boolean;
  supportsThinkingTokens: boolean;
  supportsStreaming: boolean;
  supportsParallelToolCalls: boolean;
  supportsCancellation: boolean;
  evidenceLevel: CapabilityEvidenceLevel;
  limitations: string[];
  registryVersion: string;
}

const REGISTRY_ENTRIES: Record<AIModelId, ModelCapabilities> = {
  'gemini-4-hydrogen': {
    provider: 'gemini',
    model: 'gemini-4-hydrogen',
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    supportsNativeTools: true,
    supportsStructuredOutput: true,
    supportsThinking: true,
    supportsThinkingTokens: true,
    supportsStreaming: true,
    supportsParallelToolCalls: true,
    supportsCancellation: true,
    evidenceLevel: 'documented',
    limitations: ['Function calling and search grounding cannot be combined in a single turn.'],
    registryVersion: CAPABILITY_REGISTRY_VERSION,
  },
  'gemini-3.1-flash-lite': {
    provider: 'gemini',
    model: 'gemini-3.1-flash-lite',
    contextWindow: 1_000_000,
    maxOutputTokens: 8_192,
    supportsNativeTools: true,
    supportsStructuredOutput: true,
    supportsThinking: false,
    supportsThinkingTokens: false,
    supportsStreaming: true,
    supportsParallelToolCalls: true,
    supportsCancellation: true,
    evidenceLevel: 'documented',
    limitations: ['ThinkingConfig must be omitted for gemini-3.1-flash-lite.'],
    registryVersion: CAPABILITY_REGISTRY_VERSION,
  },
  'llama-3.3-70b-versatile': {
    provider: 'groq',
    model: 'llama-3.3-70b-versatile',
    contextWindow: 128_000,
    maxOutputTokens: 32_768,
    supportsNativeTools: false, // Force universal JSON action envelope until live-tested
    supportsStructuredOutput: true,
    supportsThinking: false,
    supportsThinkingTokens: false,
    supportsStreaming: true,
    supportsParallelToolCalls: false,
    supportsCancellation: true,
    evidenceLevel: 'documented',
    limitations: ['Free-tier TPM cap requires bounded prompts; uses JSON action envelope for tools.'],
    registryVersion: CAPABILITY_REGISTRY_VERSION,
  },
  'deepseek-r1-distill-llama-70b': {
    provider: 'groq',
    model: 'deepseek-r1-distill-llama-70b',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsNativeTools: false,
    supportsStructuredOutput: true,
    supportsThinking: true,
    supportsThinkingTokens: false,
    supportsStreaming: true,
    supportsParallelToolCalls: false,
    supportsCancellation: true,
    evidenceLevel: 'documented',
    limitations: ['Reasoning arrives in <think> tags; uses JSON action envelope for tools.'],
    registryVersion: CAPABILITY_REGISTRY_VERSION,
  },
  'qwen-qwq-32b': {
    provider: 'groq',
    model: 'qwen-qwq-32b',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsNativeTools: false,
    supportsStructuredOutput: true,
    supportsThinking: true,
    supportsThinkingTokens: false,
    supportsStreaming: true,
    supportsParallelToolCalls: false,
    supportsCancellation: true,
    evidenceLevel: 'documented',
    limitations: ['Uses JSON action envelope for reliable cross-provider tool actions.'],
    registryVersion: CAPABILITY_REGISTRY_VERSION,
  },
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast': {
    provider: 'cloudflare',
    model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsNativeTools: false,
    supportsStructuredOutput: false,
    supportsThinking: false,
    supportsThinkingTokens: false,
    supportsStreaming: true,
    supportsParallelToolCalls: false,
    supportsCancellation: true,
    evidenceLevel: 'documented',
    limitations: ['Workers AI REST endpoint uses plain prompt/JSON envelope rather than OpenAI tool_calls.'],
    registryVersion: CAPABILITY_REGISTRY_VERSION,
  },
  '@cf/qwen/qwen2.5-coder-32b-instruct': {
    provider: 'cloudflare',
    model: '@cf/qwen/qwen2.5-coder-32b-instruct',
    contextWindow: 32_768,
    maxOutputTokens: 8_192,
    supportsNativeTools: false,
    supportsStructuredOutput: false,
    supportsThinking: false,
    supportsThinkingTokens: false,
    supportsStreaming: true,
    supportsParallelToolCalls: false,
    supportsCancellation: true,
    evidenceLevel: 'documented',
    limitations: ['32K context ceiling; Workers AI uses JSON action envelope.'],
    registryVersion: CAPABILITY_REGISTRY_VERSION,
  },
  'meta-llama/Llama-3.3-70B-Instruct': {
    provider: 'huggingface',
    model: 'meta-llama/Llama-3.3-70B-Instruct',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsNativeTools: false,
    supportsStructuredOutput: false,
    supportsThinking: false,
    supportsThinkingTokens: false,
    supportsStreaming: true,
    supportsParallelToolCalls: false,
    supportsCancellation: true,
    evidenceLevel: 'unknown',
    limitations: ['Serverless router backend support varies by model provider; envelope-only.'],
    registryVersion: CAPABILITY_REGISTRY_VERSION,
  },
  'Qwen/Qwen2.5-Coder-32B-Instruct': {
    provider: 'huggingface',
    model: 'Qwen/Qwen2.5-Coder-32B-Instruct',
    contextWindow: 32_768,
    maxOutputTokens: 8_192,
    supportsNativeTools: false,
    supportsStructuredOutput: false,
    supportsThinking: false,
    supportsThinkingTokens: false,
    supportsStreaming: true,
    supportsParallelToolCalls: false,
    supportsCancellation: true,
    evidenceLevel: 'unknown',
    limitations: ['32K context ceiling; envelope-only.'],
    registryVersion: CAPABILITY_REGISTRY_VERSION,
  },
};

export function getModelCapabilities(model: AIModelId): ModelCapabilities {
  return (
    REGISTRY_ENTRIES[model] ?? {
      provider: 'gemini',
      model,
      contextWindow: 32_768,
      maxOutputTokens: 4_096,
      supportsNativeTools: false,
      supportsStructuredOutput: false,
      supportsThinking: false,
      supportsThinkingTokens: false,
      supportsStreaming: true,
      supportsParallelToolCalls: false,
      supportsCancellation: true,
      evidenceLevel: 'unknown',
      limitations: ['Unregistered model defaults to safe envelope-only 32K capabilities.'],
      registryVersion: CAPABILITY_REGISTRY_VERSION,
    }
  );
}

export function estimateTokenCount(text: string): number {
  if (!text) return 0;
  // Conservative ~3.6 chars/token estimate for mixed prose & TypeScript code
  return Math.ceil(text.length / 3.6);
}

export function checkContextWindowFit(params: {
  model: AIModelId;
  systemInstruction: string;
  prompt: string;
  reservedOutputTokens?: number;
}): {
  fits: boolean;
  estimatedInputTokens: number;
  maxAllowedInputTokens: number;
  contextWindow: number;
} {
  const caps = getModelCapabilities(params.model);
  const reserveOut = params.reservedOutputTokens ?? Math.min(4_096, caps.maxOutputTokens);
  const estimatedInputTokens =
    estimateTokenCount(params.systemInstruction) + estimateTokenCount(params.prompt);
  const maxAllowedInputTokens = Math.max(1_024, caps.contextWindow - reserveOut);
  return {
    fits: estimatedInputTokens <= maxAllowedInputTokens,
    estimatedInputTokens,
    maxAllowedInputTokens,
    contextWindow: caps.contextWindow,
  };
}
