import test from 'node:test';
import assert from 'node:assert/strict';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { Checkpoint, CheckpointMetadata } from '@langchain/langgraph-checkpoint';
import { InMemoryNeonExecutionStore } from '../lib/neon/executionStore';
import { NeonCheckpointSaver } from './checkpointer';

function makeCheckpoint(id: string, stepValue: number): Checkpoint {
  return {
    v: 1,
    id,
    ts: new Date().toISOString(),
    channel_values: { stepValue },
    channel_versions: { stepValue: stepValue },
    versions_seen: {},
  };
}

test('NeonCheckpointSaver contract: put, getTuple, putWrites, list pagination/filter, deleteThread', async () => {
  const store = new InMemoryNeonExecutionStore();
  const saver = new NeonCheckpointSaver(store);

  const threadConfig: RunnableConfig = {
    configurable: { thread_id: 'thread-contract-1', checkpoint_ns: '' },
  };

  const cp1 = makeCheckpoint('0001-cp', 1);
  const meta1: CheckpointMetadata = { source: 'input', step: 0, parents: {} };
  const cfg1 = await saver.put(threadConfig, cp1, meta1, { stepValue: 1 });

  await saver.putWrites(
    cfg1,
    [
      ['__interrupt__', { reason: 'approval' }],
      ['stepValue', 42],
    ],
    'task-write-1',
    'root/0',
  );

  // Upsert same write idx cleanly updates value rather than duplicating rows
  await saver.putWrites(
    cfg1,
    [
      ['__interrupt__', { reason: 'approval-updated' }],
      ['stepValue', 43],
    ],
    'task-write-1',
    'root/0',
  );

  const cp2 = makeCheckpoint('0002-cp', 2);
  const meta2: CheckpointMetadata = { source: 'loop', step: 1, parents: {} };
  const cfg2 = await saver.put(cfg1, cp2, meta2, { stepValue: 2 });

  const latest = await saver.getTuple(threadConfig);
  assert.ok(latest);
  assert.equal(latest.checkpoint.id, '0002-cp');
  assert.equal(latest.parentConfig?.configurable?.checkpoint_id, '0001-cp');

  const first = await saver.getTuple(cfg1);
  assert.ok(first);
  assert.equal(first.checkpoint.id, '0001-cp');
  assert.equal(first.pendingWrites?.length, 2);
  assert.deepEqual(first.pendingWrites?.[0]?.[2], { reason: 'approval-updated' });

  const allItems: string[] = [];
  for await (const item of saver.list(threadConfig, { limit: 10 })) {
    allItems.push(item.checkpoint.id);
  }
  assert.deepEqual(allItems, ['0002-cp', '0001-cp']);

  const filtered: string[] = [];
  for await (const item of saver.list(threadConfig, { filter: { source: 'input' } })) {
    filtered.push(item.checkpoint.id);
  }
  assert.deepEqual(filtered, ['0001-cp']);

  const beforeItems: string[] = [];
  for await (const item of saver.list(threadConfig, { before: cfg2 })) {
    beforeItems.push(item.checkpoint.id);
  }
  assert.deepEqual(beforeItems, ['0001-cp']);

  await saver.deleteThread('thread-contract-1');
  assert.equal(await saver.getTuple(threadConfig), undefined);
});
