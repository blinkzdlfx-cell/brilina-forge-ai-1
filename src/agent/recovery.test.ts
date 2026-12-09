import assert from 'node:assert/strict';
import test from 'node:test';
import {
  executeAgentTaskPass1,
  resumeAgentTaskAfterApproval,
  resumePausedAgentTask,
} from '../inngest/functions/agentTask';
import { createImmutableGitHubProposal } from '../lib/github/receipts';
import { InMemoryNeonExecutionStore } from '../lib/neon/executionStore';
import { InMemoryDurableRuntimeJournalStore } from '../lib/neon/journalStore';
import { TaskBudgetLedger } from './budgets';
import { NeonCheckpointSaver } from './checkpointer';
import { createInitialTaskDossier, sha256Canonical } from './dossier';
import { createBrilinaAgentGraph } from './graph';
import {
  ProviderSwitchError,
  validateAndApplyManualProviderSwitch,
} from './switching';

test('Phase 3: Cursor-driven resume skips already completed nodes across pause boundaries at gatherContext, createPlan, executePattern, and verifyWork', async () => {
  const nodes: Array<'gatherContext' | 'createPlan' | 'executePattern' | 'verifyWork'> = [
    'gatherContext',
    'createPlan',
    'executePattern',
    'verifyWork',
  ];

  for (const pauseTarget of nodes) {
    const store = new InMemoryNeonExecutionStore();
    const journal = new InMemoryDurableRuntimeJournalStore();
    const checkpointer = new NeonCheckpointSaver(store);

    let repoReads = 0;
    let modelCalls = 0;
    let pauseOnce = true;

    const graph = createBrilinaAgentGraph(checkpointer, {
      journal,
      shouldPauseBeforeNode: (node) => {
        if (pauseOnce && node === pauseTarget) {
          pauseOnce = false;
          return true;
        }
        return false;
      },
      readRepoTree: async ({ repo }) => {
        repoReads += 1;
        return {
          repo,
          branch: 'main',
          defaultBranch: 'main',
          files: [{ path: 'README.md', type: 'blob', size: 12 }],
        };
      },
      readRepoFile: async ({ path }) => ({ path, content: '# Demo', size: 6 }),
      completeModel: async () => {
        modelCalls += 1;
        return { text: `Completed cleanly after resuming past ${pauseTarget}` };
      },
    });

    const threadId = `thread-resume-${pauseTarget}`;
    const paused = await graph.invoke(
      {
        taskId: `task-resume-${pauseTarget}`,
        userId: 'user-1',
        prompt: 'Inspect README and summarize findings',
        provider: 'gemini',
        model: 'gemini-3.1-flash-lite',
        githubRepo: 'blinkzdlfx-cell/brilina-forge-ai-1',
        permissionLevel: 'read-only',
      },
      { configurable: { thread_id: threadId } },
    );

    assert.equal(paused.status, 'paused', `Expected pause before ${pauseTarget}`);

    const completed = await graph.invoke(
      { pauseRequested: false, pauseReason: undefined },
      { configurable: { thread_id: threadId } },
    );

    assert.equal(completed.status, 'completed');
    assert.equal(repoReads, 1, `gatherContext must run only once when pausing at ${pauseTarget}`);
    assert.equal(modelCalls, 1, `executeTools must run only once when pausing at ${pauseTarget}`);
    assert.ok(completed.finalOutput.includes(pauseTarget));
  }
});

