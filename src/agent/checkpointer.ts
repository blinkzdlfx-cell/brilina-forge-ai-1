/**
 * ============================================================================
 * Brilina Forge AI — Neon PostgreSQL LangGraph BaseCheckpointSaver
 * ============================================================================
 * Persists LangGraph.js graph superstep state (`Checkpoint`, `CheckpointMetadata`,
 * and `PendingWrite` tuples) into Neon PostgreSQL (`langgraph_checkpoints` and
 * `langgraph_checkpoint_writes`) via `NeonExecutionStore`.
 */
import type { RunnableConfig } from '@langchain/core/runnables';
import {
  BaseCheckpointSaver,
  type ChannelVersions,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointPendingWrite,
  type CheckpointTuple,
  compareWritesSortKeys,
  type PendingWrite,
  WRITES_IDX_MAP,
  writesSortKey,
} from '@langchain/langgraph-checkpoint';
import type { NeonExecutionStore } from '../lib/neon/executionStore';

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function base64ToBytes(encoded: string): Uint8Array {
  return new Uint8Array(Buffer.from(encoded, 'base64'));
}

export class NeonCheckpointSaver extends BaseCheckpointSaver {
  constructor(private readonly store: NeonExecutionStore) {
    super();
  }

  async getTuple(
    config: RunnableConfig,
  ): Promise<CheckpointTuple | undefined> {
    const threadId = config.configurable?.thread_id as string | undefined;
    if (!threadId) return undefined;

    const checkpointNs = String(config.configurable?.checkpoint_ns ?? '');
    const checkpointId = config.configurable?.checkpoint_id as
      | string
      | undefined;

    const row = await this.store.getCheckpoint({
      threadId,
      checkpointNs,
      checkpointId,
    });
    if (!row) return undefined;

    const checkpoint = (await this.serde.loadsTyped(
      row.checkpointType,
      base64ToBytes(row.checkpointData),
    )) as Checkpoint;

    const metadata = (await this.serde.loadsTyped(
      row.metadataType,
      base64ToBytes(row.metadataData),
    )) as CheckpointMetadata;

    const rawWrites = await this.store.getCheckpointWrites({
      threadId: row.threadId,
      checkpointNs: row.checkpointNs,
      checkpointId: row.checkpointId,
    });

    rawWrites.sort((a, b) =>
      compareWritesSortKeys(
        writesSortKey(a.taskPath, a.taskId, a.idx),
        writesSortKey(b.taskPath, b.taskId, b.idx),
      ),
    );

    const pendingWrites: CheckpointPendingWrite[] = [];
    for (const w of rawWrites) {
      const val = await this.serde.loadsTyped(
        w.valueType,
        base64ToBytes(w.valueData),
      );
      pendingWrites.push([w.taskId, w.channel, val]);
    }

    return {
      config: {
        configurable: {
          thread_id: row.threadId,
          checkpoint_ns: row.checkpointNs,
          checkpoint_id: row.checkpointId,
        },
      },
      checkpoint,
      metadata,
      ...(row.parentCheckpointId
        ? {
            parentConfig: {
              configurable: {
                thread_id: row.threadId,
                checkpoint_ns: row.checkpointNs,
                checkpoint_id: row.parentCheckpointId,
              },
            },
          }
        : {}),
      pendingWrites,
    };
  }

