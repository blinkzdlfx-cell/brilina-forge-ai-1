import assert from 'node:assert/strict';
import test from 'node:test';
import { TaskBudgetLedger } from '../../agent/budgets';
import { executeAgentPattern } from '../../agent/engines';
import {
  assertCompatibleEmbeddingSpace,
  DEFAULT_EMBEDDING_SPACE,
  EmbeddingDimensionMismatchError,
  EmbeddingSpaceMismatchError,
  generateProviderEmbeddings,
  resolveEmbeddingSpace,
} from '../ai/embeddings';
import { InMemoryDurableRuntimeJournalStore } from '../neon/journalStore';
import { InMemoryVectorAdapter } from '../storage/vectorAdapter';
import { searchKnowledgeChunks, type KnowledgeChunk } from '../vectorUtils';
import { InMemoryReindexKnowledgeStore, RagReindexManager } from './reindexer';

test('Phase 5: Embedding space enforces dimension & model match and rejects mismatches explicitly', async () => {
  const space768 = resolveEmbeddingSpace('gemini:gemini-embedding-2:v1:768');
  const space1536 = resolveEmbeddingSpace('gemini:gemini-embedding-2:v1:1536');
  const cf768 = resolveEmbeddingSpace('cloudflare:@cf/baai/bge-base-en-v1.5:v1:768');

  assert.throws(
    () =>
      assertCompatibleEmbeddingSpace({
        querySpace: space1536,
        chunkSpace: {
          provider: space768.provider,
          model: space768.model,
          modelVersion: space768.modelVersion,
          dimensions: space768.dimensions,
        },
      }),
    EmbeddingDimensionMismatchError,
  );

  // Same dims (768) but different model/provider MUST still throw EmbeddingSpaceMismatchError!
  assert.throws(
    () =>
      assertCompatibleEmbeddingSpace({
        querySpace: cf768,
        chunkSpace: {
          provider: space768.provider,
          model: space768.model,
          modelVersion: space768.modelVersion,
          dimensions: 768,
        },
      }),
    EmbeddingSpaceMismatchError,
  );

  // Provider output dimension verification
  await assert.rejects(
    () =>
      generateProviderEmbeddings({
        space: space768,
        texts: ['hello'],
        embedFn: async () => [[0.1, 0.2, 0.3]],
      }),
    EmbeddingDimensionMismatchError,
  );
});

test('Phase 5: Vector retrieval enforces user isolation, active status, and strict space check', async () => {
  const adapter = new InMemoryVectorAdapter();
  const unitVec = (len: number, val = 0.5) => Array.from({ length: len }, (_, i) => (i === 0 ? val : 0.01));

  const chunks: KnowledgeChunk[] = [
    {
      id: 'c-user-a',
      userId: 'user-a',
      docId: 'doc-a',
      title: 'Alpha Private Runbook',
      source: 'note',
      chunkIndex: 0,
      content: 'Secret deployment SOP for Alpha tenant',
      embedding: unitVec(4),
      spaceId: 'huggingface:BAAI/bge-small-en-v1.5:v1:4',
      embeddingProvider: 'huggingface',
      embeddingModel: 'BAAI/bge-small-en-v1.5',
      embeddingVersion: 'v1',
      embeddingDimensions: 4,
      isActive: true,
      createdAt: Date.now(),
    },
    {
      id: 'c-user-b',
      userId: 'user-b',
      docId: 'doc-b',
      title: 'Beta Private Runbook',
      source: 'note',
      chunkIndex: 0,
      content: 'Secret deployment SOP for Beta tenant',
      embedding: unitVec(4),
      spaceId: 'huggingface:BAAI/bge-small-en-v1.5:v1:4',
      embeddingProvider: 'huggingface',
      embeddingModel: 'BAAI/bge-small-en-v1.5',
      embeddingVersion: 'v1',
      embeddingDimensions: 4,
      isActive: true,
      createdAt: Date.now(),
    },
  ];

  await adapter.upsertChunks([chunks[0]], 'user-a');
  await adapter.upsertChunks([chunks[1]], 'user-b');

  const queryVec = unitVec(4);
  const hitsA = await adapter.querySimilar(queryVec, 5, 0.1, 'user-a', {
    provider: 'huggingface',
    model: 'BAAI/bge-small-en-v1.5',
    modelVersion: 'v1',
    dimensions: 4,
  });
  assert.equal(hitsA.length, 1);
  assert.equal(hitsA[0].title, 'Alpha Private Runbook');

  // Strict mode throws if comparing incompatible dimensions
  assert.throws(
    () =>
      searchKnowledgeChunks(unitVec(8), chunks, 4, 0.1, {
        strictSpaceCheck: true,
      }),
    EmbeddingDimensionMismatchError,
  );
});

