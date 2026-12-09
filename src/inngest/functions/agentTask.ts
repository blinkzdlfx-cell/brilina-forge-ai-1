/**
 * ============================================================================
 * Brilina Forge AI — Inngest Durable Agent Task Workflow
 * ============================================================================
 * Orchestrates durable LangGraph.js execution on Neon PostgreSQL with:
 *   - Fail-closed durable Neon storage requirement (`requireDurableNeonExecutionStore`)
 *   - Strict credential isolation (zero BYOK secrets in graph state or Inngest step returns)
 *   - Versioned `TaskDossier` + `llm_calls` / `tool_receipts` / `github_proposals`
 *   - Pattern selection (`01`..`20`) + First-party skill narrowing
 *   - Segmented execution supporting Pause -> Safe Manual Provider Switch -> Resume
 *   - Immutable proposal approval binding (`proposalId`, `proposalHash`)
 */
import { NeonCheckpointSaver } from '../../agent/checkpointer';
import {
  GRAPH_VERSION,
  TASK_DOSSIER_VERSION,
  type TaskDossier,
} from '../../agent/dossier';
import {
  createBrilinaAgentGraph,
  type AgentGraphDependencies,
  type AgentGraphState,
  type TaskCredentialResolver,
} from '../../agent/graph';
import { getPatternDefinition } from '../../agent/patterns';
import {
  requireDurableNeonExecutionStore,
  type NeonExecutionStore,
} from '../../lib/neon/executionStore';
import {
  InMemoryDurableRuntimeJournalStore,
  SqlDurableRuntimeJournalStore,
  type DurableRuntimeJournalStore,
} from '../../lib/neon/journalStore';
import {
  DEFAULT_EMBEDDING_SPACE,
  generateProviderEmbeddings,
} from '../../lib/ai/embeddings';
import { resolveProviderCredentials } from '../../lib/ai/registry';
import { redactSecrets, redactUnknown } from '../../lib/redaction';
import {
  getUserDecryptedByokKey,
  getUserTaskById,
  isSupabaseServerConfigured,
  listUserMemories,
  queryUserKnowledgeChunks,
  recordUserUsage,
  resolveAndVerifyTaskProviderCredentials,
  updateUserTaskStatus,
} from '../../lib/supabase/server';
import type {
  AgentApprovalPayload,
  AgentSubtaskSummary,
  AgentTaskStatus,
  AIModelId,
  AIProviderId,
  FallbackPolicy,
  GitHubPermissionLevel,
  PatternId,
  ProviderHistoryEntry,
  TaskBudgetSummary,
} from '../../lib/types';
import { inngest } from '../client';

export interface AgentWorkflowEventData {
  taskId: string;
  userId: string;
  threadId: string;
  idempotencyKey: string;
  prompt: string;
  provider: AIProviderId;
  model: AIModelId;
  patternId?: PatternId;
  skillNames?: string[];
  allowMultiModelDebate?: boolean;
  fallbackPolicy?: FallbackPolicy;
  repoSkillsOptIn?: boolean;
  githubRepo?: string;
  githubBranch?: string;
  installationId?: number;
  permissionLevel: GitHubPermissionLevel;
}

export interface SanitizedAgentStepOutput {
  status: AgentTaskStatus;
  credentialSource: 'byok' | 'system' | 'unknown';
  approvalRequired: boolean;
  approvalPayload: AgentApprovalPayload | null;
  lastError: string | null;
  finalOutput: string;
  githubPrUrl?: string;
  plan: AgentSubtaskSummary[];
  budgetSummary?: TaskBudgetSummary;
  providerHistory?: ProviderHistoryEntry[];
}

const inMemoryJournalByStore = new WeakMap<NeonExecutionStore, InMemoryDurableRuntimeJournalStore>();

