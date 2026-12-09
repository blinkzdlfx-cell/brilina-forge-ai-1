/**
 * ============================================================================
 * Brilina Forge AI — Unified Server-Side AI Provider Adapters
 * ============================================================================
 * Shared by both:
 *   1. Direct SSE Chat Streaming (`/api/chat/stream`)
 *   2. LangGraph.js Agent Nodes (`src/agent/nodes/*`)
 *
 * Uses official `@google/genai` SDK for Gemini (with `User-Agent: aistudio-build`)
 * and Web `fetch()` for Groq, Cloudflare Workers AI, and Hugging Face.
 */
import {
  GoogleGenAI,
  ThinkingLevel,
  type Content,
  type Part,
} from '@google/genai';
import type { AIModelId, AIProviderId, TokenUsage } from '../types';
import { redactSecrets } from '../redaction';
import {
  classifyProviderError,
  StructuredProviderError,
  type DetailedTokenUsage,
} from './errors';
import {
  resolveProviderCredentials,
  type ResolvedProviderCredentials,
} from './registry';

export interface UnifiedChatAttachment {
  name: string;
  mimeType: string;
  kind: 'file' | 'image' | 'drive' | 'github';
  dataUrl?: string;
  textContent?: string;
}

export interface UnifiedChatMessage {
  role: 'user' | 'assistant';
  content: string;
  attachments?: UnifiedChatAttachment[];
}

export interface ProviderGenerationRequest {
  model: AIModelId;
  provider: AIProviderId;
  credentials: ResolvedProviderCredentials;
  systemInstruction: string;
  messages: UnifiedChatMessage[];
  thinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH';
  jsonMode?: boolean;
  ragContextBlock?: string;
  githubSummaryBlock?: string;
}

export function createServerGeminiClient(
  apiKey: string,
  apiVersion?: 'v1beta',
): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export async function generateGeminiEmbeddings(
  ai: GoogleGenAI,
  texts: string[],
  model: string = 'gemini-embedding-2',
  dimensions: number = 768,
): Promise<number[][]> {
  const vectors: number[][] = [];
  for (const text of texts) {
    const result = await ai.models.embedContent({
      model,
      contents: text,
      config: { outputDimensionality: dimensions },
    });
    vectors.push(result.embeddings?.[0]?.values ?? []);
  }
  return vectors;
}

export function mapThinkingLevel(level?: string): ThinkingLevel {
  switch (level) {
    case 'LOW':
      return ThinkingLevel.LOW;
    case 'MEDIUM':
      return ThinkingLevel.MEDIUM;
    case 'XHIGH':
      return ThinkingLevel.XHIGH;
    case 'HIGH':
    default:
      return ThinkingLevel.HIGH;
  }
}

export function formatGeminiError(err: unknown): string {
  const classified = classifyProviderError({ provider: 'gemini', err });
  return classified.message;
}

export function formatMessageWithAttachments(msg: UnifiedChatMessage): string {
  const parts: string[] = [];
  if (msg.attachments && msg.attachments.length > 0) {
    for (const att of msg.attachments) {
      if (att.textContent) {
        const label =
          att.kind === 'drive'
            ? 'Drive Document'
            : att.kind === 'github'
              ? 'GitHub File'
              : 'File';
        parts.push(
          `[Attached ${label}: ${att.name}]\n\`\`\`\n${att.textContent.slice(0, 40000)}\n\`\`\``,
        );
      } else {
        parts.push(`[Attached ${att.kind}: ${att.name} (${att.mimeType})]`);
      }
    }
  }
  if (msg.content?.trim()) {
    parts.push(msg.content);
  }
  return parts.join('\n\n');
}

