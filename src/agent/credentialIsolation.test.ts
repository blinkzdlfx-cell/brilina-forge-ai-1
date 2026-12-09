import assert from 'node:assert/strict';
import test from 'node:test';
import {
  executeAgentTaskPass1,
  resumeAgentTaskAfterApproval,
} from '../inngest/functions/agentTask';
import {
  DurableStorageUnavailableError,
  getNeonExecutionStore,
  InMemoryNeonExecutionStore,
  requireDurableNeonExecutionStore,
} from '../lib/neon/executionStore';
import { scanLegacyCredentialExposure } from '../lib/neon/legacyAudit';
import { redactSecrets, redactUnknown } from '../lib/redaction';
import { resolveAndVerifyTaskProviderCredentials } from '../lib/supabase/server';
import { NeonCheckpointSaver } from './checkpointer';
import { createBrilinaAgentGraph } from './graph';

const CANARY_GEMINI_KEY = 'AIzaSyTestCanarySecret9876543210XYZ';
const CANARY_GROQ_KEY = 'gsk_TestCanaryGroqSecret9876543210ABC';

test('Phase 1A: Credential isolation keeps BYOK keys out of LangGraph checkpoints, writes, logs, executions, and Inngest step returns', async () => {
  const store = new InMemoryNeonExecutionStore();
  const threadId = 'thread-canary-iso-1';
  const taskId = '11111111-1111-4111-8111-111111111111';
  const userId = 'user-canary-1';

  const execRecord = await store.upsertExecution({
    taskId,
    userId,
    threadId,
    status: 'planning',
    currentNode: 'analyzeRequest',
  });

  let resolverCalledWith: { taskId: string; userId: string; provider: string } | null = null;
  let capturedKeyInsideModelCall: string | undefined;

  const pass1Output = await executeAgentTaskPass1({
    executionId: execRecord.id,
    data: {
      taskId,
      userId,
      threadId,
      idempotencyKey: 'idem-canary-1',
      prompt: 'Propose docs/security.md and open PR',
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      githubRepo: 'blinkzdlfx-cell/brilina-forge-ai-1',
      githubBranch: 'main',
      installationId: 777001,
      permissionLevel: 'pull-request',
    },
    neonStore: store,
    resolveCredentials: async (params) => {
      resolverCalledWith = params;
      return {
        provider: params.provider,
        apiKey: CANARY_GEMINI_KEY,
        source: 'byok',
      };
    },
    graphDeps: {
      readRepoTree: async ({ repo }) => ({
        repo,
        branch: 'main',
        defaultBranch: 'main',
        files: [{ path: 'README.md', type: 'blob', size: 12 }],
      }),
      readRepoFile: async ({ path }) => ({ path, content: '# Demo', size: 6 }),
      completeModel: async ({ credentials }) => {
        capturedKeyInsideModelCall = credentials?.apiKey;
        return {
          text: JSON.stringify({
            summary: 'Prepared security doc update safely.',
            commitMessage: 'docs: add security doc',
            prTitle: 'Add docs/security.md',
            prBody: 'Security guidelines',
            files: [
              {
                path: 'docs/security.md',
                operation: 'create',
                content: '# Security\nKeys stay server-side.\n',
              },
            ],
          }),
        };
      },
    },
  });

  assert.deepEqual(resolverCalledWith, { taskId, userId, provider: 'gemini' });
  assert.equal(capturedKeyInsideModelCall, CANARY_GEMINI_KEY);
  assert.equal(pass1Output.status, 'waiting_for_approval');
  assert.equal(pass1Output.credentialSource, 'byok');

  // Pass 2 resume after approval
  const pass2Output = await resumeAgentTaskAfterApproval({
    executionId: execRecord.id,
    data: { taskId, userId, threadId },
    decision: 'approved',
    neonStore: store,
    graphDeps: {
      applyGitHubWrite: async (p) => ({
        branch: p.targetBranch,
        commitSha: 'abc12345',
        prUrl: 'https://github.com/blinkzdlfx-cell/brilina-forge-ai-1/pull/99',
      }),
    },
  });
  assert.equal(pass2Output.status, 'completed');

  // Inspect EVERY stored persistence artifact in Neon + Inngest outputs
  const checkpointer = new NeonCheckpointSaver(store);
  const checkpoints: Array<Record<string, unknown>> = [];
  for await (const cp of checkpointer.list({ configurable: { thread_id: threadId } })) {
    checkpoints.push(cp as unknown as Record<string, unknown>);
  }
  assert.ok(checkpoints.length >= 2);

  const storedExecution = await store.getExecutionByTaskId(taskId, userId);
  const storedRawCheckpoints = await store.listCheckpoints({ threadId });
  const rawWrites: unknown[] = [];
  for (const cp of storedRawCheckpoints) {
    rawWrites.push(
      ...(await store.getCheckpointWrites({
        threadId,
        checkpointNs: cp.checkpointNs,
        checkpointId: cp.checkpointId,
      })),
    );
  }

  const allSerializedOutputs = JSON.stringify({
    pass1Output,
    pass2Output,
    storedExecution,
    checkpoints,
    storedRawCheckpoints,
    rawWrites,
    logs: store.logs,
  });

  assert.equal(
    allSerializedOutputs.includes(CANARY_GEMINI_KEY),
    false,
    'Canary BYOK secret must NEVER appear anywhere in checkpoints, writes, executions, logs, or Inngest step returns',
  );

  // Confirm raw base64 checkpoint blobs do not decode to secret or any byok channel key
  for (const rawCp of storedRawCheckpoints) {
    const decoded = Buffer.from(rawCp.checkpointData, 'base64').toString('utf8');
    assert.equal(decoded.includes(CANARY_GEMINI_KEY), false);
    assert.equal(decoded.includes('"byok":'), false);
    const parsedCp = JSON.parse(decoded) as { channel_values?: Record<string, unknown> };
    assert.equal('byok' in (parsedCp.channel_values ?? {}), false);
  }

  // Confirm legacy dry-run scanner finds 0 exposures on clean Phase 1A records
  const cleanAudit = scanLegacyCredentialExposure({
    checkpoints: storedRawCheckpoints.map((c) => ({
      threadId: c.threadId,
      checkpointNs: c.checkpointNs,
      checkpointId: c.checkpointId,
      checkpointData: c.checkpointData,
      metadataData: c.metadataData,
    })),
    checkpointWrites: rawWrites as Array<{
      threadId: string;
      checkpointNs: string;
      checkpointId: string;
      taskId: string;
      idx: number;
      channel: string;
      valueData: string;
    }>,
    executions: storedExecution ? [storedExecution] : [],
    executionLogs: store.logs.map((l, idx) => ({
      id: `log-${idx}`,
      taskId: l.taskId,
      nodeName: l.nodeName,
      message: l.message,
      metadata: l.metadata,
    })),
  });
  assert.equal(cleanAudit.exposedRecordsCount, 0);
});