export function getJournalForNeonStore(
  neonStore: NeonExecutionStore,
  env: Record<string, string | undefined> = process.env,
): DurableRuntimeJournalStore {
  if (neonStore.isDurablePostgres) {
    const url = env.NEON_DATABASE_URL?.trim() || env.DATABASE_URL?.trim() || '';
    if (!url) {
      throw new Error('NEON_DATABASE_URL or DATABASE_URL is required for SQL journal store.');
    }
    return new SqlDurableRuntimeJournalStore(url);
  }
  let mem = inMemoryJournalByStore.get(neonStore);
  if (!mem) {
    mem = new InMemoryDurableRuntimeJournalStore();
    inMemoryJournalByStore.set(neonStore, mem);
  }
  return mem;
}

function toBudgetSummary(dossier?: TaskDossier | null): TaskBudgetSummary | undefined {
  if (!dossier) return undefined;
  return {
    maxModelCalls: dossier.budgetSummary.maxCalls,
    usedModelCalls: dossier.budgetSummary.usedCalls,
    maxTokens: dossier.budgetSummary.maxTokens,
    usedTokens: dossier.budgetSummary.usedTokens,
    estimatedTokens: dossier.budgetSummary.estimatedTokens,
    maxParallelBranches: dossier.budgetSummary.maxParallelism,
    maxDepth: dossier.budgetSummary.maxDepth,
    maxAutoRetries: dossier.budgetSummary.maxAutoRetries,
  };
}

function toProviderHistory(dossier?: TaskDossier | null): ProviderHistoryEntry[] | undefined {
  if (!dossier) return undefined;
  return dossier.providerHistory.map((h) => ({
    fromProvider: h.fromProvider ?? h.provider,
    fromModel: h.fromModel ?? h.model,
    toProvider: h.provider,
    toModel: h.model,
    reason: h.reason,
    mode: h.reason === 'approved_fallback' ? 'auto-fallback' : 'manual',
    switchedAt: h.switchedAt,
  }));
}

export function sanitizeWorkflowStepResult(
  state: Pick<
    AgentGraphState,
    | 'status'
    | 'credentialSource'
    | 'approvalRequired'
    | 'approvalPayload'
    | 'lastError'
    | 'finalOutput'
    | 'githubPrUrl'
    | 'plan'
    | 'dossier'
  >,
): SanitizedAgentStepOutput {
  return {
    status: state.status,
    credentialSource: state.credentialSource ?? 'unknown',
    approvalRequired: Boolean(state.approvalRequired),
    approvalPayload: state.approvalPayload
      ? redactUnknown(state.approvalPayload)
      : null,
    lastError: state.lastError ? redactSecrets(state.lastError) : null,
    finalOutput: state.finalOutput ? redactSecrets(state.finalOutput) : '',
    ...(state.githubPrUrl ? { githubPrUrl: state.githubPrUrl } : {}),
    plan: redactUnknown(state.plan ?? []),
    budgetSummary: toBudgetSummary(state.dossier),
    providerHistory: toProviderHistory(state.dossier),
  };
}

export function createTaskCredentialResolverForStore(
  neonStore: NeonExecutionStore,
): TaskCredentialResolver {
  return async ({ taskId, userId, provider }) =>
    resolveAndVerifyTaskProviderCredentials({
      taskId,
      userId,
      provider,
      verifyTaskOwnership: async (tId, uId) => {
        const exec = await neonStore.getExecutionByTaskId(tId, uId);
        if (!exec || exec.userId !== uId) return null;
        if (isSupabaseServerConfigured()) {
          const userTask = await getUserTaskById(uId, tId);
          if (!userTask || userTask.userId !== uId) return null;
        }
        return exec;
      },
    });
}

function createDefaultRagMemoryDeps(): Pick<
  AgentGraphDependencies,
  'searchKnowledge' | 'listMemories'
> {
  if (!isSupabaseServerConfigured()) {
    return {};
  }
  return {
    searchKnowledge: async ({ userId, query }) => {
      const byok = await getUserDecryptedByokKey(userId, 'gemini').catch(() => null);
      const creds = resolveProviderCredentials({ provider: 'gemini', byok });
      const embedded = await generateProviderEmbeddings({
        space: DEFAULT_EMBEDDING_SPACE,
        texts: [query],
        credentials: creds,
      });
      const vec = embedded.vectors[0];
      if (!vec) return [];
      const hits = await queryUserKnowledgeChunks(userId, vec, 5, 0.25);
      return hits.map((h) => ({
        title: h.title,
        content: h.content,
        similarity: h.similarity,
      }));
    },
    listMemories: async (userId) => {
      const items = await listUserMemories(userId).catch(() => []);
      return items.map((m) => ({ id: m.id, content: m.content }));
    },
  };
}