export function buildGeminiContents(
  messages: UnifiedChatMessage[],
  ragContextBlock?: string,
  githubSummaryBlock?: string,
): Content[] {
  const contents: Content[] = [];

  messages.forEach((msg, idx) => {
    const parts: Part[] = [];
    const textChunks: string[] = [];
    const isLastUser =
      msg.role === 'user' && idx === messages.length - 1;

    if (isLastUser && githubSummaryBlock && githubSummaryBlock.trim()) {
      textChunks.push(githubSummaryBlock.trim());
    }
    if (isLastUser && ragContextBlock && ragContextBlock.trim()) {
      textChunks.push(ragContextBlock.trim());
    }

    if (msg.attachments && msg.attachments.length > 0) {
      for (const att of msg.attachments) {
        if (att.kind === 'image' && att.dataUrl) {
          const match = /^data:([^;]+);base64,(.+)$/.exec(att.dataUrl);
          if (match) {
            parts.push({
              inlineData: {
                mimeType: match[1] || att.mimeType || 'image/png',
                data: match[2],
              },
            });
          }
        } else if (att.textContent) {
          const label =
            att.kind === 'drive'
              ? 'Drive Document'
              : att.kind === 'github'
                ? 'GitHub File'
                : 'File';
          textChunks.push(
            `[Attached ${label}: ${att.name}]\n\`\`\`\n${att.textContent.slice(0, 40000)}\n\`\`\``,
          );
        } else if (att.dataUrl && att.mimeType === 'application/pdf') {
          const match = /^data:([^;]+);base64,(.+)$/.exec(att.dataUrl);
          if (match) {
            parts.push({
              inlineData: {
                mimeType: 'application/pdf',
                data: match[2],
              },
            });
          }
        } else {
          textChunks.push(`[Attached file: ${att.name} (${att.mimeType})]`);
        }
      }
    }

    if (msg.content && msg.content.trim()) {
      textChunks.push(msg.content);
    }

    if (textChunks.length > 0) {
      parts.push({ text: textChunks.join('\n\n') });
    }

    if (parts.length > 0) {
      contents.push({
        role: msg.role === 'assistant' ? 'model' : 'user',
        parts,
      });
    }
  });

  return contents;
}

export function buildOpenAIMessages(
  messages: UnifiedChatMessage[],
  systemInstruction: string,
  ragContextBlock?: string,
  githubSummaryBlock?: string,
): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  const out: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: systemInstruction },
  ];

  messages.forEach((msg, idx) => {
    const isLastUser = msg.role === 'user' && idx === messages.length - 1;
    const segments: string[] = [];
    if (isLastUser && githubSummaryBlock?.trim()) {
      segments.push(githubSummaryBlock.trim());
    }
    if (isLastUser && ragContextBlock?.trim()) {
      segments.push(ragContextBlock.trim());
    }
    const bodyText = formatMessageWithAttachments(msg);
    if (bodyText) segments.push(bodyText);
    if (segments.length > 0) {
      out.push({
        role: msg.role,
        content: segments.join('\n\n'),
      });
    }
  });

  return out;
}

export function buildOpenAICompatibleUpstreamRequest(
  req: ProviderGenerationRequest,
  stream: boolean,
): {
  endpoint: string;
  headers: Record<string, string>;
  payload: Record<string, unknown>;
} {
  const { provider, model, credentials } = req;
  const messages = buildOpenAIMessages(
    req.messages,
    req.systemInstruction,
    req.ragContextBlock,
    req.githubSummaryBlock,
  );

  if (provider === 'groq') {
    return {
      endpoint: 'https://api.groq.com/openai/v1/chat/completions',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${credentials.apiKey}`,
      },
      payload: {
        model,
        stream,
        ...(stream ? { stream_options: { include_usage: true } } : {}),
        ...(req.jsonMode ? { response_format: { type: 'json_object' } } : {}),
        messages,
      },
    };
  }

  if (provider === 'huggingface') {
    return {
      endpoint: 'https://router.huggingface.co/v1/chat/completions',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${credentials.apiKey}`,
      },
      payload: {
        model,
        stream,
        ...(stream ? { stream_options: { include_usage: true } } : {}),
        messages,
      },
    };
  }

  if (provider === 'cloudflare') {
    const accountId = credentials.accountId || '';
    return {
      endpoint: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${model}`,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${credentials.apiKey}`,
      },
      payload: {
        stream,
        messages,
      },
    };
  }

  throw new Error(`Unsupported OpenAI-compatible provider: ${provider}`);
}

function combineSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  return signal;
}

/**
 * Unified non-streaming text generation used by agent nodes across
 * Gemini, Groq, Cloudflare Workers AI, and Hugging Face.
 */
export async function generateUnifiedCompletion(params: {
  model: AIModelId;
  provider: AIProviderId;
  systemInstruction: string;
  prompt: string;
  credentials?: ResolvedProviderCredentials;
  byok?: { apiKey: string; accountId?: string } | null;
  jsonMode?: boolean;
  thinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH';
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{
  text: string;
  usage: DetailedTokenUsage;
  credentialSource: 'byok' | 'system';
}> {
  const credentials =
    params.credentials ??
    resolveProviderCredentials({
      provider: params.provider,
      byok: params.byok,
    });
  const timeoutMs = params.timeoutMs ?? 45_000;
  const effectiveSignal = combineSignals(timeoutMs, params.signal);

  try {
    if (params.provider === 'gemini') {
      const ai = createServerGeminiClient(credentials.apiKey);
      const response = await ai.models.generateContent({
        model: params.model,
        contents: params.prompt,
        config: {
          abortSignal: effectiveSignal,
          systemInstruction: params.systemInstruction,
          ...(params.model !== 'gemini-3.1-flash-lite'
            ? {
                thinkingConfig: {
                  thinkingLevel: mapThinkingLevel(params.thinkingLevel || 'MEDIUM'),
                },
              }
            : {}),
          ...(params.jsonMode ? { responseMimeType: 'application/json' } : {}),
        },
      });

      const usageMeta = response.usageMetadata as
        | {
            promptTokenCount?: number;
            candidatesTokenCount?: number;
            thoughtsTokenCount?: number;
            totalTokenCount?: number;
          }
        | undefined;

      const text = response.text ?? '';
      if (usageMeta) {
        const promptTokens = usageMeta.promptTokenCount ?? 0;
        const outputTokens = usageMeta.candidatesTokenCount ?? 0;
        const thinkingTokens = usageMeta.thoughtsTokenCount ?? 0;
        const totalTokens =
          usageMeta.totalTokenCount ?? promptTokens + outputTokens + thinkingTokens;
        return {
          text,
          credentialSource: credentials.source,
          usage: {
            promptTokens,
            outputTokens,
            thinkingTokens,
            totalTokens,
            source: 'reported',
          },
        };
      }

      return {
        text,
        credentialSource: credentials.source,
        usage: {
          promptTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          totalTokens: 0,
          source: 'unknown',
        },
      };
    }

    const { endpoint, headers, payload } = buildOpenAICompatibleUpstreamRequest(
      {
        model: params.model,
        provider: params.provider,
        credentials,
        systemInstruction: params.systemInstruction,
        messages: [{ role: 'user', content: params.prompt }],
        jsonMode: params.jsonMode,
      },
      false,
    );

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: effectiveSignal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw classifyProviderError({
        provider: params.provider,
        err: errText || `HTTP ${res.status}`,
        httpStatus: res.status,
        retryAfterHeader: res.headers.get('retry-after'),
        secretsToRedact: [credentials.apiKey],
      });
    }

    const data = (await res.json()) as {
      result?: { response?: string };
      response?: string;
      choices?: Array<{ message?: { content?: string } }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        completion_tokens_details?: { reasoning_tokens?: number };
      };
    };

    const text =
      data.choices?.[0]?.message?.content ??
      data.result?.response ??
      data.response ??
      '';
    const pt = data.usage?.prompt_tokens ?? 0;
    const ot = data.usage?.completion_tokens ?? 0;
    const tt = data.usage?.completion_tokens_details?.reasoning_tokens ?? 0;
    const reported = Boolean(data.usage && (pt > 0 || ot > 0 || (data.usage.total_tokens ?? 0) > 0));
    return {
      text,
      credentialSource: credentials.source,
      usage: reported
        ? {
            promptTokens: pt,
            outputTokens: ot,
            thinkingTokens: tt,
            totalTokens: data.usage?.total_tokens ?? pt + ot,
            source: 'reported',
          }
        : {
            promptTokens: 0,
            outputTokens: 0,
            thinkingTokens: 0,
            totalTokens: 0,
            source: 'unknown',
          },
    };
  } catch (err) {
    if (err instanceof StructuredProviderError) {
      throw err;
    }
    throw classifyProviderError({
      provider: params.provider,
      err,
      secretsToRedact: [credentials.apiKey],
    });
  }
}

