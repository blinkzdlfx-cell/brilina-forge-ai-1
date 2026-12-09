/**
 * ============================================================================
 * Brilina Forge AI — Shared Provider Adapter (Text, Structured, Envelope Tools)
 * ============================================================================
 * Features:
 *   - Universal JSON action envelope baseline `{ type: "tool_call" | "final", ... }`
 *   - Native tools enabled ONLY when verified in the static capability registry
 *   - Context window estimation & fit guard before every call
 *   - Durable `llm_calls` journal integration (prepared -> executing -> succeeded/failed)
 *   - Atomic budget reservation & settlement integration
 *   - Bounded same-provider retry respecting Retry-After (no silent provider switch)
 */
import crypto from 'crypto';
import type { TaskBudgetLedger } from '../../agent/budgets';
import { sha256Canonical } from '../../agent/dossier';
import type { DurableRuntimeJournalStore } from '../neon/journalStore';
import { redactSecrets } from '../redaction';
import type { AIModelId, AIProviderId } from '../types';
import {
  checkContextWindowFit,
  estimateTokenCount,
  getModelCapabilities,
} from './capabilities';
import {
  classifyProviderError,
  StructuredProviderError,
  type DetailedTokenUsage,
} from './errors';
import { generateUnifiedCompletion } from './providers';
import type { ResolvedProviderCredentials } from './registry';

export interface JsonActionEnvelope {
  type: 'tool_call' | 'final';
  tool?: string;
  args?: Record<string, unknown>;
  output?: unknown;
}

export type CompleteModelFn = (params: {
  taskId?: string;
  userId?: string;
  model: AIModelId;
  provider: AIProviderId;
  systemInstruction: string;
  prompt: string;
  credentials?: ResolvedProviderCredentials;
  jsonMode?: boolean;
  thinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH';
  timeoutMs?: number;
  signal?: AbortSignal;
}) => Promise<{
  text: string;
  usage?: DetailedTokenUsage | { promptTokens: number; outputTokens: number; totalTokens: number; thinkingTokens?: number; source?: 'reported' | 'estimated' | 'unknown' };
  credentialSource?: 'byok' | 'system';
}>;