export async function executeAgentTaskPass1(params: {
  executionId: string;
  data: AgentWorkflowEventData;
  neonStore: NeonExecutionStore;
  journal?: DurableRuntimeJournalStore;
  resolveCredentials?: TaskCredentialResolver;
  graphDeps?: Omit<AgentGraphDependencies, 'resolveCredentials'>;
}): Promise<SanitizedAgentStepOutput> {
  const { executionId, data, neonStore } = params;
  const checkpointer = new NeonCheckpointSaver(neonStore);
  const journal = params.journal ?? params.graphDeps?.journal ?? getJournalForNeonStore(neonStore);
  const resolveCredentials =
    params.resolveCredentials ?? createTaskCredentialResolverForStore(neonStore);
  const patternDef = getPatternDefinition(data.patternId);
  const defaultRagDeps = createDefaultRagMemoryDeps();

  const graph = createBrilinaAgentGraph(checkpointer, {
    ...defaultRagDeps,
    ...params.graphDeps,
    journal,
    resolveCredentials,
  });

  const state = await graph.invoke(
    {
      taskId: data.taskId,
      userId: data.userId,
      prompt: data.prompt,
      provider: data.provider,
      model: data.model,
      patternId: patternDef.id,
      skillNames: data.skillNames ?? [],
      allowMultiModelDebate: Boolean(data.allowMultiModelDebate),
      fallbackPolicy: data.fallbackPolicy,
      repoSkillsOptIn: Boolean(data.repoSkillsOptIn),
      githubRepo: data.githubRepo,
      githubBranch: data.githubBranch,
      installationId: data.installationId,
      permissionLevel: data.permissionLevel,
    },
    { configurable: { thread_id: data.threadId } },
  );

  await neonStore.upsertSubtasks(executionId, data.taskId, state.plan);
  await neonStore.upsertExecution({
    taskId: data.taskId,
    userId: data.userId,
    threadId: data.threadId,
    status: state.status,
    currentNode: state.approvalRequired
      ? 'requestApproval'
      : state.status === 'paused'
        ? state.dossier?.cursor.node || 'pauseCheckpoint'
        : 'finalizeResponse',
    graphVersion: GRAPH_VERSION,
    taskDossierVersion: TASK_DOSSIER_VERSION,
    patternId: patternDef.slug,
    patternVersion: 1,
    lastErrorCode: state.lastErrorCode,
    plan: state.plan,
    intermediateOutputs: {
      credentialSource: state.credentialSource,
      verificationNotes: state.verificationNotes,
      logs: state.logs,
      dossier: state.dossier,
    },
    retryCount: state.retryCount,
    errorMessage: state.lastError,
    approvalRequest: state.approvalPayload,
    finalOutput: state.finalOutput || null,
  });

  if (state.usage?.totalTokens > 0) {
    await recordUserUsage(data.userId, {
      provider: data.provider,
      model: data.model,
      promptTokens: state.usage.promptTokens,
      outputTokens: state.usage.outputTokens,
      thinkingTokens: state.usage.thinkingTokens ?? 0,
      usageSource: state.usage.source ?? 'unknown',
      taskId: data.taskId,
      stepNode: 'executePattern',
    }).catch(() => {});
  }

  await neonStore.appendExecutionLog({
    executionId,
    taskId: data.taskId,
    level: state.status === 'failed' ? 'error' : 'info',
    nodeName: 'langgraph_pass_1',
    message: `LangGraph pass completed with status=${state.status} pattern=${patternDef.slug}`,
  });

  return sanitizeWorkflowStepResult(state);
}

