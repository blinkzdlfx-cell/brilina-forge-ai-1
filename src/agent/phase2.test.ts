import assert from 'node:assert/strict';
import test from 'node:test';
import { TaskBudgetLedger, BudgetExceededError } from './budgets';
import {
  assertDossierCompatibility,
  createInitialTaskDossier,
  GRAPH_VERSION,
  IncompatibleCheckpointVersionError,
  sha256Canonical,
  TASK_DOSSIER_VERSION,
} from './dossier';
import {
  checkContextWindowFit,
  getModelCapabilities,
} from '../lib/ai/capabilities';
import {
  invokeModelWithBudgetAndJournal,
  parseJsonActionEnvelope,
  parseStructuredJsonObject,
} from '../lib/ai/adapter';
import {
  InMemoryDurableRuntimeJournalStore,
  ReceiptClaimConflictError,
  StaleFencingTokenError,
} from '../lib/neon/journalStore';
import {
  ApprovalBindingError,
  applyApprovedGitHubProposal,
  createImmutableGitHubProposal,
  proposalToApprovalPayload,
  verifyApprovalBinding,
} from '../lib/github/receipts';

test('TaskDossier enforces explicit graphVersion/taskDossierVersion and rejects incompatible checkpoints', () => {
  const dossier = createInitialTaskDossier({
    taskId: '11111111-1111-1111-1111-111111111111',
    userId: 'user-1',
    objective: 'Audit router reliability',
    provider: 'gemini',
    model: 'gemini-3.1-flash-lite',
  });
  assert.equal(dossier.versions.graphVersion, GRAPH_VERSION);
  assert.equal(dossier.versions.taskDossierVersion, TASK_DOSSIER_VERSION);
  assertDossierCompatibility(dossier);

  assert.throws(
    () =>
      assertDossierCompatibility({
        ...dossier,
        versions: { ...dossier.versions, graphVersion: 1 },
      }),
    IncompatibleCheckpointVersionError,
  );
});

test('TaskBudgetLedger atomically reserves child scopes, blocks overflow, and refunds ONLY unused remainder on completion', () => {
  const ledger = new TaskBudgetLedger('task-budget-1', {
    maxCalls: 5,
    maxTokens: 1_000,
    maxParallelism: 2,
    maxDepth: 2,
  });

  const childA = ledger.reserveChildScope({
    childScopeId: 'branch-a',
    calls: 2,
    tokens: 400,
    nowMs: 1_000,
  });
  assert.equal(childA.depth, 1);

  const childB = ledger.reserveChildScope({
    childScopeId: 'branch-b',
    calls: 2,
    tokens: 400,
    nowMs: 1_000,
  });
  assert.equal(childB.depth, 1);

  // Parallelism = 2 already active -> 3rd branch rejected
  assert.throws(
    () =>
      ledger.reserveChildScope({
        childScopeId: 'branch-c',
        calls: 1,
        tokens: 100,
        nowMs: 1_000,
      }),
    BudgetExceededError,
  );

  // Spend 1 call / 150 tokens inside branch-a and complete it -> refund 1 call / 250 tokens
  const res = ledger.reserveModelCall({ scopeId: 'branch-a', estimatedTokens: 200, nowMs: 1_100 });
  ledger.settleModelCall({
    scopeId: 'branch-a',
    reservedTokens: res,
    usage: { promptTokens: 100, outputTokens: 50, thinkingTokens: 0, totalTokens: 150, source: 'reported' },
    fallbackEstimatedTokens: 200,
  });
  ledger.settleChildScope('branch-a', 'completed');

  // Reconcile expired child branch-b at expiry -> 0 used refunded in full
  const reconciled = ledger.reconcileExpired(100_000);
  assert.equal(reconciled, 1);

  const rem = ledger.getRemaining('root');
  assert.equal(rem.calls, 4);
  assert.equal(rem.tokens, 850);
});

