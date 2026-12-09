/**
 * ============================================================================
 * Brilina Forge AI — Opt-In Explicit Cross-Provider Fallback Engine (Phase 7)
 * ============================================================================
 * Enforces strict safety & consent invariants:
 *   1. OFF by default (`fallbackPolicy.enabled !== true` -> NEVER auto-switches).
 *   2. Permitted ONLY at a safe boundary (no active fan-out child scopes, no active
 *      `tool_receipts` lease executing, not during `applying` phase).
 *   3. Permitted ONLY for `quota`, `transient`, or `timeout_or_cancelled` errors.
 *      Strictly FORBIDDEN on `auth`, `invalid_model`, `capability_mismatch`,
 *      `malformed_request`, or `unknown` errors.
 *   4. Verifies target model/provider pairing, authorized credentials, context
 *      window fit, and remaining task budget before accepting the target.
 *   5. Appends explicit lineage entry with `reason: 'approved_fallback'` to
 *      `dossier.providerHistory`.
 */
import { checkContextWindowFit } from '../lib/ai/capabilities';
import type { ProviderErrorCode } from '../lib/ai/errors';
import {
  resolveModelAndProvider,
  type ResolvedProviderCredentials,
} from '../lib/ai/registry';
import type { DurableRuntimeJournalStore } from '../lib/neon/journalStore';
import type { AIModelId, AIProviderId, FallbackPolicy } from '../lib/types';
import type { TaskDossier } from './dossier';

const FALLBACK_ELIGIBLE_ERROR_CODES = new Set<ProviderErrorCode>([
  'quota',
  'transient',
  'timeout_or_cancelled',
]);

export interface FallbackEvaluationResult {
  switched: boolean;
  provider: AIProviderId;
  model: AIModelId;
  dossier: TaskDossier;
  reason: string;
}

export async function evaluateAndApplyApprovedFallback(params: {
  taskId: string;
  userId: string;
  currentProvider: AIProviderId;
  currentModel: AIModelId;
  errorCode: ProviderErrorCode | null;
  policy?: FallbackPolicy;
  dossier: TaskDossier;
  activeChildScopes?: number;
  journal?: DurableRuntimeJournalStore;
  resolveCredentials: (args: {
    taskId: string;
    userId: string;
    provider: AIProviderId;
  }) => Promise<ResolvedProviderCredentials>;
}): Promise<FallbackEvaluationResult> {
  const noSwitch = (reason: string): FallbackEvaluationResult => ({
    switched: false,
    provider: params.currentProvider,
    model: params.currentModel,
    dossier: params.dossier,
    reason,
  });

  if (!params.policy?.enabled) {
    return noSwitch('Auto-fallback is disabled (opt-in required).');
  }

  if (!params.errorCode || !FALLBACK_ELIGIBLE_ERROR_CODES.has(params.errorCode)) {
    return noSwitch(
      `Error code "${params.errorCode ?? 'unknown'}" is not eligible for cross-provider fallback.`,
    );
  }

  if ((params.activeChildScopes ?? 0) > 0 || params.dossier.cursor.phase === 'applying') {
    return noSwitch(
      'Cannot switch provider during active parallel fan-out or external apply phase.',
    );
  }

  if (params.journal) {
    const receipts = await params.journal.listToolReceipts(params.taskId);
    const activeLease = receipts.find((r) => r.status === 'executing');
    if (activeLease) {
      return noSwitch(
        `Cannot switch provider while external write lease "${activeLease.operationId}" is active.`,
      );
    }
  }

  const remainingCalls =
    params.dossier.budgetSummary.maxCalls - params.dossier.budgetSummary.usedCalls;
  const remainingTokens =
    params.dossier.budgetSummary.maxTokens - params.dossier.budgetSummary.usedTokens;
  if (remainingCalls <= 0 || remainingTokens <= 0) {
    return noSwitch('Task budget exhausted; cannot invoke fallback target.');
  }

  const alreadyTried = new Set(
    params.dossier.providerHistory.map((h) => `${h.provider}:${h.model}`),
  );
  alreadyTried.add(`${params.currentProvider}:${params.currentModel}`);

  const candidates = params.policy.approvedTargets ?? [];
  if (candidates.length === 0) {
    return noSwitch('No user-approved fallback targets configured.');
  }

  const rejectionNotes: string[] = [];

  for (const target of candidates) {
    let resolved: { provider: AIProviderId; model: AIModelId };
    try {
      resolved = resolveModelAndProvider(target.model);
    } catch {
      rejectionNotes.push(`${target.model}: unsupported model`);
      continue;
    }

    if (resolved.provider !== target.provider) {
      rejectionNotes.push(
        `${target.model}: belongs to ${resolved.provider}, not ${target.provider}`,
      );
      continue;
    }

    if (alreadyTried.has(`${resolved.provider}:${resolved.model}`)) {
      rejectionNotes.push(`${resolved.model}: already attempted`);
      continue;
    }

    const fit = checkContextWindowFit({
      model: resolved.model,
      systemInstruction: 'Approved fallback continuation context',
      prompt: params.dossier.objective,
    });
    if (!fit.fits) {
      rejectionNotes.push(`${resolved.model}: objective exceeds context window`);
      continue;
    }

    try {
      await params.resolveCredentials({
        taskId: params.taskId,
        userId: params.userId,
        provider: resolved.provider,
      });
    } catch {
      rejectionNotes.push(`${resolved.provider}: missing or unauthorized credentials`);
      continue;
    }

    const updatedDossier: TaskDossier = {
      ...params.dossier,
      decisions: [
        ...params.dossier.decisions,
        `Approved fallback transitioned from ${params.currentProvider}/${params.currentModel} to ${resolved.provider}/${resolved.model} after ${params.errorCode} at safe boundary`,
      ].slice(-20),
      providerHistory: [
        ...params.dossier.providerHistory,
        {
          provider: resolved.provider,
          model: resolved.model,
          switchedAt: new Date().toISOString(),
          reason: 'approved_fallback',
          fromProvider: params.currentProvider,
          fromModel: params.currentModel,
          safeBoundaryNode: params.dossier.cursor.node,
        },
      ],
    };

    return {
      switched: true,
      provider: resolved.provider,
      model: resolved.model,
      dossier: updatedDossier,
      reason: `Switched to user-approved target ${resolved.provider}/${resolved.model} after ${params.errorCode}.`,
    };
  }

  return noSwitch(
    `No approved fallback candidate passed safety checks (${rejectionNotes.join('; ') || 'none available'}).`,
  );
}
