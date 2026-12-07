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

import type { AIModelId, AIProviderId, Conversation, Message } from '../types';
import { searchKnowledgeChunks, type KnowledgeChunk } from '../vectorUtils';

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
}

export interface StoredUserRecord {
  id: string;
  email: string;
  displayName: string;
  passwordHash: string;
  createdAt: number;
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
  ): Promise<VectorSearchMatch[]>;
  createUser(user: StoredUserRecord): Promise<StoredUserRecord>;
  findUserByEmail(email: string): Promise<StoredUserRecord | null>;
  findUserById(userId: string): Promise<StoredUserRecord | null>;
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
      await this.runQuery(
        `INSERT INTO knowledge_chunks (user_id, doc_id, title, source, chunk_index, content, embedding)
         VALUES ($1, $2, $3, $4, $5, $6, $7::vector)`,
        [
          userId,
          chunk.docId,
          chunk.title,
          chunk.source,
          chunk.chunkIndex,
          chunk.content,
          toPgVectorLiteral(chunk.embedding),
        ],
      );
    }
    return chunks.length;
  }

  async querySimilar(
    queryEmbedding: number[],
    topK: number = 4,
    minScore: number = 0.25,
    userId: string = 'anonymous',
  ): Promise<VectorSearchMatch[]> {
    const rows = await this.runQuery<{
      id: string;
      doc_id: string;
      title: string;
      source: KnowledgeChunk['source'];
      chunk_index: number;
      content: string;
      similarity: number;
    }>(
      `SELECT id, doc_id, title, source, chunk_index, content, similarity
       FROM match_knowledge_chunks($1::vector, $2, $3, $4)`,
      [toPgVectorLiteral(queryEmbedding), topK, minScore, userId],
    );

    return rows.map((r) => ({
      id: r.id,
      docId: r.doc_id,
      title: r.title,
      source: r.source,
      chunkIndex: r.chunk_index,
      content: r.content,
      similarity: Number(r.similarity),
    }));
  }

  async createUser(user: StoredUserRecord): Promise<StoredUserRecord> {
    await this.runQuery(
      `INSERT INTO users (id, email, display_name, password_hash)
       VALUES ($1, $2, $3, $4)`,
      [user.id, user.email.toLowerCase(), user.displayName, user.passwordHash],
    );
    return user;
  }

  async findUserByEmail(email: string): Promise<StoredUserRecord | null> {
    const rows = await this.runQuery<{
      id: string;
      email: string;
      display_name: string;
      password_hash: string;
      created_at: string;
    }>(
      `SELECT id, email, display_name, password_hash, created_at
       FROM users WHERE email = $1 LIMIT 1`,
      [email.toLowerCase()],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      passwordHash: row.password_hash,
      createdAt: new Date(row.created_at).getTime() || Date.now(),
    };
  }

  async findUserById(userId: string): Promise<StoredUserRecord | null> {
    const rows = await this.runQuery<{
      id: string;
      email: string;
      display_name: string;
      password_hash: string;
      created_at: string;
    }>(
      `SELECT id, email, display_name, password_hash, created_at
       FROM users WHERE id = $1 LIMIT 1`,
      [userId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      passwordHash: row.password_hash,
      createdAt: new Date(row.created_at).getTime() || Date.now(),
    };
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

    const payload = chunks.map((chunk) => ({
      user_id: userId,
      doc_id: chunk.docId,
      title: chunk.title,
      source: chunk.source,
      chunk_index: chunk.chunkIndex,
      content: chunk.content,
      embedding: toPgVectorLiteral(chunk.embedding),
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

    return chunks.length;
  }

  async querySimilar(
    queryEmbedding: number[],
    topK: number = 4,
    minScore: number = 0.25,
    userId: string = 'anonymous',
  ): Promise<VectorSearchMatch[]> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/rpc/match_knowledge_chunks`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          query_embedding: toPgVectorLiteral(queryEmbedding),
          match_count: topK,
          match_threshold: minScore,
          filter_user_id: userId,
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
    }>;

    return rows.map((r) => ({
      id: r.id,
      docId: r.doc_id,
      title: r.title,
      source: r.source,
      chunkIndex: r.chunk_index,
      content: r.content,
      similarity: Number(r.similarity),
    }));
  }

  async createUser(user: StoredUserRecord): Promise<StoredUserRecord> {
    const res = await fetch(`${this.baseUrl}/rest/v1/users`, {
      method: 'POST',
      headers: this.headers({ Prefer: 'return=minimal' }),
      body: JSON.stringify({
        id: user.id,
        email: user.email.toLowerCase(),
        display_name: user.displayName,
        password_hash: user.passwordHash,
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Supabase user create error (${res.status}): ${errText}`);
    }
    return user;
  }

  async findUserByEmail(email: string): Promise<StoredUserRecord | null> {
    const qs = new URLSearchParams({
      email: `eq.${email.toLowerCase()}`,
      select: 'id,email,display_name,password_hash,created_at',
      limit: '1',
    });
    const res = await fetch(`${this.baseUrl}/rest/v1/users?${qs.toString()}`, {
      headers: this.headers(),
    });
    if (!res.ok) return null;
    const rows = (await res.json()) as Array<{
      id: string;
      email: string;
      display_name: string;
      password_hash: string;
      created_at: string;
    }>;
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      passwordHash: row.password_hash,
      createdAt: new Date(row.created_at).getTime() || Date.now(),
    };
  }

  async findUserById(userId: string): Promise<StoredUserRecord | null> {
    const qs = new URLSearchParams({
      id: `eq.${userId}`,
      select: 'id,email,display_name,password_hash,created_at',
      limit: '1',
    });
    const res = await fetch(`${this.baseUrl}/rest/v1/users?${qs.toString()}`, {
      headers: this.headers(),
    });
    if (!res.ok) return null;
    const rows = (await res.json()) as Array<{
      id: string;
      email: string;
      display_name: string;
      password_hash: string;
      created_at: string;
    }>;
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      passwordHash: row.password_hash,
      createdAt: new Date(row.created_at).getTime() || Date.now(),
    };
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
  private usersByEmail = new Map<string, StoredUserRecord>();
  private usersById = new Map<string, StoredUserRecord>();
  private conversationsByUser = new Map<string, Map<string, Conversation>>();
  private usageLogs: UsageLogRecord[] = [];

  async upsertChunks(chunks: KnowledgeChunk[]): Promise<number> {
    this.chunks.push(...chunks);
    return chunks.length;
  }

  async querySimilar(
    queryEmbedding: number[],
    topK: number = 4,
    minScore: number = 0.25,
  ): Promise<VectorSearchMatch[]> {
    const hits = searchKnowledgeChunks(queryEmbedding, this.chunks, topK, minScore);
    return hits.map((h) => ({
      id: h.chunk.id,
      docId: h.chunk.docId,
      title: h.chunk.title,
      source: h.chunk.source,
      chunkIndex: h.chunk.chunkIndex,
      content: h.chunk.content,
      similarity: h.score,
    }));
  }

  async createUser(user: StoredUserRecord): Promise<StoredUserRecord> {
    const emailKey = user.email.toLowerCase();
    this.usersByEmail.set(emailKey, user);
    this.usersById.set(user.id, user);
    return user;
  }

  async findUserByEmail(email: string): Promise<StoredUserRecord | null> {
    return this.usersByEmail.get(email.toLowerCase()) ?? null;
  }

  async findUserById(userId: string): Promise<StoredUserRecord | null> {
    return this.usersById.get(userId) ?? null;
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