test('Phase 3: End-to-end pause -> manual provider switch -> resume completes remaining stages on new provider cleanly', async () => {
  const store = new InMemoryNeonExecutionStore();
  const journal = new InMemoryDurableRuntimeJournalStore();
  const taskId = '55555555-5555-4555-8555-555555555555';
  const userId = 'user-switch-1';
  const threadId = 'thread-switch-e2e';

  const exec = await store.upsertExecution({
    taskId,
    userId,
    threadId,
    status: 'planning',
    currentNode: 'analyzeRequest',
  });

  const seenProviders: string[] = [];
  let shouldPause = true;

  const pass1 = await executeAgentTaskPass1({
    executionId: exec.id,
    data: {
      taskId,
      userId,
      threadId,
      idempotencyKey: 'idem-switch-1',
      prompt: 'Audit src/server/router.ts for edge CPU bottlenecks.',
      provider: 'gemini',
      model: 'gemini-3.1-flash-lite',
      permissionLevel: 'read-only',
    },
    neonStore: store,
    journal,
    resolveCredentials: async ({ provider }) => ({
      provider,
      apiKey: `test-key-${provider}`,
      source: 'byok',
    }),
    graphDeps: {
      shouldPauseBeforeNode: (node) => {
        if (shouldPause && node === 'executePattern') {
          shouldPause = false;
          return true;
        }
        return false;
      },
      completeModel: async ({ provider, model }) => {
        seenProviders.push(`${provider}:${model}`);
        return { text: `Audited on ${provider}/${model}` };
      },
    },
  });

  assert.equal(pass1.status, 'paused');
  assert.equal(seenProviders.length, 0);

  const stored = await store.getExecutionByTaskId(taskId, userId);
  assert.ok(stored);
  const storedDossier = (stored.intermediateOutputs?.dossier ?? null) as NonNullable<
    Parameters<typeof validateAndApplyManualProviderSwitch>[0]['dossier']
  >;

  const switched = await validateAndApplyManualProviderSwitch({
    taskId,
    userId,
    currentStatus: stored.status,
    dossier: storedDossier,
    requestedModel: 'llama-3.3-70b-versatile',
    journal,
    resolveCredentials: async ({ provider }) => ({
      provider,
      apiKey: `test-key-${provider}`,
      source: 'byok',
    }),
  });

  assert.equal(switched.provider, 'groq');
  assert.equal(switched.model, 'llama-3.3-70b-versatile');
  assert.equal(switched.dossier.providerHistory.length, 2);
  assert.equal(switched.dossier.providerHistory[1].reason, 'manual_switch');
  assert.equal(switched.dossier.providerHistory[1].fromProvider, 'gemini');

  const resumed = await resumePausedAgentTask({
    executionId: exec.id,
    data: {
      taskId,
      userId,
      threadId,
      provider: switched.provider,
      model: switched.model,
      dossier: switched.dossier,
    },
    neonStore: store,
    journal,
    resolveCredentials: async ({ provider }) => ({
      provider,
      apiKey: `test-key-${provider}`,
      source: 'byok',
    }),
    graphDeps: {
      completeModel: async ({ provider, model }) => {
        seenProviders.push(`${provider}:${model}`);
        return { text: `Resumed cleanly on ${provider}/${model}` };
      },
    },
  });

  assert.equal(resumed.status, 'completed');
  assert.deepEqual(seenProviders, ['groq:llama-3.3-70b-versatile']);
  assert.ok(resumed.finalOutput.includes('groq/llama-3.3-70b-versatile'));
});

test('Phase 3: Manual provider switch fails cleanly during active execution, active fan-out, active write lease, or budget exhaustion', async () => {
  const journal = new InMemoryDurableRuntimeJournalStore();
  const baseDossier = createInitialTaskDossier({
    taskId: '66666666-6666-4666-8666-666666666666',
    userId: 'user-guard',
    objective: 'Short task prompt',
    provider: 'gemini',
    model: 'gemini-3.1-flash-lite',
  });

  const noopResolve = async ({ provider }: { provider: 'gemini' | 'groq' | 'cloudflare' | 'huggingface' }) => ({
    provider,
    apiKey: 'secret-key',
    source: 'byok' as const,
  });

  // Active execution statuses forbidden
  for (const activeStatus of ['planning', 'subtask_started', 'verifying'] as const) {
    await assert.rejects(
      () =>
        validateAndApplyManualProviderSwitch({
          taskId: baseDossier.taskId,
          userId: baseDossier.userId,
          currentStatus: activeStatus,
          dossier: baseDossier,
          requestedModel: 'llama-3.3-70b-versatile',
          journal,
          resolveCredentials: noopResolve,
        }),
      (err: unknown) => err instanceof ProviderSwitchError && err.statusCode === 409,
    );
  }

  // Active parallel fan-out forbidden
  await assert.rejects(
    () =>
      validateAndApplyManualProviderSwitch({
        taskId: baseDossier.taskId,
        userId: baseDossier.userId,
        currentStatus: 'paused',
        dossier: baseDossier,
        activeChildScopes: 1,
        requestedModel: 'llama-3.3-70b-versatile',
        journal,
        resolveCredentials: noopResolve,
      }),
    /parallel branches/i,
  );

  // Active external write lease forbidden
  await journal.claimOrGetToolReceipt({
    taskId: baseDossier.taskId,
    userId: baseDossier.userId,
    stepNode: 'applyApprovedWrite',
    toolName: 'github_apply_approved',
    requestHash: sha256Canonical({ op: 'lease-block' }),
    leaseOwner: 'worker-live',
    leaseTtlMs: 30_000,
  });

  await assert.rejects(
    () =>
      validateAndApplyManualProviderSwitch({
        taskId: baseDossier.taskId,
        userId: baseDossier.userId,
        currentStatus: 'paused',
        dossier: baseDossier,
        requestedModel: 'llama-3.3-70b-versatile',
        journal,
        resolveCredentials: noopResolve,
      }),
    /write lease/i,
  );

  // Budget exhaustion forbidden
  const cleanJournal = new InMemoryDurableRuntimeJournalStore();
  const emptyBudget = new TaskBudgetLedger(baseDossier.taskId, { maxCalls: 1, maxTokens: 100 });
  const res = emptyBudget.reserveModelCall({ estimatedTokens: 100 });
  emptyBudget.settleModelCall({ reservedTokens: res, fallbackEstimatedTokens: 100 });

  await assert.rejects(
    () =>
      validateAndApplyManualProviderSwitch({
        taskId: baseDossier.taskId,
        userId: baseDossier.userId,
        currentStatus: 'paused',
        dossier: baseDossier,
        requestedModel: 'llama-3.3-70b-versatile',
        journal: cleanJournal,
        budget: emptyBudget,
        resolveCredentials: noopResolve,
      }),
    /budget is exhausted/i,
  );
});

