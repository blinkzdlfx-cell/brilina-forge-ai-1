import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryNeonExecutionStore } from '../lib/neon/executionStore';
import { NeonCheckpointSaver } from './checkpointer';
import { createBrilinaAgentGraph } from './graph';

test('LangGraph standalone analysis task completes and persists checkpoints into NeonCheckpointSaver', async () => {
  const store = new InMemoryNeonExecutionStore();
  const checkpointer = new NeonCheckpointSaver(store);
  const graph = createBrilinaAgentGraph(checkpointer, {
    completeModel: async () => ({
      text: '## Analysis\n- Verified architecture boundaries cleanly.',
    }),
  });

  const threadId = 'thread-analysis-1';
  const result = await graph.invoke(
    {
      taskId: 'task-analysis-1',
      userId: 'user-1',
      prompt: 'Audit edge CPU budget across Neon and Cloudflare.',
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      permissionLevel: 'read-only',
    },
    { configurable: { thread_id: threadId } },
  );

  assert.equal(result.status, 'completed');
  assert.equal(result.approvalRequired, false);
  assert.ok(result.finalOutput.includes('Verified architecture boundaries'));
  assert.equal(result.plan.length, 4);

  const savedTuple = await checkpointer.getTuple({
    configurable: { thread_id: threadId },
  });
  assert.ok(savedTuple, 'Checkpoint tuple must be persisted in Neon store');
  assert.equal(savedTuple?.checkpoint.id.length > 0, true);
});

test('LangGraph pull-request workflow pauses for human approval, preserves checkpoint across pause, and applies PR once approved', async () => {
  const store = new InMemoryNeonExecutionStore();
  const checkpointer = new NeonCheckpointSaver(store);

  let writeCalls = 0;
  const graph = createBrilinaAgentGraph(checkpointer, {
    readRepoTree: async ({ repo, branch }) => ({
      repo,
      branch: branch || 'main',
      defaultBranch: 'main',
      files: [{ path: 'README.md', type: 'blob', size: 120 }],
    }),
    readRepoFile: async ({ path }) => ({
      path,
      content: '# Existing Repo\n',
      size: 16,
    }),
    completeModel: async () => ({
      text: JSON.stringify({
        summary: 'Added CI documentation file safely.',
        commitMessage: 'docs: add agent verification checklist',
        prTitle: 'Add agent verification checklist',
        prBody: 'Adds docs/checklist.md on a safe branch.',
        files: [
          {
            path: 'docs/checklist.md',
            operation: 'create',
            content: '# Checklist\n- Tested with node:test\n',
          },
        ],
      }),
    }),
    applyGitHubWrite: async (params) => {
      writeCalls += 1;
      assert.equal(params.targetBranch, 'brilina/task-task-pr-');
      assert.equal(params.baseBranch, 'main');
      assert.equal(params.files[0]?.path, 'docs/checklist.md');
      return {
        branch: params.targetBranch,
        commitSha: 'deadbeef1234567890',
        prUrl: 'https://github.com/blinkzdlfx-cell/brilina-forge-ai-1/pull/7',
      };
    },
  });

  const threadId = 'thread-pr-approval-1';

  // Pass 1: Must pause at waiting_for_approval without executing any GitHub write
  const paused = await graph.invoke(
    {
      taskId: 'task-pr-123456',
      userId: 'user-1',
      prompt: 'Create docs/checklist.md and open a PR.',
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      githubRepo: 'blinkzdlfx-cell/brilina-forge-ai-1',
      githubBranch: 'main',
      installationId: 555001,
      permissionLevel: 'pull-request',
    },
    { configurable: { thread_id: threadId } },
  );

  assert.equal(paused.status, 'waiting_for_approval');
  assert.equal(paused.approvalRequired, true);
  assert.equal(writeCalls, 0);
  assert.ok(paused.approvalPayload);
  assert.equal(paused.approvalPayload?.targetBranch, 'brilina/task-task-pr-');

  // Pass 2: Resume exact same thread_id after human approval
  const completed = await graph.invoke(
    { approved: true },
    { configurable: { thread_id: threadId } },
  );

  assert.equal(completed.status, 'completed');
  assert.equal(completed.approvalRequired, false);
  assert.equal(writeCalls, 1);
  assert.equal(
    completed.githubPrUrl,
    'https://github.com/blinkzdlfx-cell/brilina-forge-ai-1/pull/7',
  );
  assert.ok(completed.finalOutput.includes('GitHub Write Applied'));
});

test('LangGraph pull-request workflow aborts safely when user rejects approval', async () => {
  const store = new InMemoryNeonExecutionStore();
  const checkpointer = new NeonCheckpointSaver(store);
  let writeCalls = 0;

  const graph = createBrilinaAgentGraph(checkpointer, {
    readRepoTree: async ({ repo }) => ({
      repo,
      branch: 'main',
      defaultBranch: 'main',
      files: [{ path: 'README.md', type: 'blob', size: 10 }],
    }),
    readRepoFile: async ({ path }) => ({ path, content: '# Demo', size: 6 }),
    completeModel: async () => ({
      text: JSON.stringify({
        summary: 'Proposed fix',
        commitMessage: 'fix: sample',
        files: [{ path: 'src/sample.ts', operation: 'create', content: 'export const x = 1;' }],
      }),
    }),
    applyGitHubWrite: async () => {
      writeCalls += 1;
      return { branch: 'b', commitSha: 'c' };
    },
  });

  const threadId = 'thread-reject-1';
  const paused = await graph.invoke(
    {
      taskId: 'task-reject-1',
      userId: 'user-1',
      prompt: 'Create src/sample.ts',
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      githubRepo: 'blinkzdlfx-cell/brilina-forge-ai-1',
      githubBranch: 'main',
      installationId: 555001,
      permissionLevel: 'branch-commit',
    },
    { configurable: { thread_id: threadId } },
  );
  assert.equal(paused.status, 'waiting_for_approval');

  const cancelled = await graph.invoke(
    { rejected: true },
    { configurable: { thread_id: threadId } },
  );
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(writeCalls, 0);
  assert.ok(cancelled.finalOutput.includes('rejected by user'));
});

test('LangGraph recovers cleanly after transient tool error via handleErrorRecovery', async () => {
  const store = new InMemoryNeonExecutionStore();
  const checkpointer = new NeonCheckpointSaver(store);
  let attempts = 0;

  const graph = createBrilinaAgentGraph(checkpointer, {
    completeModel: async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('Transient rate limit');
      }
      return { text: 'Recovered successfully on attempt 2.' };
    },
  });

  const result = await graph.invoke(
    {
      taskId: 'task-retry-1',
      userId: 'user-1',
      prompt: 'Analyze system resilience.',
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      permissionLevel: 'read-only',
    },
    { configurable: { thread_id: 'thread-retry-1' } },
  );

  assert.equal(attempts, 2);
  assert.equal(result.retryCount, 1);
  assert.equal(result.status, 'completed');
  assert.ok(result.finalOutput.includes('Recovered successfully'));
});