test('Capability guard restricts native tools to verified models and blocks oversized prompts', () => {
  assert.equal(getModelCapabilities('gemini-3.1-flash-lite').supportsNativeTools, true);
  assert.equal(getModelCapabilities('llama-3.3-70b-versatile').supportsNativeTools, false);
  assert.equal(getModelCapabilities('@cf/qwen/qwen2.5-coder-32b-instruct').contextWindow, 32_768);

  const fit = checkContextWindowFit({
    model: '@cf/qwen/qwen2.5-coder-32b-instruct',
    systemInstruction: 'System',
    prompt: 'x'.repeat(200_000),
  });
  assert.equal(fit.fits, false);
});

test('Adapter parses universal JSON action envelope and records llm_calls journal & bounded retry', async () => {
  const action = parseJsonActionEnvelope('```json\n{"type":"tool_call","tool":"read_repo_file","args":{"path":"README.md"}}\n```');
  assert.deepEqual(action, {
    type: 'tool_call',
    tool: 'read_repo_file',
    args: { path: 'README.md' },
  });
  const parsedObj = parseStructuredJsonObject('Result: {"ok":true,"score":9}');
  assert.deepEqual(parsedObj, { ok: true, score: 9 });

  const journal = new InMemoryDurableRuntimeJournalStore();
  const budget = new TaskBudgetLedger('22222222-2222-2222-2222-222222222222', {
    maxAutoRetries: 1,
  });
  let attempts = 0;

  const result = await invokeModelWithBudgetAndJournal({
    taskId: '22222222-2222-2222-2222-222222222222',
    userId: 'user-1',
    stepNode: 'executePattern',
    callSequence: 1,
    provider: 'groq',
    model: 'llama-3.3-70b-versatile',
    systemInstruction: 'Return JSON',
    prompt: 'Inspect status',
    budget,
    journal,
    completeModel: async () => {
      attempts += 1;
      if (attempts === 1) {
        const transient: any = new Error('rate limit hit');
        transient.status = 429;
        throw transient;
      }
      return {
        text: '{"type":"final","output":{"status":"ok"}}',
        usage: { promptTokens: 40, outputTokens: 20, totalTokens: 60, source: 'reported' },
        credentialSource: 'byok',
      };
    },
  });

  assert.equal(attempts, 2);
  assert.equal(result.usedNativeTools, false);
  const calls = await journal.listLlmCalls('22222222-2222-2222-2222-222222222222');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].status, 'failed');
  assert.equal(calls[0].errorCode, 'quota');
  assert.equal(calls[1].status, 'succeeded');
});

test('Durable tool_receipts enforce single active lease, fencing takeover, and stale worker fencing rejection', async () => {
  const journal = new InMemoryDurableRuntimeJournalStore();
  const taskId = '33333333-3333-3333-3333-333333333333';
  const reqHash = sha256Canonical({ op: 'write-1' });

  const first = await journal.claimOrGetToolReceipt({
    taskId,
    userId: 'user-1',
    stepNode: 'applyApprovedWrite',
    toolName: 'github_apply_approved',
    requestHash: reqHash,
    leaseOwner: 'worker-a',
    leaseTtlMs: 5_000,
    nowMs: 1_000,
  });
  assert.equal(first.acquired, true);
  assert.equal(first.receipt.fencingToken, 1);

  // Active lease conflict before expiry
  await assert.rejects(
    () =>
      journal.claimOrGetToolReceipt({
        taskId,
        userId: 'user-1',
        stepNode: 'applyApprovedWrite',
        toolName: 'github_apply_approved',
        requestHash: reqHash,
        leaseOwner: 'worker-b',
        leaseTtlMs: 5_000,
        nowMs: 2_000,
      }),
    ReceiptClaimConflictError,
  );

  // Expired lease takeover bumps fencingToken
  const takeover = await journal.claimOrGetToolReceipt({
    taskId,
    userId: 'user-1',
    stepNode: 'applyApprovedWrite',
    toolName: 'github_apply_approved',
    requestHash: reqHash,
    leaseOwner: 'worker-b',
    leaseTtlMs: 5_000,
    nowMs: 10_000,
  });
  assert.equal(takeover.acquired, true);
  assert.equal(takeover.receipt.fencingToken, 2);

  // Old worker-a fencingToken = 1 is now rejected!
  await assert.rejects(
    () => journal.assertFencingToken(first.receipt.operationId, 1),
    StaleFencingTokenError,
  );
  await assert.rejects(
    () =>
      journal.updateToolReceiptOutcome({
        operationId: first.receipt.operationId,
        fencingToken: 1,
        status: 'succeeded',
        commitSha: 'deadbeef',
      }),
    StaleFencingTokenError,
  );
});

