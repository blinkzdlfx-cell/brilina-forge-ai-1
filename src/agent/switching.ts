/**
 * ============================================================================
 * Brilina Forge AI — Safe Manual Provider & Model Switch Guard
 * ============================================================================
 * Enforces strict boundaries for manual provider switching (`POST /api/tasks/:id/switch-provider`):
 *   1. FORBIDS switching during active execution (`subtask_started`, `planning`,
 *      `verifying`), active fan-out child scopes, or active external write lease.
 *   2. Permits switching ONLY at safe paused/awaiting boundaries
 *      (`paused` or `waiting_for_approval` with no active lease).
 *   3. Verifies target model belongs to its declared provider, credentials
 *      resolve cleanly for `(taskId, userId, provider)`, prompt fits context
 *      window of target model, and remaining budget > 0.
 *   4. Appends full lineage entry to `dossier.providerHistory`.
 */
import { checkContextWindowFit, getModelCapabilities } from '../lib/ai/capabilities';
import { resolveModelAndProvider, type ResolvedProviderCredentials } from '../lib/ai/registry';
import type { DurableRuntimeJournalStore } from '../lib/neon/journalStore';
import type { AIModelId, AIProviderId, AgentTaskStatus } from '../lib/types';
import type { TaskBudgetLedger } from './budgets';
import type { TaskDossier } from './dossier';

export class ProviderSwitchError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode: number = 409) {
    super(message);
    this.name = 'ProviderSwitchError';
    this.statusCode = statusCode;
  }
}

const ALLOWED_SWITCH_STATUSES = new Set<AgentTaskStatus>(['paused', 'waiting_for_approval']);

export async function validateAndApplyManualProviderSwitch(params: {
  taskId: string;
  userId: string;
  currentStatus: AgentTaskStatus;
  dossier: TaskDossier;
  requestedModel: string;
  requestedProvider?: AIProviderId;
  activeChildScopes?: number;
  journal?: DurableRuntimeJournalStore;
  budget?: TaskBudgetLedger;
  resolveCredentials: (args: {
    taskId: string;
    userId: string;
    provider: AIProviderId;
  }) => Promise<ResolvedProviderCredentials>;
}): Promise<{
  provider: AIProviderId;
  model: AIModelId;
  dossier: TaskDossier;
}> {
  // 1. Safe boundary status gate
  if (!ALLOWED_SWITCH_STATUSES.has(params.currentStatus)) {
    throw new ProviderSwitchError(
      `Cannot switch provider while task status is "${params.currentStatus}". Pause the task at a safe boundary first.`,
      409,
    );
  }

  // 2. Forbid switching during active parallel fan-out
  if ((params.activeChildScopes ?? 0) > 0 || params.dossier.cursor.phase === 'applying') {
    throw new ProviderSwitchError(
      'Cannot switch provider while parallel branches or GitHub write execution are active.',
      409,
    );
  }

  // 3. Forbid switching while any external write receipt lease is executing
  if (params.journal) {
    const receipts = await params.journal.listToolReceipts(params.taskId);
    const activeLease = receipts.find((r) => r.status === 'executing');
    if (activeLease) {
      throw new ProviderSwitchError(
        `Cannot switch provider while external write lease "${activeLease.operationId}" is active.`,
        409,
      );
    }
  }

  // 4. Resolve & verify target model + provider
  const { model, provider } = resolveModelAndProvider(params.requestedModel);
  if (params.requestedProvider && params.requestedProvider !== provider) {
    throw new ProviderSwitchError(
      `Model "${model}" belongs to provider "${provider}", not "${params.requestedProvider}".`,
      400,
    );
  }

  // 5. Verify remaining budget
  const remainingCalls = params.budget
    ? params.budget.getRemaining('root').calls
    : params.dossier.budgetSummary.maxCalls - params.dossier.budgetSummary.usedCalls;
  const remainingTokens = params.budget
    ? params.budget.getRemaining('root').tokens
    : params.dossier.budgetSummary.maxTokens - params.dossier.budgetSummary.usedTokens;
  if (remainingCalls <= 0 || remainingTokens <= 0) {
    throw new ProviderSwitchError(
      'Task budget is exhausted; no remaining calls/tokens for switched provider.',
      409,
    );
  }

  // 6. Verify target model context window & capabilities fit current objective
  const caps = getModelCapabilities(model);
  const fit = checkContextWindowFit({
    model,
    systemInstruction: 'Agent continuation context',
    prompt: params.dossier.objective,
  });
  if (!fit.fits) {
    throw new ProviderSwitchError(
      `Target model "${model}" (${caps.contextWindow} tokens) cannot fit the current task context (${fit.estimatedInputTokens} tokens).`,
      400,
    );
  }

  // 7. Verify target credentials exist & are authorized for (taskId, userId, provider)
  try {
    await params.resolveCredentials({
      taskId: params.taskId,
      userId: params.userId,
      provider,
    });
  } catch (err) {
    throw new ProviderSwitchError(
      err instanceof Error
        ? err.message
        : `Target provider "${provider}" has no usable BYOK or system credentials.`,
      400,
    );
  }

  const prev = params.dossier.providerHistory[params.dossier.providerHistory.length - 1];
  const updatedDossier: TaskDossier = {
    ...params.dossier,
    providerHistory: [
      ...params.dossier.providerHistory,
      {
        provider,
        model,
        switchedAt: new Date().toISOString(),
        reason: 'manual_switch',
        fromProvider: prev?.provider,
        fromModel: prev?.model,
        safeBoundaryNode: params.dossier.cursor.node,
      },
    ],
  };

  return { provider, model, dossier: updatedDossier };
}