test('Phase 1A: Upstream provider errors echoing API keys are redacted before entering graph state, checkpoints, or logs', async () => {
  const store = new InMemoryNeonExecutionStore();
  const threadId = 'thread-canary-err-1';
  const taskId = '22222222-2222-4222-8222-222222222222';
  const userId = 'user-canary-err';

  const execRecord = await store.upsertExecution({
    taskId,
    userId,
    threadId,
    status: 'planning',
    currentNode: 'analyzeRequest',
  });

  const result = await executeAgentTaskPass1({
    executionId: execRecord.id,
    data: {
      taskId,
      userId,
      threadId,
      idempotencyKey: 'idem-canary-err',
      prompt: 'Inspect architecture',
      provider: 'groq',
      model: 'llama-3.3-70b-versatile',
      permissionLevel: 'read-only',
    },
    neonStore: store,
    resolveCredentials: async () => ({
      provider: 'groq',
      apiKey: CANARY_GROQ_KEY,
      source: 'byok',
    }),
    graphDeps: {
      completeModel: async () => {
        throw new Error(
          `Upstream error: Authorization: Bearer ${CANARY_GROQ_KEY} rejected key ${CANARY_GROQ_KEY}`,
        );
      },
    },
  });

  assert.equal(result.status, 'failed');
  assert.ok(result.lastError?.includes('[REDACTED'));

  const dump = JSON.stringify({
    result,
    execution: await store.getExecutionByTaskId(taskId, userId),
    logs: store.logs,
    checkpoints: await store.listCheckpoints({ threadId }),
  });
  assert.equal(dump.includes(CANARY_GROQ_KEY), false);
});