test('Phase 5: Resumable chunked re-indexing keeps old space live during batches, validates atomic cutover, and supports rollback', async () => {
  const vec768 = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
  const initialChunks: KnowledgeChunk[] = [1, 2, 3, 4].map((idx) => ({
    id: `chunk-00${idx}`,
    userId: 'user-reindex',
    docId: `doc-${idx}`,
    title: `Doc ${idx}`,
    source: 'note',
    chunkIndex: 0,
    content: `Knowledge content part ${idx}`,
    embedding: vec768,
    spaceId: DEFAULT_EMBEDDING_SPACE.spaceId,
    embeddingProvider: DEFAULT_EMBEDDING_SPACE.provider,
    embeddingModel: DEFAULT_EMBEDDING_SPACE.model,
    embeddingVersion: DEFAULT_EMBEDDING_SPACE.modelVersion,
    embeddingDimensions: 768,
    isActive: true,
    createdAt: Date.now(),
  }));

  const store = new InMemoryReindexKnowledgeStore(initialChunks);
  const manager = new RagReindexManager(store);
  const targetSpace = resolveEmbeddingSpace('gemini:gemini-embedding-2:v1:1536');

  const job = await manager.startReindexJob({
    userId: 'user-reindex',
    targetSpace,
  });
  assert.equal(job.totalChunks, 4);

  // Batch 1 (2 of 4 chunks)
  const afterBatch1 = await manager.processBatch({
    userId: 'user-reindex',
    jobId: job.jobId,
    batchSize: 2,
    embedFn: async ({ texts, space }) =>
      texts.map(() => Array.from({ length: space.dimensions }, (_, i) => (i === 0 ? 1 : 0))),
  });
  assert.equal(afterBatch1.processedChunks, 2);

  // Old 768d space is STILL active and serving reads while Batch 2 is pending!
  const midJobHits = searchKnowledgeChunks(vec768, store.chunks, 4, 0.5, {
    filterUserId: 'user-reindex',
    querySpace: DEFAULT_EMBEDDING_SPACE,
  });
  assert.equal(midJobHits.length, 4);

  // Cannot cut over before all batches complete
  await assert.rejects(
    () => manager.commitCutover({ userId: 'user-reindex', jobId: job.jobId }),
    /Cannot cut over yet/,
  );

  // Batch 2 resumes cleanly from cursorChunkId
  const afterBatch2 = await manager.processBatch({
    userId: 'user-reindex',
    jobId: job.jobId,
    batchSize: 2,
    embedFn: async ({ texts, space }) =>
      texts.map(() => Array.from({ length: space.dimensions }, (_, i) => (i === 0 ? 1 : 0))),
  });
  assert.equal(afterBatch2.processedChunks, 4);

  // Atomic cutover flips target 1536d space active & retires 768d source space
  const completed = await manager.commitCutover({
    userId: 'user-reindex',
    jobId: job.jobId,
  });
  assert.equal(completed.status, 'completed');
  const activeSpace = await store.getActiveSpace('user-reindex');
  assert.equal(activeSpace.space.dimensions, 1536);

  const vec1536 = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));
  const newHits = searchKnowledgeChunks(vec1536, store.chunks, 4, 0.5, {
    filterUserId: 'user-reindex',
    querySpace: targetSpace,
  });
  assert.equal(newHits.length, 4);

  // Rollback restores 768d space cleanly
  const rolledBack = await manager.rollback({
    userId: 'user-reindex',
    jobId: job.jobId,
  });
  assert.equal(rolledBack.status, 'rolled_back');
  assert.equal((await store.getActiveSpace('user-reindex')).space.dimensions, 768);
});

test('Phase 5: Pattern 12 Agentic RAG reformulates weak search and Pattern 13 Memory loads scoped memories', async () => {
  let searchCount = 0;
  const ragOut = await executeAgentPattern({
    taskId: 't-rag-12',
    userId: 'user-rag-1',
    patternId: '12',
    prompt: 'How do our durable GitHub receipts prevent double PR creation?',
    gatheredContext: '',
    systemSkillGuidance: '',
    skillHashes: [],
    allowedTools: ['search_knowledge'],
    provider: 'gemini',
    model: 'gemini-3.1-flash-lite',
    permissionLevel: 'read-only',
    attempt: 1,
    callSequenceCounter: { value: 0 },
    budget: new TaskBudgetLedger('t-rag-12', { maxCalls: 6, maxTokens: 20_000 }),
    journal: new InMemoryDurableRuntimeJournalStore(),
    maxParallelism: 1,
    maxDepth: 2,
    searchKnowledge: async (q) => {
      searchCount += 1;
      if (searchCount === 1) {
        return []; // Force weak/empty first search -> single reformulation!
      }
      assert.ok(q.length > 0);
      return [
        {
          title: 'Architecture Spec — Phase 2 Receipts',
          content: 'tool_receipts uses a single active lease + fencing token + reconciler.',
          similarity: 0.91,
        },
      ];
    },
    completeModel: async ({ prompt, systemInstruction }) => {
      if (systemInstruction.includes('domain search keywords')) {
        return { text: 'github tool_receipts fencing reconciler' };
      }
      assert.ok(prompt.includes('Architecture Spec — Phase 2 Receipts'));
      return { text: 'Grounded answer citing Architecture Spec — Phase 2 Receipts.' };
    },
  });

  assert.equal(searchCount, 2);
  assert.ok(ragOut.executionResult.includes('Architecture Spec'));
  assert.ok(ragOut.decisions.some((d) => d.includes('reformulated RAG query')));

  const memOut = await executeAgentPattern({
    taskId: 't-mem-13',
    userId: 'user-mem-1',
    patternId: '13',
    prompt: 'Draft deployment steps using my preferred hosting stack',
    gatheredContext: '',
    systemSkillGuidance: '',
    skillHashes: [],
    allowedTools: [],
    provider: 'gemini',
    model: 'gemini-3.1-flash-lite',
    permissionLevel: 'read-only',
    attempt: 1,
    callSequenceCounter: { value: 0 },
    budget: new TaskBudgetLedger('t-mem-13', { maxCalls: 5, maxTokens: 20_000 }),
    journal: new InMemoryDurableRuntimeJournalStore(),
    maxParallelism: 1,
    maxDepth: 2,
    listMemories: async () => [
      { id: 'mem-1', content: 'Deploy API on Neon Functions and frontend on Cloudflare Workers.' },
    ],
    completeModel: async ({ prompt }) => {
      assert.ok(prompt.includes('Neon Functions'));
      return { text: 'Deployed steps targeting Neon Functions & Cloudflare Workers.' };
    },
  });
  assert.ok(memOut.executionResult.includes('Neon Functions'));
});
