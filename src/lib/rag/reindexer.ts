/**
 * ============================================================================
 * Brilina Forge AI — Resumable Chunked Re-Indexing & Atomic Space Cutover
 * ============================================================================
 * Safely migrates a user's knowledge chunks from one embedding space
 * (provider/model/dimensions) to another WITHOUT dropping or breaking live
 * queries on the active space until validation & cutover complete.
 * Also supports full rollback to the previous source space.
 */
import crypto from 'crypto';
import {
  DEFAULT_EMBEDDING_SPACE,
  EmbeddingDimensionMismatchError,
  generateProviderEmbeddings,
  type CustomEmbedBatchFn,
  type EmbeddingSpaceConfig,
} from '../ai/embeddings';
import type { ResolvedProviderCredentials } from '../ai/registry';
import type { KnowledgeChunk } from '../vectorUtils';

export type EmbeddingSpaceStatus = 'active' | 'indexing' | 'retired';
export type ReindexJobStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'rolled_back';

export interface UserEmbeddingSpaceRecord {
  userId: string;
  space: EmbeddingSpaceConfig;
  status: EmbeddingSpaceStatus;
  createdAt: string;
  activatedAt?: string;
}

export interface ReindexJobRecord {
  jobId: string;
  userId: string;
  sourceSpaceId: string;
  targetSpace: EmbeddingSpaceConfig;
  status: ReindexJobStatus;
  processedChunks: number;
  totalChunks: number;
  cursorChunkId: string | null;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReindexKnowledgeStore {
  listUserChunks(userId: string, spaceId?: string): Promise<KnowledgeChunk[]>;
  insertTargetChunks(userId: string, chunks: KnowledgeChunk[]): Promise<void>;
  activateTargetSpaceAtomically(params: {
    userId: string;
    sourceSpaceId: string;
    targetSpace: EmbeddingSpaceConfig;
  }): Promise<void>;
  rollbackToSourceSpace(params: {
    userId: string;
    sourceSpaceId: string;
    targetSpaceId: string;
  }): Promise<void>;
  getActiveSpace(userId: string): Promise<UserEmbeddingSpaceRecord>;
  saveSpace(record: UserEmbeddingSpaceRecord): Promise<void>;
  getJob(userId: string, jobId: string): Promise<ReindexJobRecord | null>;
  listJobs(userId: string): Promise<ReindexJobRecord[]>;
  saveJob(job: ReindexJobRecord): Promise<void>;
}

/**
 * In-memory deterministic re-index store for local preview & contract tests.
 */
export class InMemoryReindexKnowledgeStore implements ReindexKnowledgeStore {
  public chunks: KnowledgeChunk[] = [];
  private spaces = new Map<string, Map<string, UserEmbeddingSpaceRecord>>();
  private jobs = new Map<string, Map<string, ReindexJobRecord>>();

  constructor(initialChunks: KnowledgeChunk[] = []) {
    this.chunks = initialChunks.map((c) => ({
      ...c,
      isActive: c.isActive !== false,
      spaceId: c.spaceId ?? DEFAULT_EMBEDDING_SPACE.spaceId,
      embeddingProvider: c.embeddingProvider ?? DEFAULT_EMBEDDING_SPACE.provider,
      embeddingModel: c.embeddingModel ?? DEFAULT_EMBEDDING_SPACE.model,
      embeddingVersion: c.embeddingVersion ?? DEFAULT_EMBEDDING_SPACE.modelVersion,
      embeddingDimensions: c.embeddingDimensions ?? c.embedding.length,
    }));
  }

  async listUserChunks(userId: string, spaceId?: string): Promise<KnowledgeChunk[]> {
    return this.chunks.filter(
      (c) =>
        (c.userId ?? 'anonymous') === userId &&
        (!spaceId || (c.spaceId ?? DEFAULT_EMBEDDING_SPACE.spaceId) === spaceId),
    );
  }

  async insertTargetChunks(userId: string, chunks: KnowledgeChunk[]): Promise<void> {
    for (const chunk of chunks) {
      const exists = this.chunks.some(
        (existing) =>
          (existing.userId ?? 'anonymous') === userId &&
          existing.spaceId === chunk.spaceId &&
          existing.docId === chunk.docId &&
          existing.chunkIndex === chunk.chunkIndex,
      );
      if (!exists) {
        this.chunks.push({ ...chunk, userId });
      }
    }
  }

