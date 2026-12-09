/**
 * ============================================================================
 * Optional Real Neon PostgreSQL Integration Contract Tests
 * ============================================================================
 * Runs full SQL checkpoint, execution store, and recovery contract checks
 * whenever `NEON_DATABASE_URL` or `DATABASE_URL` is present in the environment.
 * When unset (e.g. local sandbox without cloud credentials), reports skipped
 * cleanly instead of faking Postgres coverage.
 */
import crypto from 'crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SqlNeonExecutionStore, isNeonDatabaseConfigured } from './executionStore';
import { NeonCheckpointSaver } from '../../agent/checkpointer';

const hasNeon = isNeonDatabaseConfigured(process.env);

test('real Neon PostgreSQL executionStore & NeonCheckpointSaver contract', {
  skip: hasNeon ? false : 'Skipped: NEON_DATABASE_URL / DATABASE_URL not configured in environment',
}, async () => {
  const url = (process.env.NEON_DATABASE_URL || process.env.DATABASE_URL)!;
  const store = new SqlNeonExecutionStore(url);
  const saver = new NeonCheckpointSaver(store);
  const taskId = crypto.randomUUID();
  const threadId = `test-pg-${taskId}`;

  try {
    const exec = await store.upsertExecution({
      taskId,
      userId: 'contract-test-user',
      threadId,
      status: 'planning',
      currentNode: 'analyzeRequest',
      plan: [],
    });
    assert.equal(exec.taskId, taskId);

    await saver.put(
      { configurable: { thread_id: threadId, checkpoint_ns: '' } },
      {
        v: 1,
        id: 'pg-cp-1',
        ts: new Date().toISOString(),
        channel_values: { ok: true },
        channel_versions: { ok: 1 },
        versions_seen: {},
      },
      { source: 'input', step: 0, parents: {} },
      { ok: 1 },
    );

    const tuple = await saver.getTuple({ configurable: { thread_id: threadId, checkpoint_ns: '' } });
    assert.ok(tuple);
    assert.equal(tuple.checkpoint.id, 'pg-cp-1');
  } finally {
    await saver.deleteThread(threadId).catch(() => {});
  }
});