export interface AdapterCallContext {
  taskId: string;
  userId: string;
  stepNode: string;
  branchOrRole?: string;
  callSequence: number;
  scopeId?: string;
  provider: AIProviderId;
  model: AIModelId;
  credentials?: ResolvedProviderCredentials;
  systemInstruction: string;
  prompt: string;
  jsonMode?: boolean;
  thinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH';
  skillHashes?: string[];
  budget: TaskBudgetLedger;
  journal?: DurableRuntimeJournalStore;
  completeModel?: CompleteModelFn;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AdapterCallResult {
  callId: string;
  text: string;
  usage: DetailedTokenUsage;
  credentialSource: 'byok' | 'system' | 'unknown';
  artifactId?: string;
  usedNativeTools: boolean;
}

export function parseJsonActionEnvelope(raw: string): JsonActionEnvelope | null {
  const cleaned = raw
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  try {
    const obj = JSON.parse(cleaned) as Record<string, unknown>;
    if (!obj || typeof obj !== 'object') return null;
    if (obj.type === 'tool_call' && typeof obj.tool === 'string' && obj.tool.trim()) {
      return {
        type: 'tool_call',
        tool: obj.tool.trim(),
        args:
          obj.args && typeof obj.args === 'object'
            ? (obj.args as Record<string, unknown>)
            : {},
      };
    }
    if (obj.type === 'final') {
      return {
        type: 'final',
        output: obj.output ?? obj,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function parseStructuredJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        const sliced = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
        if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
          return sliced as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
    return null;
  }
}

export async function invokeModelWithBudgetAndJournal(
  ctx: AdapterCallContext,
): Promise<AdapterCallResult> {
  const caps = getModelCapabilities(ctx.model);
  const fit = checkContextWindowFit({
    model: ctx.model,
    systemInstruction: ctx.systemInstruction,
    prompt: ctx.prompt,
  });
  if (!fit.fits) {
    throw new StructuredProviderError({
      code: 'capability_mismatch',
      provider: ctx.provider,
      httpStatus: 400,
      message: `Prompt (${fit.estimatedInputTokens} est. tokens) exceeds model "${ctx.model}" context input ceiling (${fit.maxAllowedInputTokens} / ${fit.contextWindow}).`,
    });
  }

  const estimatedTotal = fit.estimatedInputTokens + 1_200;
  const maxAttempts = 1 + ctx.budget.config.maxAutoRetries;
  const completeFn = ctx.completeModel ?? generateUnifiedCompletion;
  const activeSecrets = ctx.credentials?.apiKey ? [ctx.credentials.apiKey] : [];

  let lastErr: StructuredProviderError | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const callId = `call-${ctx.taskId.slice(0, 8)}-${ctx.callSequence}-a${attempt}-${crypto.randomUUID().slice(0, 6)}`;
    const requestHash = sha256Canonical({
      taskId: ctx.taskId,
      stepNode: ctx.stepNode,
      callSequence: ctx.callSequence,
      attempt,
      provider: ctx.provider,
      model: ctx.model,
      systemInstruction: ctx.systemInstruction,
      prompt: ctx.prompt,
    });

    const reservedTokens = ctx.budget.reserveModelCall({
      scopeId: ctx.scopeId,
      estimatedTokens: estimatedTotal,
    });

    if (ctx.journal) {
      await ctx.journal.createPreparedLlmCall({
        callId,
        taskId: ctx.taskId,
        stepNode: ctx.stepNode,
        callSequence: ctx.callSequence + (attempt - 1) * 1000,
        branchOrRole: ctx.branchOrRole ?? 'primary',
        provider: ctx.provider,
        model: ctx.model,
        credentialSource: ctx.credentials?.source ?? 'unknown',
        requestHash,
        reservedTokens,
        skillHashes: ctx.skillHashes,
      });
      await ctx.journal.updateLlmCallStatus({ callId, status: 'executing' });
    }

    try {
      const response = await completeFn({
        taskId: ctx.taskId,
        userId: ctx.userId,
        model: ctx.model,
        provider: ctx.provider,
        systemInstruction: ctx.systemInstruction,
        prompt: ctx.prompt,
        credentials: ctx.credentials,
        jsonMode: ctx.jsonMode && caps.supportsStructuredOutput ? true : false,
        thinkingLevel: caps.supportsThinking ? ctx.thinkingLevel : undefined,
        timeoutMs: ctx.timeoutMs,
        signal: ctx.signal,
      });

      const cleanText = redactSecrets(response.text ?? '', activeSecrets);
      const outputEst = estimateTokenCount(cleanText);
      const rawUsage = response.usage;
      const usage: DetailedTokenUsage =
        rawUsage && rawUsage.totalTokens > 0
          ? {
              promptTokens: rawUsage.promptTokens,
              outputTokens: rawUsage.outputTokens,
              thinkingTokens: rawUsage.thinkingTokens ?? 0,
              totalTokens: rawUsage.totalTokens,
              source: rawUsage.source ?? 'reported',
            }
          : {
              promptTokens: fit.estimatedInputTokens,
              outputTokens: outputEst,
              thinkingTokens: 0,
              totalTokens: fit.estimatedInputTokens + outputEst,
              source: rawUsage?.source === 'unknown' ? 'unknown' : 'estimated',
            };

      ctx.budget.settleModelCall({
        scopeId: ctx.scopeId,
        reservedTokens,
        usage,
        fallbackEstimatedTokens: fit.estimatedInputTokens + outputEst,
      });

      let artifactId: string | undefined;
      if (ctx.journal) {
        const artifact = await ctx.journal.putArtifact({
          taskId: ctx.taskId,
          userId: ctx.userId,
          kind: 'llm_output',
          content: { text: cleanText, provider: ctx.provider, model: ctx.model },
        });
        artifactId = artifact.artifactId;
        await ctx.journal.updateLlmCallStatus({
          callId,
          status: 'succeeded',
          promptTokens: usage.promptTokens,
          outputTokens: usage.outputTokens,
          thinkingTokens: usage.thinkingTokens,
          totalTokens: usage.totalTokens,
          usageSource: usage.source,
          resultArtifactId: artifactId,
        });
      }

      return {
        callId,
        text: cleanText,
        usage,
        credentialSource: response.credentialSource ?? ctx.credentials?.source ?? 'unknown',
        artifactId,
        usedNativeTools: caps.supportsNativeTools,
      };
    } catch (err) {
      const classified = classifyProviderError({
        provider: ctx.provider,
        err,
        secretsToRedact: activeSecrets,
      });
      lastErr = classified;

      ctx.budget.settleModelCall({
        scopeId: ctx.scopeId,
        reservedTokens,
        usage: {
          promptTokens: fit.estimatedInputTokens,
          outputTokens: 0,
          thinkingTokens: 0,
          totalTokens: fit.estimatedInputTokens,
          source: 'estimated',
        },
        fallbackEstimatedTokens: fit.estimatedInputTokens,
      });

      if (ctx.journal) {
        await ctx.journal.updateLlmCallStatus({
          callId,
          status: 'failed',
          errorCode: classified.code,
          errorMessage: classified.message,
        });
      }

      // Retry strictly on same provider/model ONLY when retryable & retries remain
      if (classified.retryable && attempt < maxAttempts) {
        const waitMs = Math.min((classified.retryAfterSeconds ?? 1) * 250, 2_000);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw classified;
    }
  }

  throw (
    lastErr ??
    new StructuredProviderError({
      code: 'unknown',
      provider: ctx.provider,
      message: `${ctx.provider} failed without returning a structured error.`,
    })
  );
}
