/**
 * ============================================================================
 * Brilina Forge AI — Provider-Neutral Embeddings Abstraction
 * ============================================================================
 * Enforces explicit `(provider, model, modelVersion, dimensions)` metadata on
 * every embedding operation and prevents mixing vectors produced by different
 * models or dimensions.
 */
import {
  createServerGeminiClient,
  generateGeminiEmbeddings,
} from './providers';
import type { ResolvedProviderCredentials } from './registry';

export type EmbeddingProviderId = 'gemini' | 'cloudflare' | 'huggingface';

export interface EmbeddingSpaceConfig {
  spaceId: string;
  provider: EmbeddingProviderId;
  model: string;
  modelVersion: string;
  dimensions: number;
  indexVersion: number;
  label: string;
}

export class EmbeddingDimensionMismatchError extends Error {
  readonly code = 'embedding_dimension_mismatch';
  constructor(message: string) {
    super(message);
    this.name = 'EmbeddingDimensionMismatchError';
  }
}

export class EmbeddingSpaceMismatchError extends Error {
  readonly code = 'embedding_space_mismatch';
  constructor(message: string) {
    super(message);
    this.name = 'EmbeddingSpaceMismatchError';
  }
}

export function buildEmbeddingSpaceId(params: {
  provider: EmbeddingProviderId;
  model: string;
  modelVersion: string;
  dimensions: number;
}): string {
  return `${params.provider}:${params.model}:${params.modelVersion}:${params.dimensions}`;
}

export const SUPPORTED_EMBEDDING_SPACES: readonly EmbeddingSpaceConfig[] = [
  {
    spaceId: 'gemini:gemini-embedding-2:v1:768',
    provider: 'gemini',
    model: 'gemini-embedding-2',
    modelVersion: 'v1',
    dimensions: 768,
    indexVersion: 1,
    label: 'Gemini Embedding 2 (768d — HNSW primary)',
  },
  {
    spaceId: 'gemini:gemini-embedding-2:v1:1536',
    provider: 'gemini',
    model: 'gemini-embedding-2',
    modelVersion: 'v1',
    dimensions: 1536,
    indexVersion: 2,
    label: 'Gemini Embedding 2 High-Res (1536d — alternate space)',
  },
  {
    spaceId: 'cloudflare:@cf/baai/bge-base-en-v1.5:v1:768',
    provider: 'cloudflare',
    model: '@cf/baai/bge-base-en-v1.5',
    modelVersion: 'v1',
    dimensions: 768,
    indexVersion: 1,
    label: 'Cloudflare BGE Base EN v1.5 (768d)',
  },
  {
    spaceId: 'huggingface:BAAI/bge-small-en-v1.5:v1:384',
    provider: 'huggingface',
    model: 'BAAI/bge-small-en-v1.5',
    modelVersion: 'v1',
    dimensions: 384,
    indexVersion: 1,
    label: 'Hugging Face BGE Small EN v1.5 (384d)',
  },
] as const;

export const DEFAULT_EMBEDDING_SPACE: EmbeddingSpaceConfig =
  SUPPORTED_EMBEDDING_SPACES[0];

export function resolveEmbeddingSpace(
  spaceIdOrModel?: string | null,
): EmbeddingSpaceConfig {
  if (!spaceIdOrModel?.trim()) return DEFAULT_EMBEDDING_SPACE;
  const cleaned = spaceIdOrModel.trim();
  const exact = SUPPORTED_EMBEDDING_SPACES.find(
    (s) => s.spaceId === cleaned || s.model === cleaned,
  );
  if (!exact) {
    throw new EmbeddingSpaceMismatchError(
      `Unsupported embedding space or model "${cleaned}". Register an explicit EmbeddingSpaceConfig first.`,
    );
  }
  return exact;
}

