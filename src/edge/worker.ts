/**
 * ============================================================================
 * Brilina Forge AI — Portable Web-Standards Edge Handler
 * ============================================================================
 * Designed for:
 *   - Cloudflare Workers Free Tier (10ms CPU limit / 100k req/day / Workers AI)
 *   - Supabase Edge Functions (Deno.serve wrapper in supabase/functions/)
 *   - Neon Functions / HTTP Serverless Postgres
 *
 * WHY THIS STAYS UNDER FREE-TIER CPU LIMITS:
 * 1. Uses raw Web `fetch()` + `TransformStream` to pass through SSE streams
 *    (Gemini, Groq, Hugging Face, Cloudflare Workers AI) without Node polyfills.
 *    Network I/O wait time does NOT count toward Cloudflare's 10ms CPU cap!
 * 2. Database vector search & usage logging use Neon HTTP SQL or Supabase
 *    PostgREST via `fetch()`, avoiding TCP/TLS pool handshakes on edge isolates.
 * 3. Optional KV response caching (`CACHE_KV`) & `ctx.waitUntil(...)` log writes
 *    preserve Neon CU-hours and API free-tier quotas.
 */

import {
  createVectorStoreAdapter,
  type AdapterEnv,
} from '../lib/storage/vectorAdapter';
import type { AIModelId, AIProviderId } from '../lib/types';
import { chunkText, type KnowledgeChunk } from '../lib/vectorUtils';

export interface WorkersAILike {
  run: (
    model: string,
    input: {
      messages: Array<{ role: string; content: string }>;
      stream?: boolean;
    },
  ) => Promise<ReadableStream<Uint8Array> | { response?: string }>;
}

export interface KVNamespaceLike {
  get: (key: string) => Promise<string | null>;
  put: (
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ) => Promise<void>;
}

export interface EdgeEnv extends AdapterEnv {
  GEMINI_API_KEY?: string;
  GROQ_API_KEY?: string;
  HF_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_API_TOKEN?: string;
  ALLOWED_ORIGIN?: string;
  // Cloudflare Free Tier Bindings (configured in wrangler.toml):
  AI?: WorkersAILike;
  CACHE_KV?: KVNamespaceLike;
  ASSETS?: { fetch: (req: Request) => Promise<Response> };
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

const DEFAULT_SYSTEM_INSTRUCTION =
  'You are Brilina Forge AI, a helpful AI assistant. Always format tables using Markdown tables. Always format JSON using code blocks.';

const MODEL_PROVIDER_MAP: Record<string, AIProviderId> = {
  'gemini-4-hydrogen': 'gemini',
  'gemini-3.1-flash-lite': 'gemini',
  'llama-3.3-70b-versatile': 'groq',
  'deepseek-r1-distill-llama-70b': 'groq',
  'qwen-qwq-32b': 'groq',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast': 'cloudflare',
  '@cf/qwen/qwen2.5-coder-32b-instruct': 'cloudflare',
  'meta-llama/Llama-3.3-70B-Instruct': 'huggingface',
  'Qwen/Qwen2.5-Coder-32B-Instruct': 'huggingface',
};

function corsHeaders(origin?: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
}

function jsonResponse(
  data: unknown,
  status: number = 200,
  origin?: string,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(origin),
    },
  });
}

function parseSafeGitHubRepoEdge(
  input: string,
): { owner: string; repo: string } | null {
  const cleaned = input
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  const parts = cleaned.split('/');
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  const safeSeg = /^[A-Za-z0-9_.-]{1,100}$/;
  if (!safeSeg.test(owner) || !safeSeg.test(repo)) return null;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    return null;
  }
  return { owner, repo };
}