test('Phase 1A: resolveAndVerifyTaskProviderCredentials enforces ownership before resolving credentials', async () => {
  await assert.rejects(
    () =>
      resolveAndVerifyTaskProviderCredentials(
        {
          taskId: 'task-x',
          userId: 'attacker-user',
          provider: 'gemini',
          verifyTaskOwnership: async () => ({ userId: 'victim-user' }),
        },
        { GEMINI_API_KEY: 'AIzaSySystemKeyShouldNotResolve1234567890' },
      ),
    /Unauthorized task ownership/,
  );

  const ok = await resolveAndVerifyTaskProviderCredentials(
    {
      taskId: 'task-x',
      userId: 'owner-user',
      provider: 'gemini',
      verifyTaskOwnership: async () => ({ userId: 'owner-user' }),
    },
    { GEMINI_API_KEY: 'AIzaSySystemKeyValidCheckOnly1234567890' },
  );
  assert.equal(ok.source, 'system');
  assert.equal(ok.provider, 'gemini');
});

test('Phase 1A: NeonCheckpointSaver explicitly rejects any byok secret channel', async () => {
  const store = new InMemoryNeonExecutionStore();
  const saver = new NeonCheckpointSaver(store);

  await assert.rejects(
    () =>
      saver.put(
        { configurable: { thread_id: 't1', checkpoint_ns: '' } },
        {
          v: 1,
          id: 'cp-1',
          ts: new Date().toISOString(),
          channel_values: { byok: { apiKey: CANARY_GEMINI_KEY } },
          channel_versions: {},
          versions_seen: {},
          pending_sends: [],
        } as never,
        { source: 'input', step: 0, parents: {} },
        {},
      ),
    /byok/,
  );

  await assert.rejects(
    () =>
      saver.putWrites(
        { configurable: { thread_id: 't1', checkpoint_ns: '', checkpoint_id: 'cp-1' } },
        [['byok', { apiKey: CANARY_GEMINI_KEY }]],
        'task-1',
      ),
    /byok/,
  );
});

test('Phase 1A: Fail-closed Neon execution store throws DurableStorageUnavailableError unless explicitly opted in for tests', () => {
  assert.throws(
    () => requireDurableNeonExecutionStore({}),
    (err: unknown) => err instanceof DurableStorageUnavailableError && err.statusCode === 503,
  );
  assert.throws(
    () => getNeonExecutionStore({}),
    (err: unknown) => err instanceof DurableStorageUnavailableError && err.statusCode === 503,
  );
  const testStore = getNeonExecutionStore({}, { allowInMemoryForTest: true });
  assert.equal(testStore.isDurablePostgres, false);
});