test('Phase 3: Crash after approval write is reconciled from remote state without duplicate commit or PR, and hash mismatch fails closed', async () => {
  const store = new InMemoryNeonExecutionStore();
  const journal = new InMemoryDurableRuntimeJournalStore();
  const taskId = '77777777-7777-4777-8777-777777777777';
  const userId = 'user-reconcile';
  const threadId = 'thread-reconcile';

  const exec = await store.upsertExecution({
    taskId,
    userId,
    threadId,
    status: 'planning',
    currentNode: 'analyzeRequest',
  });

  const pass1 = await executeAgentTaskPass1({
    executionId: exec.id,
    data: {
      taskId,
      userId,
      threadId,
      idempotencyKey: 'idem-reconcile-1',
      prompt: 'Add docs/recovery.md and open PR',
      provider: 'gemini',
      model: 'gemini-3.1-flash-lite',
      githubRepo: 'blinkzdlfx-cell/brilina-forge-ai-1',
      githubBranch: 'main',
      installationId: 12345,
      permissionLevel: 'pull-request',
    },
    neonStore: store,
    journal,
    resolveCredentials: async ({ provider }) => ({ provider, apiKey: 'test-key', source: 'byok' }),
    graphDeps: {
      readRepoTree: async ({ repo }) => ({
        repo,
        branch: 'main',
        defaultBranch: 'main',
        files: [{ path: 'README.md', type: 'blob', size: 10 }],
      }),
      readRepoFile: async ({ path }) => ({ path, content: '# Repo', size: 6 }),
      completeModel: async () => ({
        text: JSON.stringify({
          summary: 'Added docs/recovery.md',
          commitMessage: 'docs: add recovery doc',
          prTitle: 'Add docs/recovery.md',
          prBody: 'Recovery doc',
          files: [{ path: 'docs/recovery.md', operation: 'create', content: '# Recovery\n' }],
        }),
      }),
    },
  });

  assert.equal(pass1.status, 'waiting_for_approval');
  assert.ok(pass1.approvalPayload?.proposalId);
  assert.ok(pass1.approvalPayload?.proposalHash);

  // Tampered expectedProposalHash must fail closed BEFORE any writeFn invocation
  let writeCalled = 0;
  const badResume = await resumeAgentTaskAfterApproval({
    executionId: exec.id,
    data: { taskId, userId, threadId },
    decision: 'approved',
    expectedProposalId: pass1.approvalPayload.proposalId,
    expectedProposalHash: '0000000000000000tampered',
    neonStore: store,
    journal,
    graphDeps: {
      applyGitHubWrite: async () => {
        writeCalled += 1;
        return { branch: 'x', commitSha: 'y' };
      },
    },
  });
  assert.equal(badResume.status, 'failed');
  assert.equal(writeCalled, 0);

  // Legitimate approval with already-committed remote state reconciles cleanly with 0 writeFn calls!
  const goodResume = await resumeAgentTaskAfterApproval({
    executionId: exec.id,
    data: { taskId, userId, threadId },
    decision: 'approved',
    expectedProposalId: pass1.approvalPayload.proposalId,
    expectedProposalHash: pass1.approvalPayload.proposalHash,
    neonStore: store,
    journal,
    graphDeps: {
      githubReconciler: {
        async inspectRemoteOperationState() {
          return {
            existingCommitSha: 'deadbeefcafebabe',
            existingPrUrl: 'https://github.com/blinkzdlfx-cell/brilina-forge-ai-1/pull/101',
            existingPrNumber: 101,
          };
        },
      },
      applyGitHubWrite: async () => {
        writeCalled += 1;
        return { branch: 'x', commitSha: 'should-never-execute' };
      },
    },
  });
  assert.equal(goodResume.status, 'completed');
  assert.equal(writeCalled, 0);
  assert.equal(
    goodResume.githubPrUrl,
    'https://github.com/blinkzdlfx-cell/brilina-forge-ai-1/pull/101',
  );
  assert.ok(goodResume.finalOutput.includes('deadbeefcafebabe'));

  // Re-ensure createImmutableGitHubProposal smoke type sanity
  assert.equal(typeof createImmutableGitHubProposal, 'function');
});