export async function resumePausedAgentTask(params: {
  executionId: string;
  data: Pick<AgentWorkflowEventData, 'taskId' | 'userId' | 'threadId'> & {
    provider?: AIProviderId;
    model?: AIModelId;
    dossier?: TaskDossier | null;
  };
  neonStore: NeonExecutionStore;
  journal?: DurableRuntimeJournalStore;
  resolveCredentials?: TaskCredentialResolver;
  graphDeps?: Omit<AgentGraphDependencies, 'resolveCredentials'>;
}): Promise<SanitizedAgentStepOutput> {
  const { executionId, data, neonStore } = params;
  const checkpointer = new NeonCheckpointSaver(neonStore);
  const journal = params.journal ?? params.graphDeps?.journal ?? getJournalForNeonStore(neonStore);
  const resolveCredentials =
    params.resolveCredentials ?? createTaskCredentialResolverForStore(neonStore);

  const defaultRagDeps = createDefaultRagMemoryDeps();
  const graph = createBrilinaAgentGraph(checkpointer, {
    ...defaultRagDeps,
    ...params.graphDeps,
    journal,
    resolveCredentials,
  });

  const resumeInput: Record<string, unknown> = {
    pauseRequested: false,
    pauseReason: undefined,
  };
  if (data.provider) resumeInput.provider = data.provider;
  if (data.model) resumeInput.model = data.model;
  if (data.dossier) resumeInput.dossier = data.dossier;

  const resumed = await graph.invoke(resumeInput, {
    configurable: { thread_id: data.threadId },
  });

  await neonStore.upsertSubtasks(executionId, data.taskId, resumed.plan);
  await neonStore.upsertExecution({
    taskId: data.taskId,
    userId: data.userId,
    threadId: data.threadId,
    status: resumed.status,
    currentNode: resumed.approvalRequired ? 'requestApproval' : 'finalizeResponse',
    graphVersion: GRAPH_VERSION,
    taskDossierVersion: TASK_DOSSIER_VERSION,
    lastErrorCode: resumed.lastErrorCode,
    plan: resumed.plan,
    intermediateOutputs: {
      credentialSource: resumed.credentialSource,
      verificationNotes: resumed.verificationNotes,
      logs: resumed.logs,
      dossier: resumed.dossier,
    },
    approvalRequest: resumed.approvalPayload,
    errorMessage: resumed.lastError,
    finalOutput: resumed.finalOutput,
  });

  return sanitizeWorkflowStepResult(resumed);
}

export async function resumeAgentTaskAfterApproval(params: {
  executionId: string;
  data: Pick<AgentWorkflowEventData, 'taskId' | 'userId' | 'threadId'>;
  decision: 'approved' | 'rejected';
  expectedProposalId?: string;
  expectedProposalHash?: string;
  neonStore: NeonExecutionStore;
  journal?: DurableRuntimeJournalStore;
  resolveCredentials?: TaskCredentialResolver;
  graphDeps?: Omit<AgentGraphDependencies, 'resolveCredentials'>;
}): Promise<SanitizedAgentStepOutput> {
  const { executionId, data, decision, neonStore } = params;
  const checkpointer = new NeonCheckpointSaver(neonStore);
  const journal = params.journal ?? params.graphDeps?.journal ?? getJournalForNeonStore(neonStore);
  const resolveCredentials =
    params.resolveCredentials ?? createTaskCredentialResolverForStore(neonStore);

  const graph = createBrilinaAgentGraph(checkpointer, {
    ...params.graphDeps,
    journal,
    resolveCredentials,
  });

  const resumed = await graph.invoke(
    {
      approved: decision === 'approved',
      rejected: decision !== 'approved',
      expectedProposalId: params.expectedProposalId,
      expectedProposalHash: params.expectedProposalHash,
    },
    { configurable: { thread_id: data.threadId } },
  );

  await neonStore.upsertSubtasks(executionId, data.taskId, resumed.plan);
  await neonStore.upsertExecution({
    taskId: data.taskId,
    userId: data.userId,
    threadId: data.threadId,
    status: resumed.status,
    currentNode: 'finalizeResponse',
    graphVersion: GRAPH_VERSION,
    taskDossierVersion: TASK_DOSSIER_VERSION,
    lastErrorCode: resumed.lastErrorCode,
    plan: resumed.plan,
    intermediateOutputs: {
      dossier: resumed.dossier,
      logs: resumed.logs,
    },
    approvalDecision: decision,
    errorMessage: resumed.lastError,
    finalOutput: resumed.finalOutput,
  });

  return sanitizeWorkflowStepResult(resumed);
}