  async activateTargetSpaceAtomically(params: {
    userId: string;
    sourceSpaceId: string;
    targetSpace: EmbeddingSpaceConfig;
  }): Promise<void> {
    this.chunks = this.chunks.map((c) => {
      if ((c.userId ?? 'anonymous') !== params.userId) return c;
      if (c.spaceId === params.targetSpace.spaceId) {
        return { ...c, isActive: true };
      }
      if (c.spaceId === params.sourceSpaceId) {
        return { ...c, isActive: false };
      }
      return c;
    });

    const userSpaces = this.ensureSpaceMap(params.userId);
    const prev = userSpaces.get(params.sourceSpaceId);
    if (prev) {
      userSpaces.set(params.sourceSpaceId, { ...prev, status: 'retired' });
    }
    userSpaces.set(params.targetSpace.spaceId, {
      userId: params.userId,
      space: params.targetSpace,
      status: 'active',
      createdAt: new Date().toISOString(),
      activatedAt: new Date().toISOString(),
    });
  }

  async rollbackToSourceSpace(params: {
    userId: string;
    sourceSpaceId: string;
    targetSpaceId: string;
  }): Promise<void> {
    this.chunks = this.chunks.map((c) => {
      if ((c.userId ?? 'anonymous') !== params.userId) return c;
      if (c.spaceId === params.sourceSpaceId) {
        return { ...c, isActive: true };
      }
      if (c.spaceId === params.targetSpaceId) {
        return { ...c, isActive: false };
      }
      return c;
    });

    const userSpaces = this.ensureSpaceMap(params.userId);
    const src = userSpaces.get(params.sourceSpaceId);
    if (src) {
      userSpaces.set(params.sourceSpaceId, {
        ...src,
        status: 'active',
        activatedAt: new Date().toISOString(),
      });
    }
    const tgt = userSpaces.get(params.targetSpaceId);
    if (tgt) {
      userSpaces.set(params.targetSpaceId, { ...tgt, status: 'retired' });
    }
  }

  private ensureSpaceMap(userId: string): Map<string, UserEmbeddingSpaceRecord> {
    let map = this.spaces.get(userId);
    if (!map) {
      map = new Map<string, UserEmbeddingSpaceRecord>();
      map.set(DEFAULT_EMBEDDING_SPACE.spaceId, {
        userId,
        space: DEFAULT_EMBEDDING_SPACE,
        status: 'active',
        createdAt: new Date().toISOString(),
        activatedAt: new Date().toISOString(),
      });
      this.spaces.set(userId, map);
    }
    return map;
  }

  async getActiveSpace(userId: string): Promise<UserEmbeddingSpaceRecord> {
    const map = this.ensureSpaceMap(userId);
    for (const rec of map.values()) {
      if (rec.status === 'active') return rec;
    }
    return {
      userId,
      space: DEFAULT_EMBEDDING_SPACE,
      status: 'active',
      createdAt: new Date().toISOString(),
    };
  }

  async saveSpace(record: UserEmbeddingSpaceRecord): Promise<void> {
    const map = this.ensureSpaceMap(record.userId);
    map.set(record.space.spaceId, record);
  }

  async getJob(userId: string, jobId: string): Promise<ReindexJobRecord | null> {
    return this.jobs.get(userId)?.get(jobId) ?? null;
  }

  async listJobs(userId: string): Promise<ReindexJobRecord[]> {
    return Array.from(this.jobs.get(userId)?.values() ?? []).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
  }

  async saveJob(job: ReindexJobRecord): Promise<void> {
    let map = this.jobs.get(job.userId);
    if (!map) {
      map = new Map<string, ReindexJobRecord>();
      this.jobs.set(job.userId, map);
    }
    map.set(job.jobId, job);
  }
}

export class RagReindexManager {
  constructor(private readonly store: ReindexKnowledgeStore) {}

  async startReindexJob(params: {
    userId: string;
    targetSpace: EmbeddingSpaceConfig;
  }): Promise<ReindexJobRecord> {
    const active = await this.store.getActiveSpace(params.userId);
    const sourceChunks = await this.store.listUserChunks(
      params.userId,
      active.space.spaceId,
    );

    const now = new Date().toISOString();
    const job: ReindexJobRecord = {
      jobId: crypto.randomUUID(),
      userId: params.userId,
      sourceSpaceId: active.space.spaceId,
      targetSpace: params.targetSpace,
      status: 'running',
      processedChunks: 0,
      totalChunks: sourceChunks.length,
      cursorChunkId: null,
      createdAt: now,
      updatedAt: now,
    };

    await this.store.saveSpace({
      userId: params.userId,
      space: params.targetSpace,
      status: 'indexing',
      createdAt: now,
    });
    await this.store.saveJob(job);
    return job;
  }

