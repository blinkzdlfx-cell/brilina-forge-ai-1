/**
 * ============================================================================
 * Brilina Forge AI — Portable Vector & Workspace Storage Adapter
 * ============================================================================
 * Supports switching seamlessly between:
 *   1. "neon"     -> Neon Serverless HTTP SQL API (zero TCP pooling, <2ms worker CPU)
 *   2. "supabase" -> Supabase PostgREST + pgvector `match_knowledge_chunks` RPC
 *   3. "local"    -> In-memory / browser IndexedDB/localStorage fallback
 *
 * ZERO HARDCODED SECRETS:
 * All URLs and keys are passed via runtime `AdapterEnv` (from `process.env` in
 * Node/Express or `env` bindings in Cloudflare Workers / Supabase Edge Functions).
 */

import {
  DEFAULT_EMBEDDING_SPACE,
  type EmbeddingSpaceConfig,
} from '../ai/embeddings';
import type { AIModelId, AIProviderId, Conversation, Message } from '../types';
import {
  cosineSimilarity,
  searchKnowledgeChunks,
  type KnowledgeChunk,
} from '../vectorUtils';

export type DbProvider = 'local' | 'neon' | 'supabase';

export interface AdapterEnv {
  DB_PROVIDER?: string;
  NEON_DATABASE_URL?: string;
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
}

export interface VectorSearchMatch {
  id: string;
  docId: string;
  title: string;
  source: KnowledgeChunk['source'];
  chunkIndex: number;
  content: string;
  similarity: number;
  spaceId?: string;
  embeddingProvider?: string;
  embeddingModel?: string;
  embeddingDimensions?: number;
}

export interface UsageLogRecord {
  userId: string;
  provider: AIProviderId;
  model: AIModelId;
  promptTokens: number;
  outputTokens: number;
}

export interface VectorStoreAdapter {
  readonly provider: DbProvider;
  upsertChunks(chunks: KnowledgeChunk[], userId?: string): Promise<number>;
  querySimilar(
    queryEmbedding: number[],
    topK?: number,
    minScore?: number,
    userId?: string,
    querySpace?: Pick<
      EmbeddingSpaceConfig,
      'provider' | 'model' | 'modelVersion' | 'dimensions'
    >,
  ): Promise<VectorSearchMatch[]>;
  listConversations(userId: string): Promise<Conversation[]>;
  upsertConversation(userId: string, conv: Conversation): Promise<void>;
  deleteConversation(userId: string, conversationId: string): Promise<void>;
  logUsage(entry: UsageLogRecord): Promise<void>;
}

/**
 * Formats a JS number[] vector into Postgres pgvector literal `[0.1,0.2,...]`.
 */
export function toPgVectorLiteral(embedding: number[]): string {
  return `[${embedding.map((n) => (Number.isFinite(n) ? n : 0)).join(',')}]`;
}

/**
 * Resolves the active provider safely without throwing when optional external
 * databases are not yet configured.
 */
export function resolveDbProvider(env: AdapterEnv): DbProvider {
  const explicit = env.DB_PROVIDER?.toLowerCase().trim();
  if (explicit === 'neon' && env.NEON_DATABASE_URL) return 'neon';
  if (
    explicit === 'supabase' &&
    env.SUPABASE_URL &&
    env.SUPABASE_SERVICE_ROLE_KEY
  ) {
    return 'supabase';
  }
  if (!explicit) {
    if (env.NEON_DATABASE_URL) return 'neon';
    if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) return 'supabase';
  }
  return 'local';
}

/**
 * Neon Serverless HTTP Adapter
 * Uses Neon's HTTPS SQL endpoint (`https://<host>/sql`) derived from
 * `NEON_DATABASE_URL` so it works natively inside Cloudflare Workers Free Tier
 * (10ms CPU limit) without TCP sockets or heavy client bundles.
 */
export class NeonHttpVectorAdapter implements VectorStoreAdapter {
  readonly provider: DbProvider = 'neon';
  private readonly sqlEndpoint: string;
  private readonly connectionString: string;

  constructor(neonDatabaseUrl: string) {
    this.connectionString = neonDatabaseUrl;
    const parsed = new URL(neonDatabaseUrl);
    this.sqlEndpoint = `https://${parsed.hostname}/sql`;
  }