async function generateEdgeEmbedding(
  apiKey: string,
  text: string,
): Promise<number[]> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:embedContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'aistudio-build',
    },
    body: JSON.stringify({
      model: 'models/gemini-embedding-2',
      content: { parts: [{ text }] },
      outputDimensionality: 768,
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gemini embedding error (${res.status}): ${errText}`);
  }

  const data = (await res.json()) as {
    embedding?: { values?: number[] };
  };
  return data.embedding?.values ?? [];
}

function createOpenAISseTransform(
  onUsage?: (promptTokens: number, outputTokens: number) => void,
): TransformStream<Uint8Array, Uint8Array> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = '';
  let inThink = false;

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === '[DONE]') continue;
        try {
          const parsed = JSON.parse(raw) as {
            response?: string;
            choices?: Array<{
              delta?: { content?: string; reasoning_content?: string };
            }>;
            usage?: {
              prompt_tokens?: number;
              completion_tokens?: number;
              total_tokens?: number;
            };
          };

          if (parsed.usage) {
            const pt = parsed.usage.prompt_tokens ?? 0;
            const ot = parsed.usage.completion_tokens ?? 0;
            onUsage?.(pt, ot);
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  type: 'usage',
                  usage: {
                    promptTokens: pt,
                    outputTokens: ot,
                    totalTokens: parsed.usage.total_tokens ?? pt + ot,
                  },
                })}\n\n`,
              ),
            );
          }

          const delta = parsed.choices?.[0]?.delta;
          if (delta?.reasoning_content) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ type: 'thought', text: delta.reasoning_content })}\n\n`,
              ),
            );
          }

          const text = delta?.content ?? parsed.response ?? '';
          if (!text) continue;
          if (text.includes('<think>')) {
            inThink = true;
            const cleaned = text.replace(/<think>/g, '');
            if (cleaned) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ type: 'thought', text: cleaned })}\n\n`,
                ),
              );
            }
          } else if (text.includes('</think>')) {
            inThink = false;
            const cleaned = text.replace(/<\/think>/g, '');
            if (cleaned) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ type: 'token', text: cleaned })}\n\n`,
                ),
              );
            }
          } else {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  type: inThink ? 'thought' : 'token',
                  text,
                })}\n\n`,
              ),
            );
          }
        } catch {
          // Ignore partial SSE JSON
        }
      }
    },
    flush(controller) {
      controller.enqueue(
        encoder.encode(`data: ${JSON.stringify({ type: 'done' })}\n\n`),
      );
    },
  });
}

/**
 * Portable Fetch Handler compatible with Cloudflare Workers, Supabase Edge
 * Functions, and Neon/Vercel Edge Functions.
 */