test('Phase 1A: Dry-run legacy exposure audit finds legacy credential rows without mutating or leaking raw keys', () => {
  const encodedLegacyCheckpoint = Buffer.from(
    JSON.stringify({
      id: 'cp-legacy-1',
      channel_values: {
        taskId: 't-old',
        byok: { apiKey: 'AIzaSyLegacyLeak99887766554433221100' },
      },
    }),
    'utf8',
  ).toString('base64');

  const encodedLegacyWrite = Buffer.from(
    JSON.stringify({ apiKey: 'gsk_LegacyWriteLeak99887766554433' }),
    'utf8',
  ).toString('base64');

  const report = scanLegacyCredentialExposure({
    checkpoints: [
      {
        threadId: 'thread-old-1',
        checkpointNs: '',
        checkpointId: 'cp-legacy-1',
        checkpointData: encodedLegacyCheckpoint,
        metadataData: Buffer.from('{}').toString('base64'),
      },
    ],
    checkpointWrites: [
      {
        threadId: 'thread-old-1',
        checkpointNs: '',
        checkpointId: 'cp-legacy-1',
        taskId: 't-old',
        idx: 0,
        channel: 'byok',
        valueData: encodedLegacyWrite,
      },
    ],
    executions: [
      {
        id: 'exec-old-1',
        taskId: 't-old',
        threadId: 'thread-old-1',
        errorMessage: 'Failed using postgresql://dbadmin:SuperSecretPass99@ep-old.neon.tech/neondb',
      },
    ],
    executionLogs: [
      {
        id: 'log-old-1',
        taskId: 't-old',
        nodeName: 'executeTools',
        message: 'Retrying after Authorization: Bearer hf_LegacyToken1234567890abcdef',
      },
    ],
    userTasks: [
      {
        id: 't-old',
        errorMessage: 'Key gsk_LegacyUserTaskLeak9988776655 rejected',
      },
    ],
    taskEvents: [
      {
        id: 'evt-old-1',
        taskId: 't-old',
        message: 'Raw secret ghp_LegacyGitHubToken1234567890abcdef exposed',
      },
    ],
  });

  assert.equal(report.dryRun, true);
  assert.equal(report.exposedRecordsCount, 6);
  assert.equal(report.countsByTable.langgraph_checkpoints, 1);
  assert.equal(report.countsByTable.langgraph_checkpoint_writes, 1);
  assert.equal(report.countsByTable.agent_executions, 1);
  assert.equal(report.countsByTable.execution_logs, 1);
  assert.equal(report.countsByTable.user_tasks, 1);
  assert.equal(report.countsByTable.task_events, 1);
  assert.ok(report.recommendedActions.length >= 2);

  const reportJson = JSON.stringify(report);
  assert.equal(reportJson.includes('AIzaSyLegacyLeak99887766554433221100'), false);
  assert.equal(reportJson.includes('gsk_LegacyWriteLeak99887766554433'), false);
  assert.equal(reportJson.includes('SuperSecretPass99'), false);
  assert.equal(reportJson.includes('hf_LegacyToken1234567890abcdef'), false);
  assert.equal(reportJson.includes('gsk_LegacyUserTaskLeak9988776655'), false);
  assert.equal(reportJson.includes('ghp_LegacyGitHubToken1234567890abcdef'), false);
});

test('Phase 1A: redactSecrets and redactUnknown strip secrets while keeping safe enum fields', () => {
  const input = {
    credentialSource: 'byok',
    apiKey: 'secret-value-12345',
    nested: {
      note: `Bad URL https://generativelanguage.googleapis.com/v1beta/models?key=${CANARY_GEMINI_KEY}`,
    },
  };
  const sanitized = redactUnknown(input, [CANARY_GEMINI_KEY]);
  assert.equal(sanitized.credentialSource, 'byok');
  assert.equal(sanitized.apiKey, '[REDACTED]');
  assert.equal(sanitized.nested.note.includes(CANARY_GEMINI_KEY), false);
  assert.equal(
    redactSecrets('Bearer token_abc_1234567890').includes('token_abc_1234567890'),
    false,
  );
});

test('Phase 1A: LangGraph graph works cleanly without byok state field', async () => {
  const store = new InMemoryNeonExecutionStore();
  const checkpointer = new NeonCheckpointSaver(store);
  const graph = createBrilinaAgentGraph(checkpointer, {
    completeModel: async () => ({ text: 'Safe output', credentialSource: 'system' }),
  });
  const res = await graph.invoke(
    {
      taskId: 't-clean',
      userId: 'u-clean',
      prompt: 'Quick check',
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      permissionLevel: 'read-only',
    },
    { configurable: { thread_id: 'th-clean' } },
  );
  assert.equal(res.status, 'completed');
  assert.equal(res.credentialSource, 'system');
  assert.equal('byok' in res, false);
});