  private async runQuery<T = Record<string, unknown>>(
    query: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    const res = await fetch(this.sqlEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Neon-Connection-String': this.connectionString,
      },
      body: JSON.stringify({ query, params }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Neon HTTP SQL error (${res.status}): ${errText}`);
    }

    const data = (await res.json()) as { rows?: T[] };
    return Array.isArray(data.rows) ? data.rows : [];
  }

  async upsertChunks(
    chunks: KnowledgeChunk[],
    userId: string = 'anonymous',
  ): Promise<number> {
    if (chunks.length === 0) return 0;

    for (const chunk of chunks) {
      const dims = chunk.embeddingDimensions ?? chunk.embedding.length;
      const provider = chunk.embeddingProvider ?? DEFAULT_EMBEDDING_SPACE.provider;
      const model = chunk.embeddingModel ?? DEFAULT_EMBEDDING_SPACE.model;
      const version = chunk.embeddingVersion ?? DEFAULT_EMBEDDING_SPACE.modelVersion;
      const spaceId =
        chunk.spaceId ?? `${provider}:${model}:${version}:${dims}`;
      const isActive = chunk.isActive !== false;

      if (dims === 768) {
        await this.runQuery(
          `INSERT INTO knowledge_chunks (
             user_id, doc_id, title, source, chunk_index, content, embedding,
             space_id, embedding_provider, embedding_model, embedding_version,
             embedding_dimensions, index_version, is_active
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7::vector, $8, $9, $10, $11, $12, $13, $14)`,
          [
            userId,
            chunk.docId,
            chunk.title,
            chunk.source,
            chunk.chunkIndex,
            chunk.content,
            toPgVectorLiteral(chunk.embedding),
            spaceId,
            provider,
            model,
            version,
            dims,
            chunk.indexVersion ?? 1,
            isActive,
          ],
        );
      } else {
        await this.runQuery(
          `INSERT INTO knowledge_chunks_alt (
             user_id, space_id, doc_id, title, source, chunk_index, content,
             embedding_provider, embedding_model, embedding_version,
             embedding_dimensions, index_version, is_active, embedding
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::float8[])`,
          [
            userId,
            spaceId,
            chunk.docId,
            chunk.title,
            chunk.source,
            chunk.chunkIndex,
            chunk.content,
            provider,
            model,
            version,
            dims,
            chunk.indexVersion ?? 1,
            isActive,
            chunk.embedding,
          ],
        );
      }
    }
    return chunks.length;
  }

  async querySimilar(
    queryEmbedding: number[],
    topK: number = 4,
    minScore: number = 0.25,
    userId: string = 'anonymous',
    querySpace?: Pick<
      EmbeddingSpaceConfig,
      'provider' | 'model' | 'modelVersion' | 'dimensions'
    >,
  ): Promise<VectorSearchMatch[]> {
    const dims = querySpace?.dimensions ?? queryEmbedding.length;
    const provider = querySpace?.provider ?? DEFAULT_EMBEDDING_SPACE.provider;
    const model = querySpace?.model ?? DEFAULT_EMBEDDING_SPACE.model;

    if (dims !== 768) {
      const altRows = await this.runQuery<{
        id: string;
        doc_id: string;
        title: string;
        source: KnowledgeChunk['source'];
        chunk_index: number;
        content: string;
        space_id: string;
        embedding_provider: string;
        embedding_model: string;
        embedding_dimensions: number;
        embedding: number[];
      }>(
        `SELECT id, doc_id, title, source, chunk_index, content, space_id,
                embedding_provider, embedding_model, embedding_dimensions, embedding
         FROM knowledge_chunks_alt
         WHERE user_id = $1
           AND is_active = true
           AND embedding_provider = $2
           AND embedding_model = $3
           AND embedding_dimensions = $4
         LIMIT 400`,
        [userId, provider, model, dims],
      );

      return altRows
        .map((r) => ({
          id: r.id,
          docId: r.doc_id,
          title: r.title,
          source: r.source,
          chunkIndex: r.chunk_index,
          content: r.content,
          similarity: cosineSimilarity(queryEmbedding, r.embedding ?? []),
          spaceId: r.space_id,
          embeddingProvider: r.embedding_provider,
          embeddingModel: r.embedding_model,
          embeddingDimensions: r.embedding_dimensions,
        }))
        .filter((m) => m.similarity >= minScore)
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, topK);
    }

    const rows = await this.runQuery<{
      id: string;
      doc_id: string;
      title: string;
      source: KnowledgeChunk['source'];
      chunk_index: number;
      content: string;
      similarity: number;
      space_id?: string;
      embedding_provider?: string;
      embedding_model?: string;
      embedding_dimensions?: number;
    }>(
      `SELECT id, doc_id, title, source, chunk_index, content,
              embedding_provider, embedding_model, embedding_dimensions, space_id, similarity
       FROM match_knowledge_chunks_v2($1::vector, $2, $3, $4, $5, $6, NULL)`,
      [toPgVectorLiteral(queryEmbedding), topK, minScore, userId, provider, model],
    );

    return rows.map((r) => ({
      id: r.id,
      docId: r.doc_id,
      title: r.title,
      source: r.source,
      chunkIndex: r.chunk_index,
      content: r.content,
      similarity: Number(r.similarity),
      spaceId: r.space_id,
      embeddingProvider: r.embedding_provider,
      embeddingModel: r.embedding_model,
      embeddingDimensions: r.embedding_dimensions,
    }));
  }


  async listConversations(userId: string): Promise<Conversation[]> {
    const convRows = await this.runQuery<{
      id: string;
      title: string;
      model: string;
      created_at: string;
      updated_at: string;
    }>(
      `SELECT id, title, model, created_at, updated_at
       FROM conversations WHERE user_id = $1
       ORDER BY updated_at DESC LIMIT 50`,
      [userId],
    );

    if (convRows.length === 0) return [];

    const msgRows = await this.runQuery<{
      id: string;
      conversation_id: string;
      role: 'user' | 'assistant';
      content: string;
      reasoning: string | null;
      tool_parts: Message['toolParts'] | null;
      grounding_sources: Message['groundingSources'] | null;
      prompt_tokens: number | null;
      output_tokens: number | null;
      created_at: string;
    }>(
      `SELECT m.id, m.conversation_id, m.role, m.content, m.reasoning,
              m.tool_parts, m.grounding_sources, m.prompt_tokens, m.output_tokens, m.created_at
       FROM messages m
       INNER JOIN conversations c ON c.id = m.conversation_id
       WHERE c.user_id = $1
       ORDER BY m.created_at ASC`,
      [userId],
    );

    const byConv = new Map<string, Message[]>();
    for (const m of msgRows) {
      const list = byConv.get(m.conversation_id) ?? [];
      list.push({
        id: m.id,
        role: m.role,
        content: m.content,
        reasoning: m.reasoning ?? undefined,
        toolParts: m.tool_parts ?? undefined,
        groundingSources: m.grounding_sources ?? undefined,
        usage:
          m.prompt_tokens || m.output_tokens
            ? {
                promptTokens: m.prompt_tokens ?? 0,
                outputTokens: m.output_tokens ?? 0,
                totalTokens: (m.prompt_tokens ?? 0) + (m.output_tokens ?? 0),
              }
            : undefined,
        createdAt: new Date(m.created_at).getTime() || Date.now(),
      });
      byConv.set(m.conversation_id, list);
    }

    return convRows.map((c) => ({
      id: c.id,
      title: c.title,
      model: c.model as AIModelId,
      messages: byConv.get(c.id) ?? [],
      createdAt: new Date(c.created_at).getTime() || Date.now(),
      updatedAt: new Date(c.updated_at).getTime() || Date.now(),
    }));
  }

  async upsertConversation(userId: string, conv: Conversation): Promise<void> {
    await this.runQuery(
      `INSERT INTO conversations (id, user_id, title, model, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (id) DO UPDATE
       SET title = EXCLUDED.title, model = EXCLUDED.model, updated_at = NOW()
       WHERE conversations.user_id = $2`,
      [conv.id, userId, conv.title, conv.model],
    );

    for (const msg of conv.messages.slice(-50)) {
      await this.runQuery(
        `INSERT INTO messages (id, conversation_id, role, content, reasoning, tool_parts, grounding_sources, prompt_tokens, output_tokens)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)
         ON CONFLICT (id) DO UPDATE
         SET content = EXCLUDED.content,
             reasoning = EXCLUDED.reasoning,
             tool_parts = EXCLUDED.tool_parts,
             grounding_sources = EXCLUDED.grounding_sources,
             prompt_tokens = EXCLUDED.prompt_tokens,
             output_tokens = EXCLUDED.output_tokens`,
        [
          msg.id,
          conv.id,
          msg.role,
          msg.content,
          msg.reasoning ?? null,
          JSON.stringify(msg.toolParts ?? []),
          JSON.stringify(msg.groundingSources ?? []),
          msg.usage?.promptTokens ?? 0,
          msg.usage?.outputTokens ?? 0,
        ],
      );
    }
  }

  async deleteConversation(
    userId: string,
    conversationId: string,
  ): Promise<void> {
    await this.runQuery(
      `DELETE FROM conversations WHERE id = $1 AND user_id = $2`,
      [conversationId, userId],
    );
  }

  async logUsage(entry: UsageLogRecord): Promise<void> {
    await this.runQuery(
      `INSERT INTO usage_logs (user_id, provider, model, prompt_tokens, output_tokens)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        entry.userId,
        entry.provider,
        entry.model,
        entry.promptTokens,
        entry.outputTokens,
      ],
    );
  }
}