export async function handleEdgeRequest(
  request: Request,
  env: EdgeEnv,
  ctx?: ExecutionContextLike,
): Promise<Response> {
  const url = new URL(request.url);
  const origin = env.ALLOWED_ORIGIN || '*';

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }

  if (url.pathname === '/api/health') {
    const adapter = createVectorStoreAdapter(env);
    return jsonResponse(
      {
        ok: true,
        app: 'Brilina Forge AI',
        dbProvider: adapter.provider,
        providers: {
          gemini: Boolean(env.GEMINI_API_KEY?.trim()),
          groq: Boolean(env.GROQ_API_KEY?.trim()),
          huggingface: Boolean(env.HF_TOKEN?.trim()),
          cloudflare: Boolean(
            env.AI ||
              (env.CLOUDFLARE_ACCOUNT_ID?.trim() &&
                env.CLOUDFLARE_API_TOKEN?.trim()),
          ),
        },
      },
      200,
      origin,
    );
  }

  // Public GitHub repository tree reader (edge-compatible via fetch)
  if (url.pathname === '/api/github/tree' && request.method === 'GET') {
    const repoParam = url.searchParams.get('repo') || '';
    const parsed = parseSafeGitHubRepoEdge(repoParam);
    if (!parsed) {
      return jsonResponse({ error: 'Invalid repo format. Use owner/repo.' }, 400, origin);
    }
    const branch = url.searchParams.get('branch') || 'main';
    const treeRes = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'Brilina-Forge-AI',
        },
      },
    );
    if (!treeRes.ok) {
      return jsonResponse(
        { error: `GitHub API error (${treeRes.status})` },
        treeRes.status,
        origin,
      );
    }
    const data = (await treeRes.json()) as {
      tree?: Array<{ path?: string; type?: string; size?: number }>;
    };
    const files = (data.tree ?? [])
      .filter(
        (i) =>
          Boolean(i.path) &&
          i.type === 'blob' &&
          !i.path!.startsWith('.git/') &&
          !i.path!.includes('node_modules/'),
      )
      .slice(0, 250);
    return jsonResponse(
      {
        repo: `${parsed.owner}/${parsed.repo}`,
        branch,
        defaultBranch: branch,
        files,
      },
      200,
      origin,
    );
  }

  // Gemini Neural TTS Edge Proxy (v1beta REST)
  if (url.pathname === '/api/tts' && request.method === 'POST') {
    const apiKey = env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      return jsonResponse({ error: 'GEMINI_API_KEY is missing.' }, 500, origin);
    }
    const body = (await request.json()) as { text?: string; voiceName?: string };
    const text = body.text?.trim().slice(0, 2500);
    if (!text) {
      return jsonResponse({ error: 'Text is required.' }, 400, origin);
    }
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-lite-tts:generateContent?key=${encodeURIComponent(apiKey)}`;
    const ttsRes = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'aistudio-build',
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: body.voiceName || 'Kore' },
            },
          },
        },
      }),
    });
    if (!ttsRes.ok) {
      return jsonResponse(
        { error: `TTS upstream error (${ttsRes.status})` },
        ttsRes.status,
        origin,
      );
    }
    const data = (await ttsRes.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }> };
      }>;
    };
    const inline = data.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    return jsonResponse(
      {
        audioBase64: inline?.data || '',
        mimeType: inline?.mimeType || 'audio/wav',
      },
      200,
      origin,
    );
  }

  // POST /api/embeddings -> 768-dim vector via gemini-embedding-2 (with optional KV cache)
  if (url.pathname === '/api/embeddings' && request.method === 'POST') {
    const apiKey = env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      return jsonResponse({ error: 'GEMINI_API_KEY is missing.' }, 500, origin);
    }
    try {
      const body = (await request.json()) as { text?: string; texts?: string[] };
      const inputs = Array.isArray(body.texts)
        ? body.texts
        : body.text
          ? [body.text]
          : [];
      if (inputs.length === 0) {
        return jsonResponse({ error: 'Provide text or texts array.' }, 400, origin);
      }

      if (inputs.length === 1 && env.CACHE_KV) {
        const cached = await env.CACHE_KV.get(`emb:${inputs[0].slice(0, 180)}`);
        if (cached) {
          return jsonResponse(
            { model: 'gemini-embedding-2', dimensions: 768, embeddings: [JSON.parse(cached)] },
            200,
            origin,
          );
        }
      }

      const embeddings = await Promise.all(
        inputs.map((item) => generateEdgeEmbedding(apiKey, item)),
      );

      if (inputs.length === 1 && env.CACHE_KV && embeddings[0]) {
        const putPromise = env.CACHE_KV.put(
          `emb:${inputs[0].slice(0, 180)}`,
          JSON.stringify(embeddings[0]),
          { expirationTtl: 3600 },
        );
        if (ctx) ctx.waitUntil(putPromise);
      }

      return jsonResponse({ model: 'gemini-embedding-2', dimensions: 768, embeddings }, 200, origin);
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : 'Embedding failed' },
        500,
        origin,
      );
    }
  }

  // POST /api/knowledge/index
  if (url.pathname === '/api/knowledge/index' && request.method === 'POST') {
    const apiKey = env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      return jsonResponse({ error: 'GEMINI_API_KEY is missing.' }, 500, origin);
    }
    try {
      const body = (await request.json()) as {
        docId?: string;
        title?: string;
        source?: KnowledgeChunk['source'];
        content?: string;
        userId?: string;
      };
      if (!body.content?.trim()) {
        return jsonResponse({ error: 'Document content is required.' }, 400, origin);
      }

      const pieces = chunkText(body.content);
      const docId = body.docId || crypto.randomUUID();
      const title = body.title?.trim() || 'Untitled Knowledge Doc';
      const source = body.source || 'note';

      const embeddings = await Promise.all(
        pieces.map((piece) => generateEdgeEmbedding(apiKey, piece)),
      );

      const chunks: KnowledgeChunk[] = pieces.map((piece, idx) => ({
        id: crypto.randomUUID(),
        docId,
        title,
        source,
        chunkIndex: idx,
        content: piece,
        embedding: embeddings[idx] ?? [],
        createdAt: Date.now(),
      }));

      const adapter = createVectorStoreAdapter(env);
      if (adapter.provider !== 'local') {
        const writeTask = adapter.upsertChunks(chunks, body.userId || 'anonymous');
        if (ctx) ctx.waitUntil(writeTask);
        else await writeTask;
      }

      return jsonResponse({ provider: adapter.provider, docId, chunks }, 200, origin);
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : 'Indexing failed' },
        500,
        origin,
      );
    }
  }

  // POST /api/knowledge/search
  if (url.pathname === '/api/knowledge/search' && request.method === 'POST') {
    const apiKey = env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      return jsonResponse({ error: 'GEMINI_API_KEY is missing.' }, 500, origin);
    }
    try {
      const body = (await request.json()) as {
        query?: string;
        topK?: number;
        minScore?: number;
        userId?: string;
      };
      if (!body.query?.trim()) {
        return jsonResponse({ error: 'Search query is required.' }, 400, origin);
      }

      const queryEmbedding = await generateEdgeEmbedding(apiKey, body.query);
      const adapter = createVectorStoreAdapter(env);
      const matches = await adapter.querySimilar(
        queryEmbedding,
        body.topK ?? 4,
        body.minScore ?? 0.25,
        body.userId || 'anonymous',
      );

      return jsonResponse({ provider: adapter.provider, queryEmbedding, matches }, 200, origin);
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : 'Vector search failed' },
        500,
        origin,
      );
    }
  }

  // POST /api/chat/stream -> Multi-provider low-CPU Web-Stream SSE Router
  if (url.pathname === '/api/chat/stream' && request.method === 'POST') {
    const body = (await request.json()) as {
      model?: string;
      systemInstruction?: string;
      useGoogleSearch?: boolean;
      useUrlContext?: boolean;
      jsonMode?: boolean;
      messages?: Array<{ role: 'user' | 'assistant'; content: string }>;
    };

    const model = (body.model && MODEL_PROVIDER_MAP[body.model]
      ? body.model
      : 'gemini-4-hydrogen') as AIModelId;
    const provider: AIProviderId = MODEL_PROVIDER_MAP[model] ?? 'gemini';
    const systemText = body.systemInstruction?.trim() || DEFAULT_SYSTEM_INSTRUCTION;
    const adapter = createVectorStoreAdapter(env);

    const logUsageAsync = (pt: number, ot: number) => {
      if (ctx) {
        ctx.waitUntil(
          adapter
            .logUsage({
              userId: 'anonymous',
              provider,
              model,
              promptTokens: pt,
              outputTokens: ot,
            })
            .catch(() => {}),
        );
      }
    };

    // Route A: Cloudflare Workers AI native `[ai]` binding (zero extra REST latency)
    if (provider === 'cloudflare' && env.AI) {
      const cfMessages = [
        { role: 'system', content: systemText },
        ...(body.messages ?? []).map((m) => ({
          role: m.role,
          content: m.content,
        })),
      ];
      const aiStream = await env.AI.run(model, {
        messages: cfMessages,
        stream: true,
      });
      if (aiStream instanceof ReadableStream) {
        return new Response(
          aiStream.pipeThrough(createOpenAISseTransform(logUsageAsync)),
          {
            status: 200,
            headers: {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              ...corsHeaders(origin),
            },
          },
        );
      }
    }

    // Route B: Groq / Hugging Face / Cloudflare REST OpenAI-compatible SSE
    if (provider !== 'gemini') {
      let endpoint = '';
      let token = '';
      if (provider === 'groq') {
        endpoint = 'https://api.groq.com/openai/v1/chat/completions';
        token = env.GROQ_API_KEY?.trim() || '';
      } else if (provider === 'huggingface') {
        endpoint = 'https://router.huggingface.co/v1/chat/completions';
        token = env.HF_TOKEN?.trim() || '';
      } else if (provider === 'cloudflare') {
        const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim() || '';
        token = env.CLOUDFLARE_API_TOKEN?.trim() || '';
        if (accountId) {
          endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${model}`;
        }
      }

      if (!endpoint || !token) {
        return jsonResponse(
          { error: `${provider} credentials are missing in Worker/Edge secrets.` },
          503,
          origin,
        );
      }

      const upstream = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          model,
          stream: true,
          messages: [
            { role: 'system', content: systemText },
            ...(body.messages ?? []).map((m) => ({
              role: m.role,
              content: m.content,
            })),
          ],
        }),
      });

      if (!upstream.ok || !upstream.body) {
        const errText = await upstream.text().catch(() => '');
        return jsonResponse(
          { error: errText || `${provider} upstream error (${upstream.status})` },
          upstream.status || 500,
          origin,
        );
      }

      return new Response(
        upstream.body.pipeThrough(createOpenAISseTransform(logUsageAsync)),
        {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            ...corsHeaders(origin),
          },
        },
      );
    }

    // Route C: Google Gemini REST SSE
    const apiKey = env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      return jsonResponse({ error: 'GEMINI_API_KEY is missing.' }, 500, origin);
    }

    const tools: Array<Record<string, unknown>> = [];
    if (body.useGoogleSearch) tools.push({ googleSearch: {} });
    if (body.useUrlContext) tools.push({ urlContext: {} });

    const geminiEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;

    const upstream = await fetch(geminiEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'aistudio-build',
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemText }] },
        contents: (body.messages ?? []).map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        })),
        ...(tools.length > 0 ? { tools } : {}),
        generationConfig: {
          ...(body.jsonMode ? { responseMimeType: 'application/json' } : {}),
        },
      }),
    });

    if (!upstream.ok || !upstream.body) {
      const errText = await upstream.text().catch(() => '');
      return jsonResponse(
        { error: errText || `Gemini upstream error (${upstream.status})` },
        upstream.status || 500,
        origin,
      );
    }

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let buffer = '';

    const transform = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const raw = line.slice(5).trim();
          if (!raw) continue;
          try {
            const parsed = JSON.parse(raw) as {
              usageMetadata?: {
                promptTokenCount?: number;
                candidatesTokenCount?: number;
                totalTokenCount?: number;
              };
              candidates?: Array<{
                content?: { parts?: Array<{ text?: string; thought?: boolean }> };
                groundingMetadata?: {
                  groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
                };
              }>;
            };

            if (parsed.usageMetadata) {
              const pt = parsed.usageMetadata.promptTokenCount ?? 0;
              const ot = parsed.usageMetadata.candidatesTokenCount ?? 0;
              logUsageAsync(pt, ot);
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    type: 'usage',
                    usage: {
                      promptTokens: pt,
                      outputTokens: ot,
                      totalTokens: parsed.usageMetadata.totalTokenCount ?? pt + ot,
                    },
                  })}\n\n`,
                ),
              );
            }

            const parts = parsed.candidates?.[0]?.content?.parts ?? [];
            for (const part of parts) {
              if (!part.text) continue;
              const evt = part.thought
                ? { type: 'thought', text: part.text }
                : { type: 'token', text: part.text };
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(evt)}\n\n`));
            }

            const gChunks = parsed.candidates?.[0]?.groundingMetadata?.groundingChunks;
            if (Array.isArray(gChunks) && gChunks.length > 0) {
              const sources = gChunks
                .map((c) => c.web)
                .filter((w): w is { uri: string; title?: string } => Boolean(w?.uri));
              if (sources.length > 0) {
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({ type: 'sources', sources })}\n\n`,
                  ),
                );
              }
            }
          } catch {
            // Skip incomplete JSON frame
          }
        }
      },
      flush(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done' })}\n\n`));
      },
    });

    return new Response(upstream.body.pipeThrough(transform), {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        ...corsHeaders(origin),
      },
    });
  }

  // Fallback to Cloudflare Static Assets (SPA) when deployed on Cloudflare Workers
  if (env.ASSETS) {
    return env.ASSETS.fetch(request);
  }

  return jsonResponse({ error: 'Not found' }, 404, origin);
}

export default {
  async fetch(
    request: Request,
    env: EdgeEnv,
    ctx: ExecutionContextLike,
  ): Promise<Response> {
    return handleEdgeRequest(request, env, ctx);
  },
};