/**
 * Verifies a provider key cleanly by issuing a minimal metadata/model check
 * (returns `{ valid, status, message }` without modifying stored state).
 */
export async function verifyProviderApiKey(params: {
  provider: AIProviderId;
  apiKey: string;
  accountId?: string;
  timeoutMs?: number;
}): Promise<{
  valid: boolean;
  status: 'connected' | 'invalid' | 'unavailable';
  message: string;
}> {
  const key = params.apiKey.trim();
  if (!key) {
    return { valid: false, status: 'invalid', message: 'API key is empty.' };
  }
  const signal = AbortSignal.timeout(params.timeoutMs ?? 12_000);

  try {
    if (params.provider === 'gemini') {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen?key=${encodeURIComponent(key)}`,
        { signal },
      );
      if (res.ok) {
        return {
          valid: true,
          status: 'connected',
          message: 'Gemini API key verified.',
        };
      }
      return {
        valid: false,
        status: res.status === 400 || res.status === 401 || res.status === 403 ? 'invalid' : 'unavailable',
        message: `Gemini check returned HTTP ${res.status}.`,
      };
    }

    if (params.provider === 'groq') {
      const res = await fetch('https://api.groq.com/openai/v1/models', {
        headers: { Authorization: `Bearer ${key}` },
        signal,
      });
      return res.ok
        ? { valid: true, status: 'connected', message: 'Groq API key verified.' }
        : {
            valid: false,
            status: res.status === 401 || res.status === 403 ? 'invalid' : 'unavailable',
            message: `Groq check returned HTTP ${res.status}.`,
          };
    }

    if (params.provider === 'cloudflare') {
      const accountId = params.accountId?.trim();
      if (!accountId) {
        return {
          valid: false,
          status: 'invalid',
          message: 'Cloudflare Account ID is required.',
        };
      }
      const res = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/models/search?per_page=1`,
        { headers: { Authorization: `Bearer ${key}` }, signal },
      );
      return res.ok
        ? {
            valid: true,
            status: 'connected',
            message: 'Cloudflare Workers AI credentials verified.',
          }
        : {
            valid: false,
            status: res.status === 401 || res.status === 403 ? 'invalid' : 'unavailable',
            message: `Cloudflare check returned HTTP ${res.status}.`,
          };
    }

    const res = await fetch('https://huggingface.co/api/whoami-v2', {
      headers: { Authorization: `Bearer ${key}` },
      signal,
    });
    return res.ok
      ? { valid: true, status: 'connected', message: 'Hugging Face token verified.' }
      : {
          valid: false,
          status: res.status === 401 || res.status === 403 ? 'invalid' : 'unavailable',
          message: `Hugging Face check returned HTTP ${res.status}.`,
        };
  } catch (err) {
    return {
      valid: false,
      status: 'unavailable',
      message: redactSecrets(
        err instanceof Error ? err.message : 'Network error verifying provider key.',
        [key],
      ),
    };
  }
}