  async *list(
    config: RunnableConfig,
    options?: CheckpointListOptions,
  ): AsyncGenerator<CheckpointTuple> {
    const threadId = config.configurable?.thread_id as string | undefined;
    if (!threadId) return;

    const checkpointNs =
      config.configurable?.checkpoint_ns !== undefined
        ? String(config.configurable.checkpoint_ns)
        : undefined;
    const beforeCheckpointId = options?.before?.configurable?.checkpoint_id as
      | string
      | undefined;

    const rows = await this.store.listCheckpoints({
      threadId,
      checkpointNs,
      beforeCheckpointId,
      limit: options?.limit ?? 20,
    });

    for (const row of rows) {
      const checkpoint = (await this.serde.loadsTyped(
        row.checkpointType,
        base64ToBytes(row.checkpointData),
      )) as Checkpoint;
      const metadata = (await this.serde.loadsTyped(
        row.metadataType,
        base64ToBytes(row.metadataData),
      )) as CheckpointMetadata;

      if (options?.filter) {
        const metaObj = metadata as Record<string, unknown>;
        const matches = Object.entries(options.filter).every(
          ([k, v]) => metaObj[k] === v,
        );
        if (!matches) continue;
      }

      const rawWrites = await this.store.getCheckpointWrites({
        threadId: row.threadId,
        checkpointNs: row.checkpointNs,
        checkpointId: row.checkpointId,
      });
      rawWrites.sort((a, b) =>
        compareWritesSortKeys(
          writesSortKey(a.taskPath, a.taskId, a.idx),
          writesSortKey(b.taskPath, b.taskId, b.idx),
        ),
      );

      const pendingWrites: CheckpointPendingWrite[] = [];
      for (const w of rawWrites) {
        const val = await this.serde.loadsTyped(
          w.valueType,
          base64ToBytes(w.valueData),
        );
        pendingWrites.push([w.taskId, w.channel, val]);
      }

      yield {
        config: {
          configurable: {
            thread_id: row.threadId,
            checkpoint_ns: row.checkpointNs,
            checkpoint_id: row.checkpointId,
          },
        },
        checkpoint,
        metadata,
        ...(row.parentCheckpointId
          ? {
              parentConfig: {
                configurable: {
                  thread_id: row.threadId,
                  checkpoint_ns: row.checkpointNs,
                  checkpoint_id: row.parentCheckpointId,
                },
              },
            }
          : {}),
        pendingWrites,
      };
    }
  }

  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    _newVersions: ChannelVersions,
  ): Promise<RunnableConfig> {
    const threadId = config.configurable?.thread_id as string | undefined;
    if (!threadId) {
      throw new Error('NeonCheckpointSaver.put requires configurable.thread_id.');
    }
    const checkpointNs = String(config.configurable?.checkpoint_ns ?? '');
    const parentCheckpointId =
      (config.configurable?.checkpoint_id as string | undefined) ?? null;

    const channels = (checkpoint as unknown as { channel_values?: Record<string, unknown> })
      .channel_values;
    if (channels && 'byok' in channels && channels.byok != null) {
      throw new Error(
        'Security policy violation: raw credential channel "byok" must never be checkpointed.',
      );
    }

    const [checkpointType, checkpointBytes] =
      await this.serde.dumpsTyped(checkpoint);
    const [metadataType, metadataBytes] =
      await this.serde.dumpsTyped(metadata);

    await this.store.putCheckpoint({
      threadId,
      checkpointNs,
      checkpointId: checkpoint.id,
      parentCheckpointId,
      checkpointType,
      checkpointData: bytesToBase64(checkpointBytes),
      metadataType,
      metadataData: bytesToBase64(metadataBytes),
    });

    return {
      configurable: {
        thread_id: threadId,
        checkpoint_ns: checkpointNs,
        checkpoint_id: checkpoint.id,
      },
    };
  }

  async putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string,
    taskPath: string = '',
  ): Promise<void> {
    const threadId = config.configurable?.thread_id as string | undefined;
    const checkpointId = config.configurable?.checkpoint_id as
      | string
      | undefined;
    if (!threadId || !checkpointId) return;

    const checkpointNs = String(config.configurable?.checkpoint_ns ?? '');
    const rows = [];

    for (let i = 0; i < writes.length; i += 1) {
      const [channel, value] = writes[i];
      if (channel === 'byok') {
        throw new Error(
          'Security policy violation: raw credential channel "byok" cannot be written to checkpoint writes.',
        );
      }
      const idx =
        channel in WRITES_IDX_MAP ? WRITES_IDX_MAP[channel] : i;
      const [valueType, valueBytes] = await this.serde.dumpsTyped(value);
      rows.push({
        threadId,
        checkpointNs,
        checkpointId,
        taskId,
        idx,
        taskPath,
        channel,
        valueType,
        valueData: bytesToBase64(valueBytes),
      });
    }

    if (rows.length > 0) {
      await this.store.putCheckpointWrites(rows);
    }
  }

  async deleteThread(threadId: string): Promise<void> {
    await this.store.deleteThreadCheckpoints(threadId);
  }
}