export const runAgentTaskWorkflow = inngest.createFunction(
  {
    id: 'run-agent-task-workflow',
    name: 'Brilina Forge Durable Engineering Agent',
    retries: 3,
    concurrency: [
      { limit: 5 },
      { limit: 2, key: 'event.data.userId' },
    ],
    idempotency: 'event.data.idempotencyKey',
    cancelOn: [
      {
        event: 'brilina/task.cancelled',
        match: 'data.taskId',
      },
    ],
    triggers: { event: 'brilina/task.requested' },
  },
  async ({ event, step, runId }) => {
    const data = event.data as AgentWorkflowEventData;

    // Fail closed if durable Neon PostgreSQL storage is unavailable
    const neonStore = requireDurableNeonExecutionStore();
    const patternDef = getPatternDefinition(data.patternId);

    // Stage 1: Mark planning & initialize Neon execution row
    const execution = await step.run('initialize-execution-and-plan', async () => {
      const execRecord = await neonStore.upsertExecution({
        taskId: data.taskId,
        userId: data.userId,
        threadId: data.threadId,
        status: 'planning',
        currentNode: 'analyzeRequest',
        graphVersion: GRAPH_VERSION,
        taskDossierVersion: TASK_DOSSIER_VERSION,
        patternId: patternDef.slug,
        patternVersion: 1,
        repoContext: data.githubRepo
          ? {
              repo: data.githubRepo,
              branch: data.githubBranch || 'main',
              permissionLevel: data.permissionLevel,
            }
          : null,
      });

      await neonStore.appendExecutionLog({
        executionId: execRecord.id,
        taskId: data.taskId,
        level: 'info',
        nodeName: 'inngest_start',
        message: `Workflow run ${runId} started on provider=${data.provider} model=${data.model} pattern=${patternDef.slug}`,
      });

      await updateUserTaskStatus({
        taskId: data.taskId,
        userId: data.userId,
        status: 'planning',
        currentStage: `Planning ${patternDef.label} & inspecting context`,
        progressPercent: 18,
        inngestRunId: runId,
        neonExecutionId: execRecord.id,
        eventMessage: 'Agent analyzing request and building execution plan',
      });

      return { id: execRecord.id };
    });

    // Stage 2: Execute LangGraph initial graph until completion, pause, or approval gate
    let currentState = await step.run('execute-langgraph-subtasks', async () => {
      await updateUserTaskStatus({
        taskId: data.taskId,
        userId: data.userId,
        status: 'subtask_started',
        currentStage: `Running ${patternDef.label} subtasks & tool calls`,
        progressPercent: 45,
        eventMessage: 'Executing planned subtasks and verification checks',
      });

      return executeAgentTaskPass1({
        executionId: execution.id,
        data,
        neonStore,
      });
    });

    // Optional Stage 2B: Pause -> waitForEvent('brilina/task.resumed') -> resume from checkpoint cursor
    while (currentState.status === 'paused') {
      await step.run('publish-paused-status', async () => {
        await updateUserTaskStatus({
          taskId: data.taskId,
          userId: data.userId,
          status: 'paused',
          currentStage: 'Paused at safe checkpoint — switch provider or resume',
          progressPercent: 55,
          eventMessage: 'Task paused cleanly between segments',
        });
      });

      const resumedEvent = await step.waitForEvent('wait-for-task-resume', {
        event: 'brilina/task.resumed',
        timeout: '24h',
        match: 'data.taskId',
      });
      if (!resumedEvent) {
        return { status: 'paused', taskId: data.taskId };
      }

      currentState = await step.run('resume-paused-langgraph', async () => {
        const exec = await neonStore.getExecutionByTaskId(data.taskId, data.userId);
        const latestDossier = (exec?.intermediateOutputs?.dossier as TaskDossier | undefined) ?? null;
        return resumePausedAgentTask({
          executionId: execution.id,
          data: {
            taskId: data.taskId,
            userId: data.userId,
            threadId: data.threadId,
            provider: resumedEvent.data?.provider as AIProviderId | undefined,
            model: resumedEvent.data?.model as AIModelId | undefined,
            dossier: latestDossier,
          },
          neonStore,
        });
      });
    }

    if (currentState.status === 'failed') {
      await step.run('mark-task-failed', async () => {
        await updateUserTaskStatus({
          taskId: data.taskId,
          userId: data.userId,
          status: 'failed',
          currentStage: 'Execution failed',
          progressPercent: 100,
          errorMessage: currentState.lastError || currentState.finalOutput,
          eventMessage: currentState.lastError || 'Agent task failed',
        });
      });
      return { status: 'failed', taskId: data.taskId };
    }

    // Stage 3: Human approval pause when branch-commit or pull-request is requested
    let finalState = currentState;

    if (currentState.approvalRequired && currentState.approvalPayload) {
      await step.run('publish-waiting-for-approval', async () => {
        await updateUserTaskStatus({
          taskId: data.taskId,
          userId: data.userId,
          status: 'waiting_for_approval',
          currentStage: `Awaiting user approval for ${currentState.approvalPayload?.action}`,
          progressPercent: 72,
          approvalRequired: true,
          approvalPayload: currentState.approvalPayload,
          eventMessage: `Review diff and approve ${currentState.approvalPayload?.action} to ${currentState.approvalPayload?.targetBranch}`,
        });
      });

      const approvalEvent = await step.waitForEvent('wait-for-human-approval', {
        event: 'brilina/task.approval',
        timeout: '24h',
        match: 'data.taskId',
      });

      const decision =
        approvalEvent?.data?.decision === 'approved' ? 'approved' : 'rejected';

      finalState = await step.run('resume-langgraph-after-approval', async () => {
        await updateUserTaskStatus({
          taskId: data.taskId,
          userId: data.userId,
          status: 'verifying',
          currentStage:
            decision === 'approved'
              ? 'Applying approved GitHub branch commit / PR'
              : 'Cancelling rejected GitHub change',
          progressPercent: 88,
          approvalRequired: false,
          approvalDecision: decision,
          eventMessage: `User decision: ${decision}`,
        });

        return resumeAgentTaskAfterApproval({
          executionId: execution.id,
          data,
          decision,
          expectedProposalId: approvalEvent?.data?.proposalId as string | undefined,
          expectedProposalHash: approvalEvent?.data?.proposalHash as string | undefined,
          neonStore,
        });
      });
    }

    // Stage 4: Final completion or failure sync
    await step.run('finalize-supabase-task-status', async () => {
      const terminalStatus =
        finalState.status === 'failed' || finalState.status === 'cancelled'
          ? finalState.status
          : 'completed';

      await updateUserTaskStatus({
        taskId: data.taskId,
        userId: data.userId,
        status: terminalStatus,
        currentStage:
          terminalStatus === 'completed'
            ? 'Completed & verified'
            : terminalStatus === 'cancelled'
              ? 'Cancelled'
              : 'Failed',
        progressPercent: 100,
        approvalRequired: false,
        resultSummary: finalState.finalOutput,
        errorMessage:
          terminalStatus === 'failed'
            ? finalState.lastError || finalState.finalOutput
            : undefined,
        githubPrUrl: finalState.githubPrUrl,
        eventMessage:
          terminalStatus === 'completed'
            ? 'Agent workflow finished cleanly'
            : `Workflow finished with status ${terminalStatus}`,
      });
    });

    return {
      status: finalState.status,
      taskId: data.taskId,
      githubPrUrl: finalState.githubPrUrl,
    };
  },
);