/**
 * Supabase PostgREST + pgvector Adapter
 */
export class SupabaseVectorAdapter implements VectorStoreAdapter {
  readonly provider: DbProvider = 'supabase';
  private readonly baseUrl: string;
  private readonly serviceKey: string;

  constructor(supabaseUrl: string, serviceRoleKey: string) {
    this.baseUrl = supabaseUrl.replace(/\/+$/, '');
    this.serviceKey = serviceRoleKey;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      apikey: this.serviceKey,
      Authorization: `Bearer ${this.serviceKey}`,
      ...extra,
    };
  }

  async upsertChunks(
    chunks: KnowledgeChunk[],
    userId: string = 'anonymous',
  ): Promise<number> {
    if (chunks.length === 0) return 0;

    const primaryChunks = chunks.filter(
      (c) => (c.embeddingDimensions ?? c.embedding.length) === 768,
    );
    const altChunks = chunks.filter(
      (c) => (c.embeddingDimensions ?? c.embedding.length) !== 768,
    );

    if (primaryChunks.length > 0) {
      const payload = primaryChunks.map((chunk) => ({
        user_id: userId,
        doc_id: chunk.docId,
        title: chunk.title,
        source: chunk.source,
        chunk_index: chunk.chunkIndex,
        content: chunk.content,
        embedding: toPgVectorLiteral(chunk.embedding),
        space_id:
          chunk.spaceId ??
          `${chunk.embeddingProvider ?? 'gemini'}:${chunk.embeddingModel ?? 'gemini-embedding-2'}:${chunk.embeddingVersion ?? 'v1'}:768`,
        embedding_provider: chunk.embeddingProvider ?? 'gemini',
        embedding_model: chunk.embeddingModel ?? 'gemini-embedding-2',
        embedding_version: chunk.embeddingVersion ?? 'v1',
        embedding_dimensions: 768,
        index_version: chunk.indexVersion ?? 1,
        is_active: chunk.isActive !== false,
      }));

      const res = await fetch(`${this.baseUrl}/rest/v1/knowledge_chunks`, {
        method: 'POST',
        headers: this.headers({ Prefer: 'return=minimal' }),
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Supabase insert error (${res.status}): ${errText}`);
      }
    }

    if (altChunks.length > 0) {
      const altPayload = altChunks.map((chunk) => ({
        user_id: userId,
        space_id:
          chunk.spaceId ??
          `${chunk.embeddingProvider ?? 'gemini'}:${chunk.embeddingModel ?? 'gemini-embedding-2'}:${chunk.embeddingVersion ?? 'v1'}:${chunk.embeddingDimensions ?? chunk.embedding.length}`,
        doc_id: chunk.docId,
        title: chunk.title,
        source: chunk.source,
        chunk_index: chunk.chunkIndex,
        content: chunk.content,
        embedding_provider: chunk.embeddingProvider ?? 'gemini',
        embedding_model: chunk.embeddingModel ?? 'gemini-embedding-2',
        embedding_version: chunk.embeddingVersion ?? 'v1',
        embedding_dimensions: chunk.embeddingDimensions ?? chunk.embedding.length,
        index_version: chunk.indexVersion ?? 2,
        is_active: chunk.isActive !== false,
        embedding: chunk.embedding,
      }));
      const res = await fetch(`${this.baseUrl}/rest/v1/knowledge_chunks_alt`, {
        method: 'POST',
        headers: this.headers({ Prefer: 'return=minimal' }),
        body: JSON.stringify(altPayload),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Supabase alt insert error (${res.status}): ${errText}`);
      }
    }

    return chunks.length;
  }

  async querySimilar(
    queryEmbedding: number[],
    topK: number = 4,
    minScore: number = 0.25,
    userId: string = 'anonymous',
    querySpace?: Pick<
      EmbeddingSpaceConfig,
      'provider' | 'model' | 'modelVersion' | 'dimensions'
    >,
  ): Promise<VectorSearchMatch[]> {
    const dims = querySpace?.dimensions ?? queryEmbedding.length;
    const provider = querySpace?.provider ?? DEFAULT_EMBEDDING_SPACE.provider;
    const model = querySpace?.model ?? DEFAULT_EMBEDDING_SPACE.model;

    if (dims !== 768) {
      const qs = new URLSearchParams({
        user_id: `eq.${userId}`,
        is_active: 'eq.true',
        embedding_provider: `eq.${provider}`,
        embedding_model: `eq.${model}`,
        embedding_dimensions: `eq.${dims}`,
        select:
          'id,doc_id,title,source,chunk_index,content,space_id,embedding_provider,embedding_model,embedding_dimensions,embedding',
        limit: '400',
      });
      const res = await fetch(
        `${this.baseUrl}/rest/v1/knowledge_chunks_alt?${qs.toString()}`,
        { headers: this.headers() },
      );
      if (!res.ok) return [];
      const altRows = (await res.json()) as Array<{
        id: string;
        doc_id: string;
        title: string;
        source: KnowledgeChunk['source'];
        chunk_index: number;
        content: string;
        space_id: string;
        embedding_provider: string;
        embedding_model: string;
        embedding_dimensions: number;
        embedding: number[];
      }>;
      return altRows
        .map((r) => ({
          id: r.id,
          docId: r.doc_id,
          title: r.title,
          source: r.source,
          chunkIndex: r.chunk_index,
          content: r.content,
          similarity: cosineSimilarity(queryEmbedding, r.embedding ?? []),
          spaceId: r.space_id,
          embeddingProvider: r.embedding_provider,
          embeddingModel: r.embedding_model,
          embeddingDimensions: r.embedding_dimensions,
        }))
        .filter((m) => m.similarity >= minScore)
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, topK);
    }

    const res = await fetch(
      `${this.baseUrl}/rest/v1/rpc/match_knowledge_chunks_v2`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          query_embedding: toPgVectorLiteral(queryEmbedding),
          match_count: topK,
          match_threshold: minScore,
          filter_user_id: userId,
          filter_provider: provider,
          filter_model: model,
        }),
      },
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Supabase RPC error (${res.status}): ${errText}`);
    }

    const rows = (await res.json()) as Array<{
      id: string;
      doc_id: string;
      title: string;
      source: KnowledgeChunk['source'];
      chunk_index: number;
      content: string;
      similarity: number;
      space_id?: string;
      embedding_provider?: string;
      embedding_model?: string;
      embedding_dimensions?: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      docId: r.doc_id,
      title: r.title,
      source: r.source,
      chunkIndex: r.chunk_index,
      content: r.content,
      similarity: Number(r.similarity),
      spaceId: r.space_id,
      embeddingProvider: r.embedding_provider,
      embeddingModel: r.embedding_model,
      embeddingDimensions: r.embedding_dimensions,
    }));
  }


  async listConversations(userId: string): Promise<Conversation[]> {
    const qs = new URLSearchParams({
      user_id: `eq.${userId}`,
      select: 'id,title,model,created_at,updated_at',
      order: 'updated_at.desc',
      limit: '50',
    });
    const res = await fetch(
      `${this.baseUrl}/rest/v1/conversations?${qs.toString()}`,
      { headers: this.headers() },
    );
    if (!res.ok) return [];
    const convRows = (await res.json()) as Array<{
      id: string;
      title: string;
      model: string;
      created_at: string;
      updated_at: string;
    }>;
    if (convRows.length === 0) return [];

    const convIds = convRows.map((c) => c.id);
    const mQs = new URLSearchParams({
      conversation_id: `in.(${convIds.join(',')})`,
      select:
        'id,conversation_id,role,content,reasoning,tool_parts,grounding_sources,prompt_tokens,output_tokens,created_at',
      order: 'created_at.asc',
    });
    const mRes = await fetch(
      `${this.baseUrl}/rest/v1/messages?${mQs.toString()}`,
      { headers: this.headers() },
    );
    const msgRows = mRes.ok
      ? ((await mRes.json()) as Array<{
          id: string;
          conversation_id: string;
          role: 'user' | 'assistant';
          content: string;
          reasoning?: string;
          tool_parts?: Message['toolParts'];
          grounding_sources?: Message['groundingSources'];
          prompt_tokens?: number;
          output_tokens?: number;
          created_at: string;
        }>)
      : [];

    const byConv = new Map<string, Message[]>();
    for (const m of msgRows) {
      const list = byConv.get(m.conversation_id) ?? [];
      list.push({
        id: m.id,
        role: m.role,
        content: m.content,
        reasoning: m.reasoning,
        toolParts: m.tool_parts,
        groundingSources: m.grounding_sources,
        usage:
          m.prompt_tokens || m.output_tokens
            ? {
                promptTokens: m.prompt_tokens ?? 0,
                outputTokens: m.output_tokens ?? 0,
                totalTokens: (m.prompt_tokens ?? 0) + (m.output_tokens ?? 0),
              }
            : undefined,
        createdAt: new Date(m.created_at).getTime() || Date.now(),
      });
      byConv.set(m.conversation_id, list);
    }

    return convRows.map((c) => ({
      id: c.id,
      title: c.title,
      model: c.model as AIModelId,
      messages: byConv.get(c.id) ?? [],
      createdAt: new Date(c.created_at).getTime() || Date.now(),
      updatedAt: new Date(c.updated_at).getTime() || Date.now(),
    }));
  }

  async upsertConversation(userId: string, conv: Conversation): Promise<void> {
    await fetch(`${this.baseUrl}/rest/v1/conversations`, {
      method: 'POST',
      headers: this.headers({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify({
        id: conv.id,
        user_id: userId,
        title: conv.title,
        model: conv.model,
        updated_at: new Date().toISOString(),
      }),
    });

    if (conv.messages.length > 0) {
      await fetch(`${this.baseUrl}/rest/v1/messages`, {
        method: 'POST',
        headers: this.headers({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify(
          conv.messages.slice(-50).map((msg) => ({
            id: msg.id,
            conversation_id: conv.id,
            role: msg.role,
            content: msg.content,
            reasoning: msg.reasoning ?? null,
            tool_parts: msg.toolParts ?? [],
            grounding_sources: msg.groundingSources ?? [],
            prompt_tokens: msg.usage?.promptTokens ?? 0,
            output_tokens: msg.usage?.outputTokens ?? 0,
          })),
        ),
      });
    }
  }

  async deleteConversation(
    userId: string,
    conversationId: string,
  ): Promise<void> {
    const qs = new URLSearchParams({
      id: `eq.${conversationId}`,
      user_id: `eq.${userId}`,
    });
    await fetch(`${this.baseUrl}/rest/v1/conversations?${qs.toString()}`, {
      method: 'DELETE',
      headers: this.headers(),
    });
  }

  async logUsage(entry: UsageLogRecord): Promise<void> {
    await fetch(`${this.baseUrl}/rest/v1/usage_logs`, {
      method: 'POST',
      headers: this.headers({ Prefer: 'return=minimal' }),
      body: JSON.stringify({
        user_id: entry.userId,
        provider: entry.provider,
        model: entry.model,
        prompt_tokens: entry.promptTokens,
        output_tokens: entry.outputTokens,
      }),
    });
  }
}

/**
 * Local In-Memory Vector & Workspace Adapter (AI Studio preview & local dev)
 */
export class InMemoryVectorAdapter implements VectorStoreAdapter {
  readonly provider: DbProvider = 'local';
  private chunks: KnowledgeChunk[] = [];
  private conversationsByUser = new Map<string, Map<string, Conversation>>();
  private usageLogs: UsageLogRecord[] = [];

  async upsertChunks(
    chunks: KnowledgeChunk[],
    userId: string = 'anonymous',
  ): Promise<number> {
    const tagged = chunks.map((c) => ({
      ...c,
      userId: c.userId ?? userId,
      embeddingProvider: c.embeddingProvider ?? DEFAULT_EMBEDDING_SPACE.provider,
      embeddingModel: c.embeddingModel ?? DEFAULT_EMBEDDING_SPACE.model,
      embeddingVersion: c.embeddingVersion ?? DEFAULT_EMBEDDING_SPACE.modelVersion,
      embeddingDimensions: c.embeddingDimensions ?? c.embedding.length,
      spaceId:
        c.spaceId ??
        `${c.embeddingProvider ?? DEFAULT_EMBEDDING_SPACE.provider}:${c.embeddingModel ?? DEFAULT_EMBEDDING_SPACE.model}:${c.embeddingVersion ?? DEFAULT_EMBEDDING_SPACE.modelVersion}:${c.embeddingDimensions ?? c.embedding.length}`,
      isActive: c.isActive !== false,
    }));
    this.chunks.push(...tagged);
    return tagged.length;
  }

  getAllChunksForUser(userId: string): KnowledgeChunk[] {
    return this.chunks.filter((c) => (c.userId ?? 'anonymous') === userId);
  }

  replaceChunksSnapshot(nextChunks: KnowledgeChunk[]): void {
    this.chunks = nextChunks;
  }

  async querySimilar(
    queryEmbedding: number[],
    topK: number = 4,
    minScore: number = 0.25,
    userId: string = 'anonymous',
    querySpace?: Pick<
      EmbeddingSpaceConfig,
      'provider' | 'model' | 'modelVersion' | 'dimensions'
    >,
  ): Promise<VectorSearchMatch[]> {
    const hits = searchKnowledgeChunks(queryEmbedding, this.chunks, topK, minScore, {
      filterUserId: userId,
      querySpace,
    });
    return hits.map((h) => ({
      id: h.chunk.id,
      docId: h.chunk.docId,
      title: h.chunk.title,
      source: h.chunk.source,
      chunkIndex: h.chunk.chunkIndex,
      content: h.chunk.content,
      similarity: h.score,
      spaceId: h.chunk.spaceId,
      embeddingProvider: h.chunk.embeddingProvider,
      embeddingModel: h.chunk.embeddingModel,
      embeddingDimensions: h.chunk.embeddingDimensions,
    }));
  }

  async listConversations(userId: string): Promise<Conversation[]> {
    const map = this.conversationsByUser.get(userId);
    if (!map) return [];
    return Array.from(map.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async upsertConversation(userId: string, conv: Conversation): Promise<void> {
    let map = this.conversationsByUser.get(userId);
    if (!map) {
      map = new Map<string, Conversation>();
      this.conversationsByUser.set(userId, map);
    }
    map.set(conv.id, conv);
  }

  async deleteConversation(
    userId: string,
    conversationId: string,
  ): Promise<void> {
    this.conversationsByUser.get(userId)?.delete(conversationId);
  }

  async logUsage(entry: UsageLogRecord): Promise<void> {
    this.usageLogs.push(entry);
    if (this.usageLogs.length > 500) {
      this.usageLogs.shift();
    }
  }
}

export function createVectorStoreAdapter(env: AdapterEnv): VectorStoreAdapter {
  const provider = resolveDbProvider(env);
  if (provider === 'neon' && env.NEON_DATABASE_URL) {
    return new NeonHttpVectorAdapter(env.NEON_DATABASE_URL);
  }
  if (
    provider === 'supabase' &&
    env.SUPABASE_URL &&
    env.SUPABASE_SERVICE_ROLE_KEY
  ) {
    return new SupabaseVectorAdapter(
      env.SUPABASE_URL,
      env.SUPABASE_SERVICE_ROLE_KEY,
    );
  }
  return new InMemoryVectorAdapter();
}