  /**
   * Processes one bounded batch from `cursorChunkId` onward.
   * New chunks are inserted with `isActive: false` so active reads stay
   * completely uninterrupted on `sourceSpaceId`.
   */
  async processBatch(params: {
    userId: string;
    jobId: string;
    batchSize?: number;
    credentials?: ResolvedProviderCredentials;
    embedFn?: CustomEmbedBatchFn;
  }): Promise<ReindexJobRecord> {
    const job = await this.store.getJob(params.userId, params.jobId);
    if (!job) {
      throw new Error(`Reindex job "${params.jobId}" not found.`);
    }
    if (job.status === 'completed' || job.status === 'rolled_back') {
      return job;
    }

    const sourceChunks = (
      await this.store.listUserChunks(params.userId, job.sourceSpaceId)
    ).sort((a, b) => a.id.localeCompare(b.id));

    const startIdx = job.cursorChunkId
      ? sourceChunks.findIndex((c) => c.id === job.cursorChunkId) + 1
      : 0;
    const batch = sourceChunks.slice(startIdx, startIdx + (params.batchSize ?? 10));

    if (batch.length === 0) {
      return job;
    }

    try {
      const embedded = await generateProviderEmbeddings({
        space: job.targetSpace,
        texts: batch.map((c) => c.content),
        credentials: params.credentials,
        embedFn: params.embedFn,
      });

      const targetChunks: KnowledgeChunk[] = batch.map((orig, idx) => ({
        id: crypto.randomUUID(),
        userId: params.userId,
        docId: orig.docId,
        title: orig.title,
        source: orig.source,
        chunkIndex: orig.chunkIndex,
        content: orig.content,
        embedding: embedded.vectors[idx],
        spaceId: job.targetSpace.spaceId,
        embeddingProvider: job.targetSpace.provider,
        embeddingModel: job.targetSpace.model,
        embeddingVersion: job.targetSpace.modelVersion,
        embeddingDimensions: job.targetSpace.dimensions,
        indexVersion: job.targetSpace.indexVersion,
        isActive: false,
        createdAt: Date.now(),
      }));

      await this.store.insertTargetChunks(params.userId, targetChunks);

      const updated: ReindexJobRecord = {
        ...job,
        status: 'running',
        processedChunks: startIdx + batch.length,
        totalChunks: sourceChunks.length,
        cursorChunkId: batch[batch.length - 1].id,
        updatedAt: new Date().toISOString(),
      };
      await this.store.saveJob(updated);
      return updated;
    } catch (err) {
      const failed: ReindexJobRecord = {
        ...job,
        status: 'failed',
        errorMessage: err instanceof Error ? err.message : String(err),
        updatedAt: new Date().toISOString(),
      };
      await this.store.saveJob(failed);
      throw err;
    }
  }

  /**
   * Verifies every source chunk exists in the target space with exact target
   * dimensions before atomically flipping the active index pointer.
   */
  async commitCutover(params: {
    userId: string;
    jobId: string;
  }): Promise<ReindexJobRecord> {
    const job = await this.store.getJob(params.userId, params.jobId);
    if (!job) throw new Error(`Reindex job "${params.jobId}" not found.`);

    const sourceChunks = await this.store.listUserChunks(
      params.userId,
      job.sourceSpaceId,
    );
    const targetChunks = await this.store.listUserChunks(
      params.userId,
      job.targetSpace.spaceId,
    );

    if (targetChunks.length < sourceChunks.length) {
      throw new Error(
        `Cannot cut over yet: indexed ${targetChunks.length}/${sourceChunks.length} chunks into target space.`,
      );
    }

    for (const chunk of targetChunks) {
      if (chunk.embedding.length !== job.targetSpace.dimensions) {
        throw new EmbeddingDimensionMismatchError(
          `Target chunk "${chunk.id}" has ${chunk.embedding.length}d instead of ${job.targetSpace.dimensions}d.`,
        );
      }
    }

    await this.store.activateTargetSpaceAtomically({
      userId: params.userId,
      sourceSpaceId: job.sourceSpaceId,
      targetSpace: job.targetSpace,
    });

    const completed: ReindexJobRecord = {
      ...job,
      status: 'completed',
      processedChunks: targetChunks.length,
      totalChunks: sourceChunks.length,
      updatedAt: new Date().toISOString(),
    };
    await this.store.saveJob(completed);
    return completed;
  }

  async rollback(params: {
    userId: string;
    jobId: string;
  }): Promise<ReindexJobRecord> {
    const job = await this.store.getJob(params.userId, params.jobId);
    if (!job) throw new Error(`Reindex job "${params.jobId}" not found.`);

    await this.store.rollbackToSourceSpace({
      userId: params.userId,
      sourceSpaceId: job.sourceSpaceId,
      targetSpaceId: job.targetSpace.spaceId,
    });

    const rolledBack: ReindexJobRecord = {
      ...job,
      status: 'rolled_back',
      updatedAt: new Date().toISOString(),
    };
    await this.store.saveJob(rolledBack);
    return rolledBack;
  }
}