export function assertCompatibleEmbeddingSpace(params: {
  querySpace: Pick<
    EmbeddingSpaceConfig,
    'provider' | 'model' | 'modelVersion' | 'dimensions'
  >;
  chunkSpace: {
    provider?: string;
    model?: string;
    modelVersion?: string;
    dimensions?: number;
  };
}): void {
  const chunkProvider = params.chunkSpace.provider ?? 'gemini';
  const chunkModel = params.chunkSpace.model ?? 'gemini-embedding-2';
  const chunkVersion = params.chunkSpace.modelVersion ?? 'v1';
  const chunkDims = params.chunkSpace.dimensions ?? 768;

  if (chunkDims !== params.querySpace.dimensions) {
    throw new EmbeddingDimensionMismatchError(
      `Dimension mismatch: query uses ${params.querySpace.dimensions}d (${params.querySpace.model}) but chunk has ${chunkDims}d (${chunkModel}). Re-index into matching embedding space.`,
    );
  }
  if (
    chunkProvider !== params.querySpace.provider ||
    chunkModel !== params.querySpace.model ||
    chunkVersion !== params.querySpace.modelVersion
  ) {
    throw new EmbeddingSpaceMismatchError(
      `Embedding space mismatch: query uses ${params.querySpace.provider}/${params.querySpace.model}@${params.querySpace.modelVersion} whereas chunk uses ${chunkProvider}/${chunkModel}@${chunkVersion}. Cross-model vector search is forbidden.`,
    );
  }
}

export interface EmbeddingGenerationResult {
  vectors: number[][];
  provider: EmbeddingProviderId;
  model: string;
  modelVersion: string;
  dimensions: number;
  spaceId: string;
}

export type CustomEmbedBatchFn = (params: {
  space: EmbeddingSpaceConfig;
  texts: string[];
  credentials?: ResolvedProviderCredentials;
}) => Promise<number[][]>;

export async function generateProviderEmbeddings(params: {
  space?: EmbeddingSpaceConfig;
  texts: string[];
  credentials?: ResolvedProviderCredentials;
  embedFn?: CustomEmbedBatchFn;
}): Promise<EmbeddingGenerationResult> {
  const space = params.space ?? DEFAULT_EMBEDDING_SPACE;
  if (params.texts.length === 0) {
    return {
      vectors: [],
      provider: space.provider,
      model: space.model,
      modelVersion: space.modelVersion,
      dimensions: space.dimensions,
      spaceId: space.spaceId,
    };
  }

  let vectors: number[][];
  if (params.embedFn) {
    vectors = await params.embedFn({
      space,
      texts: params.texts,
      credentials: params.credentials,
    });
  } else if (space.provider === 'gemini') {
    const key = params.credentials?.apiKey?.trim();
    if (!key) {
      throw new Error('Gemini API key is required for Gemini embeddings.');
    }
    const ai = createServerGeminiClient(key);
    vectors = await generateGeminiEmbeddings(
      ai,
      params.texts,
      space.model,
      space.dimensions,
    );
  } else if (space.provider === 'cloudflare') {
    const key = params.credentials?.apiKey?.trim();
    const accountId = params.credentials?.accountId?.trim();
    if (!key || !accountId) {
      throw new Error(
        'Cloudflare Workers AI token and Account ID are required for Cloudflare embeddings.',
      );
    }
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${space.model}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: params.texts }),
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!res.ok) {
      throw new Error(`Cloudflare embeddings error (${res.status}).`);
    }
    const body = (await res.json()) as {
      result?: { data?: number[][] };
    };
    vectors = Array.isArray(body?.result?.data) ? body.result.data : [];
  } else {
    const key = params.credentials?.apiKey?.trim();
    if (!key) {
      throw new Error('Hugging Face API token is required for HF embeddings.');
    }
    const res = await fetch(
      `https://router.huggingface.co/hf-inference/models/${space.model}/pipeline/feature-extraction`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ inputs: params.texts }),
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!res.ok) {
      throw new Error(`Hugging Face embeddings error (${res.status}).`);
    }
    const raw = (await res.json()) as number[][] | number[];
    vectors = Array.isArray(raw[0])
      ? (raw as number[][])
      : [raw as number[]];
  }

  for (let i = 0; i < vectors.length; i += 1) {
    const vec = vectors[i];
    if (!Array.isArray(vec) || vec.length !== space.dimensions) {
      throw new EmbeddingDimensionMismatchError(
        `Provider returned vector #${i} with ${Array.isArray(vec) ? vec.length : 0} dimensions, expected ${space.dimensions} for ${space.spaceId}.`,
      );
    }
  }

  return {
    vectors,
    provider: space.provider,
    model: space.model,
    modelVersion: space.modelVersion,
    dimensions: space.dimensions,
    spaceId: space.spaceId,
  };
}