test('Immutable GitHub proposals verify exact hash binding and reconcile crash recovery without duplicate commit or PR', async () => {
  const journal = new InMemoryDurableRuntimeJournalStore();
  const taskId = '44444444-4444-4444-4444-444444444444';

  const now = Date.now();
  const proposal = createImmutableGitHubProposal({
    taskId,
    userId: 'user-1',
    repo: 'blinkzdlfx-cell/brilina-forge-ai-1',
    baseBranch: 'main',
    targetBranch: 'brilina/test-fix',
    permissionLevel: 'pull-request',
    commitMessage: 'Fix handler edge case',
    prTitle: 'Fix handler edge case',
    files: [
      {
        path: 'src/example.ts',
        operation: 'create',
        content: 'export const ok = true;\n',
      },
    ],
    nowMs: now,
  });

  await journal.saveGitHubProposal(proposal);
  const payload = proposalToApprovalPayload(proposal);
  assert.equal(payload.proposalId, proposal.proposalId);
  assert.equal(payload.proposalHash, proposal.proposalHash);
  assert.match(payload.files[0].unifiedDiff || '', /\+export const ok = true;/);

  // Wrong user or wrong hash rejected
  assert.throws(
    () =>
      verifyApprovalBinding({
        proposal,
        userId: 'other-user',
        taskId,
        expectedProposalId: proposal.proposalId,
        expectedProposalHash: proposal.proposalHash,
        nowMs: now + 100,
      }),
    ApprovalBindingError,
  );

  // Expired proposal rejected
  assert.throws(
    () =>
      verifyApprovalBinding({
        proposal,
        userId: 'user-1',
        taskId,
        expectedProposalId: proposal.proposalId,
        expectedProposalHash: proposal.proposalHash,
        nowMs: now + 48 * 60 * 60 * 1000,
      }),
    /expired/i,
  );

  // Tampered file content detected even if caller passes old hash
  assert.throws(
    () =>
      verifyApprovalBinding({
        proposal: {
          ...proposal,
          files: [{ ...proposal.files[0], content: 'export const ok = false;\n' }],
        },
        userId: 'user-1',
        taskId,
        expectedProposalId: proposal.proposalId,
        expectedProposalHash: proposal.proposalHash,
        nowMs: now + 100,
      }),
    ApprovalBindingError,
  );

  // Default branch forbidden
  assert.throws(
    () =>
      createImmutableGitHubProposal({
        taskId,
        userId: 'user-1',
        repo: 'blinkzdlfx-cell/brilina-forge-ai-1',
        baseBranch: 'main',
        targetBranch: 'main',
        permissionLevel: 'pull-request',
        commitMessage: 'Direct main commit forbidden',
        files: [{ path: 'src/a.ts', operation: 'create', content: 'x' }],
      }),
    /protected\/default branch/i,
  );

  // Crash recovery: simulate first run wrote branch commit & PR remotely before receipt updated -> reconciler finds them and writeFn is NOT called twice!
  let writeCalls = 0;
  const result = await applyApprovedGitHubProposal({
    proposal,
    userId: 'user-1',
    taskId,
    installationId: 123,
    expectedProposalId: proposal.proposalId,
    expectedProposalHash: proposal.proposalHash,
    journal,
    reconciler: {
      async inspectRemoteOperationState() {
        return {
          existingCommitSha: 'abc123456',
          existingPrUrl: 'https://github.com/blinkzdlfx-cell/brilina-forge-ai-1/pull/42',
          existingPrNumber: 42,
        };
      },
    },
    writeFn: async () => {
      writeCalls += 1;
      return { branch: 'brilina/test-fix', commitSha: 'should-not-run' };
    },
  });

  assert.equal(writeCalls, 0);
  assert.equal(result.reconciledFromRemote, true);
  assert.equal(result.commitSha, 'abc123456');
  assert.equal(result.prUrl, 'https://github.com/blinkzdlfx-cell/brilina-forge-ai-1/pull/42');
});
