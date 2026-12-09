import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryNeonExecutionStore } from '../lib/neon/executionStore';
import { InMemoryDurableRuntimeJournalStore } from '../lib/neon/journalStore';
import { NeonCheckpointSaver } from './checkpointer';
import { createInitialTaskDossier, sha256Canonical } from './dossier';
import { evaluateAndApplyApprovedFallback } from './fallback';
import { createBrilinaAgentGraph } from './graph';

test('Phase 7: Auto-fallback is OFF by default and forbidden on auth, invalid_model, capability_mismatch, malformed_request, unknown', async () => {
  const dossier = createInitialTaskDossier({
    taskId: 'fb-task-1',
    userId: 'user-fb',
    objective: 'Summarize deployment steps',
    provider: 'gemini',
    model: 'gemini-3.1-flash-lite',
  });

  const noopCreds = async ({ provider }: { provider: 'gemini' | 'groq' | 'cloudflare' | 'huggingface' }) => ({
    provider,
    apiKey: 'test-key',
    source: 'byok' as const,
  });

  // Off by default even on quota
  const disabled = await evaluateAndApplyApprovedFallback({
    taskId: dossier.taskId,
    userId: dossier.userId,
    currentProvider: 'gemini',
    currentModel: 'gemini-3.1-flash-lite',
    errorCode: 'quota',
    policy: {
      enabled: false,
      approvedTargets: [{ provider: 'groq', model: 'llama-3.3-70b-versatile' }],
    },
    dossier,
    resolveCredentials: noopCreds,
  });
  assert.equal(disabled.switched, false);

  // Forbidden error categories when opted in
  for (const forbidden of [
    'auth',
    'invalid_model',
    'capability_mismatch',
    'malformed_request',
    'unknown',
  ] as const) {
    const blocked = await evaluateAndApplyApprovedFallback({
      taskId: dossier.taskId,
      userId: dossier.userId,
      currentProvider: 'gemini',
      currentModel: 'gemini-3.1-flash-lite',
      errorCode: forbidden,
      policy: {
        enabled: true,
        approvedTargets: [{ provider: 'groq', model: 'llama-3.3-70b-versatile' }],
      },
      dossier,
      resolveCredentials: noopCreds,
    });
    assert.equal(blocked.switched, false, `Fallback MUST reject errorCode=${forbidden}`);
  }
});

test('Phase 7: Auto-fallback rejects active fan-out and active write leases, but switches safely when opted in on quota/transient', async () => {
  const journal = new InMemoryDurableRuntimeJournalStore();
  const dossier = createInitialTaskDossier({
    taskId: 'fb-task-2',
    userId: 'user-fb',
    objective: 'Analyze edge function latency',
    provider: 'gemini',
    model: 'gemini-3.1-flash-lite',
  });

  const noopCreds = async ({ provider }: { provider: 'gemini' | 'groq' | 'cloudflare' | 'huggingface' }) => ({
    provider,
    apiKey: 'test-key',
    source: 'byok' as const,
  });

  const fanOutBlocked = await evaluateAndApplyApprovedFallback({
    taskId: dossier.taskId,
    userId: dossier.userId,
    currentProvider: 'gemini',
    currentModel: 'gemini-3.1-flash-lite',
    errorCode: 'transient',
    policy: {
      enabled: true,
      approvedTargets: [{ provider: 'groq', model: 'llama-3.3-70b-versatile' }],
    },
    dossier,
    activeChildScopes: 1,
    journal,
    resolveCredentials: noopCreds,
  });
  assert.equal(fanOutBlocked.switched, false);

  await journal.claimOrGetToolReceipt({
    taskId: dossier.taskId,
    userId: dossier.userId,
    stepNode: 'applyApprovedWrite',
    toolName: 'github_apply_approved',
    requestHash: sha256Canonical({ op: 'fb-lease' }),
    leaseOwner: 'worker-fb',
    leaseTtlMs: 30_000,
  });

  const leaseBlocked = await evaluateAndApplyApprovedFallback({
    taskId: dossier.taskId,
    userId: dossier.userId,
    currentProvider: 'gemini',
    currentModel: 'gemini-3.1-flash-lite',
    errorCode: 'quota',
    policy: {
      enabled: true,
      approvedTargets: [{ provider: 'groq', model: 'llama-3.3-70b-versatile' }],
    },
    dossier,
    journal,
    resolveCredentials: noopCreds,
  });
  assert.equal(leaseBlocked.switched, false);

  // Clean journal at safe boundary switches to approved Groq target & records approved_fallback lineage
  const cleanJournal = new InMemoryDurableRuntimeJournalStore();
  const allowed = await evaluateAndApplyApprovedFallback({
    taskId: dossier.taskId,
    userId: dossier.userId,
    currentProvider: 'gemini',
    currentModel: 'gemini-3.1-flash-lite',
    errorCode: 'quota',
    policy: {
      enabled: true,
      approvedTargets: [{ provider: 'groq', model: 'llama-3.3-70b-versatile' }],
    },
    dossier,
    journal: cleanJournal,
    resolveCredentials: noopCreds,
  });

  assert.equal(allowed.switched, true);
  assert.equal(allowed.provider, 'groq');
  assert.equal(allowed.model, 'llama-3.3-70b-versatile');
  assert.equal(allowed.dossier.providerHistory.length, 2);
  assert.equal(allowed.dossier.providerHistory[1].reason, 'approved_fallback');
});

test('Phase 7: End-to-end LangGraph graph transitions to opted-in fallback target on quota error without silent switch otherwise', async () => {
  const store = new InMemoryNeonExecutionStore();
  const journal = new InMemoryDurableRuntimeJournalStore();
  const checkpointer = new NeonCheckpointSaver(store);

  const invoked: string[] = [];
  const graph = createBrilinaAgentGraph(checkpointer, {
    journal,
    resolveCredentials: async ({ provider }) => ({
      provider,
      apiKey: `key-${provider}`,
      source: 'byok',
    }),
    completeModel: async ({ provider, model }) => {
      invoked.push(`${provider}:${model}`);
      if (provider === 'gemini') {
        const err: any = new Error('Resource exhausted 429 quota');
        err.status = 429;
        throw err;
      }
      return { text: `Completed cleanly on fallback ${provider}/${model}` };
    },
  });

  const res = await graph.invoke(
    {
      taskId: 'fb-e2e-task',
      userId: 'user-fb-e2e',
      prompt: 'Audit SQL query plan',
      provider: 'gemini',
      model: 'gemini-3.1-flash-lite',
      permissionLevel: 'read-only',
      fallbackPolicy: {
        enabled: true,
        approvedTargets: [{ provider: 'groq', model: 'llama-3.3-70b-versatile' }],
      },
    },
    { configurable: { thread_id: 'th-fb-e2e' } },
  );

  assert.equal(res.status, 'completed');
  assert.deepEqual(invoked, [
    'gemini:gemini-3.1-flash-lite',
    'groq:llama-3.3-70b-versatile',
  ]);
  assert.equal(res.dossier?.providerHistory[1]?.reason, 'approved_fallback');
});
