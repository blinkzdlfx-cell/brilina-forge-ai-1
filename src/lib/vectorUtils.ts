/**
 * Pure vector math, document chunking, and semantic search helpers for
 * Brilina Forge AI.
 *
 * Enforces:
 * - Same-space & same-dimension matching (never mixes embedding models/dims)
 * - Active space & userId scoping
 * - Minimal CPU overhead for Cloudflare Workers / Supabase Edge / Neon
 */
import {
  assertCompatibleEmbeddingSpace,
  DEFAULT_EMBEDDING_SPACE,
  EmbeddingDimensionMismatchError,
  type EmbeddingSpaceConfig,
} from './ai/embeddings';

export interface KnowledgeChunk {
  id: string;
  userId?: string;
  docId: string;
  title: string;
  source: 'upload' | 'note' | 'url' | 'drive' | 'github';
  chunkIndex: number;
  content: string;
  embedding: number[];
  spaceId?: string;
  embeddingProvider?: string;
  embeddingModel?: string;
  embeddingVersion?: string;
  embeddingDimensions?: number;
  indexVersion?: number;
  isActive?: boolean;
  createdAt: number;
}

export interface VectorSearchHit {
  chunk: KnowledgeChunk;
  score: number;
}

export interface SearchKnowledgeOptions {
  querySpace?: Pick<
    EmbeddingSpaceConfig,
    'provider' | 'model' | 'modelVersion' | 'dimensions'
  >;
  filterUserId?: string;
  /** When true, throws explicitly if a stored chunk has mismatched model/dimensions */
  strictSpaceCheck?: boolean;
}

/**
 * Splits a document into overlapping character windows aligned on word/newline
 * boundaries for clean RAG retrieval without blowing embedding token limits.
 */
export function chunkText(
  text: string,
  maxChunkChars: number = 900,
  overlapChars: number = 140,
): string[] {
  const cleaned = text.replace(/\r\n/g, '\n').trim();
  if (!cleaned) return [];
  if (cleaned.length <= maxChunkChars) return [cleaned];

  const chunks: string[] = [];
  let start = 0;

  while (start < cleaned.length) {
    let end = Math.min(start + maxChunkChars, cleaned.length);
    if (end < cleaned.length) {
      const lastNewline = cleaned.lastIndexOf('\n', end);
      const lastSpace = cleaned.lastIndexOf(' ', end);
      const splitPoint = Math.max(lastNewline, lastSpace);
      if (splitPoint > start + Math.floor(maxChunkChars * 0.5)) {
        end = splitPoint;
      }
    }

    const slice = cleaned.slice(start, end).trim();
    if (slice) {
      chunks.push(slice);
    }

    if (end >= cleaned.length) break;
    start = Math.max(end - overlapChars, start + 1);
  }

  return chunks;
}

/**
 * Computes cosine similarity in [-1, 1] between two equal-length vectors.
 * Returns 0 if vectors are empty, mismatched, or zero-magnitude.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }

  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return dot / denom;
}

/**
 * Ranks knowledge chunks against a query embedding using cosine similarity,
 * enforcing user scoping, `isActive !== false`, and identical model/dimension spaces.
 */
export function searchKnowledgeChunks(
  queryEmbedding: number[],
  chunks: KnowledgeChunk[],
  topK: number = 4,
  minScore: number = 0.25,
  options: SearchKnowledgeOptions = {},
): VectorSearchHit[] {
  if (queryEmbedding.length === 0 || chunks.length === 0) return [];

  const querySpace = options.querySpace;
  const scored: VectorSearchHit[] = [];

  for (const chunk of chunks) {
    if (chunk.isActive === false) continue;
    if (
      options.filterUserId &&
      chunk.userId &&
      chunk.userId !== options.filterUserId
    ) {
      continue;
    }

    if (chunk.embedding.length !== queryEmbedding.length) {
      if (options.strictSpaceCheck) {
        throw new EmbeddingDimensionMismatchError(
          `Dimension mismatch comparing ${queryEmbedding.length}d query vector against ${chunk.embedding.length}d chunk "${chunk.id}".`,
        );
      }
      continue;
    }

    if (querySpace) {
      const chunkSpace = {
        provider: chunk.embeddingProvider ?? DEFAULT_EMBEDDING_SPACE.provider,
        model: chunk.embeddingModel ?? DEFAULT_EMBEDDING_SPACE.model,
        modelVersion: chunk.embeddingVersion ?? DEFAULT_EMBEDDING_SPACE.modelVersion,
        dimensions: chunk.embeddingDimensions ?? chunk.embedding.length,
      };
      if (options.strictSpaceCheck) {
        assertCompatibleEmbeddingSpace({ querySpace, chunkSpace });
      } else {
        try {
          assertCompatibleEmbeddingSpace({ querySpace, chunkSpace });
        } catch {
          continue;
        }
      }
    }

    const score = cosineSimilarity(queryEmbedding, chunk.embedding);
    if (score >= minScore) {
      scored.push({ chunk, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}

/**
 * Formats retrieved vector search hits into a grounded context block
 * injected into the user turn when Knowledge RAG is active.
 */
export function formatRagContextBlock(hits: VectorSearchHit[]): string {
  if (hits.length === 0) return '';
  const sections = hits.map(
    (hit, idx) =>
      `[Source ${idx + 1}: ${hit.chunk.title} (similarity ${(hit.score * 100).toFixed(1)}%)]\n${hit.chunk.content}`,
  );
  return [
    'Use the retrieved knowledge base excerpts below when relevant, and cite source titles naturally:',
    ...sections,
  ].join('\n\n');
}
