import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chunkText,
  cosineSimilarity,
  formatRagContextBlock,
  searchKnowledgeChunks,
  type KnowledgeChunk,
} from './vectorUtils';

test('chunkText splits long documents with overlap and preserves small docs', () => {
  assert.deepEqual(chunkText('Short text.'), ['Short text.']);
  assert.deepEqual(chunkText('   '), []);

  const longDoc = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} discusses vector search and edge SSE streams.`).join('\n');
  const chunks = chunkText(longDoc, 300, 50);
  assert.ok(chunks.length >= 4);
  assert.ok(chunks.every((c) => c.length <= 300));
});

test('cosineSimilarity computes exact normalized dot product', () => {
  assert.equal(cosineSimilarity([1, 0, 0], [1, 0, 0]), 1);
  assert.equal(cosineSimilarity([1, 0, 0], [0, 1, 0]), 0);
  assert.equal(cosineSimilarity([], []), 0);
  assert.equal(cosineSimilarity([1, 2], [1, 2, 3]), 0);

  const diag = cosineSimilarity([1, 1], [1, 0]);
  assert.ok(Math.abs(diag - Math.SQRT1_2) < 1e-9);
});

test('searchKnowledgeChunks ranks hits descending above threshold', () => {
  const chunks: KnowledgeChunk[] = [
    {
      id: '1',
      docId: 'd1',
      title: 'Neon Guide',
      source: 'note',
      chunkIndex: 0,
      content: 'Neon uses HTTP fetch for serverless edge workers.',
      embedding: [0.95, 0.05, 0],
      createdAt: 100,
    },
    {
      id: '2',
      docId: 'd2',
      title: 'Cooking Notes',
      source: 'note',
      chunkIndex: 0,
      content: 'Simmer tomatoes for 20 minutes.',
      embedding: [0, 0, 1],
      createdAt: 100,
    },
    {
      id: '3',
      docId: 'd3',
      title: 'Cloudflare Workers',
      source: 'note',
      chunkIndex: 0,
      content: 'Cloudflare free tier gives 10ms CPU per request.',
      embedding: [0.7, 0.7, 0],
      createdAt: 100,
    },
  ];

  const hits = searchKnowledgeChunks([1, 0, 0], chunks, 2, 0.3);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].chunk.title, 'Neon Guide');
  assert.equal(hits[1].chunk.title, 'Cloudflare Workers');

  const block = formatRagContextBlock(hits);
  assert.ok(block.includes('[Source 1: Neon Guide'));
  assert.ok(block.includes('Neon uses HTTP fetch'));
});
