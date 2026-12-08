/**
 * ============================================================================
 * Brilina Forge AI — Cloudflare Workers Edge Entrypoint (<10ms CPU Free Tier)
 * ============================================================================
 * Role on the stack:
 *   1. Serves built Vite frontend (`[assets]`) with edge latency
 *   2. Executes lightweight Cloudflare Workers AI (`[ai]` binding) + KV cache
 *   3. Streams lightweight direct chat SSE (`/api/chat/stream` when not using tools)
 *   4. Proxies stateful / heavy / long-running endpoints (`/api/inngest`,
 *      `/api/tasks*`, `/api/providers*`, `/api/github/*`, `/api/settings`,
 *      `/api/conversations`, `/api/memories`, `/api/storage/*`, `/api/usage`, `/api/feedback`)
 *      to `env.NEON_FUNCTIONS_URL` so Cloudflare stays strictly below the
 *      10ms Free Tier CPU cap and avoids duplicating Inngest workflows or queues.
 */
import type { AIModelId, AIProviderId } from '../lib/types';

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

export interface EdgeEnv {
  NEON_FUNCTIONS_URL?: string;
  GEMINI_API_KEY?: string;
  GROQ_API_KEY?: string;
  HF_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_API_TOKEN?: string;
  ALLOWED_ORIGIN?: string;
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

const NEON_PROXY_PREFIXES = [
  '/api/inngest',
  '/api/tasks',
  '/api/providers',
  '/api/github',
  '/api/settings',
  '/api/conversations',
  '/api/memories',
  '/api/storage',
  '/api/usage',
  '/api/feedback',
  '/api/knowledge',
  '/api/embeddings',
  '/api/tts',
];

function corsHeaders(origin?: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Hub-Signature-256, X-GitHub-Event',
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

function shouldProxyToNeonFunctions(pathname: string): boolean {
  return NEON_PROXY_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

async function proxyToNeonFunctions(
  request: Request,
  env: EdgeEnv,
  origin: string,
): Promise<Response> {
  const baseUrl = env.NEON_FUNCTIONS_URL?.trim().replace(/\/+$/, '');
  if (!baseUrl) {
    return jsonResponse(
      {
        error:
          'NEON_FUNCTIONS_URL is not configured on Cloudflare Worker bindings. Set NEON_FUNCTIONS_URL so stateful/agent/Inngest routes execute on Neon Functions.',
      },
      503,
      origin,
    );
  }

  const incomingUrl = new URL(request.url);
  const targetUrl = `${baseUrl}${incomingUrl.pathname}${incomingUrl.search}`;
  const forwarded = new Request(targetUrl, {
    method: request.method,
    headers: request.headers,
    body:
      request.method !== 'GET' && request.method !== 'HEAD'
        ? request.body
        : undefined,
  });

  const upstreamRes = await fetch(forwarded);
  const headers = new Headers(upstreamRes.headers);
  for (const [k, v] of Object.entries(corsHeaders(origin))) {
    headers.set(k, v);
  }

  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    headers,
  });
}

function createOpenAISseTransform(): TransformStream<Uint8Array, Uint8Array> {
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

export async function handleEdgeRequest(
  request: Request,
  env: EdgeEnv,
  _ctx?: ExecutionContextLike,
): Promise<Response> {
  const url = new URL(request.url);
  const origin = env.ALLOWED_ORIGIN || '*';

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }

  // Forward all stateful/long-running/auth routes directly to Neon Functions
  if (shouldProxyToNeonFunctions(url.pathname)) {
    return proxyToNeonFunctions(request, env, origin);
  }

  // Health check: if NEON_FUNCTIONS_URL is linked, forward so full readiness is reported
  if (url.pathname === '/api/health') {
    if (env.NEON_FUNCTIONS_URL?.trim()) {
      return proxyToNeonFunctions(request, env, origin);
    }
    return jsonResponse(
      {
        ok: true,
        app: 'Brilina Forge AI (Cloudflare Edge)',
        dbProvider: 'edge-unlinked',
        supabaseConfigured: false,
        neonConfigured: false,
        inngestConfigured: false,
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

  // Cloudflare native Workers AI [ai] binding or authenticated chat forward
  if (url.pathname === '/api/chat/stream' && request.method === 'POST') {
    const authHeader = request.headers.get('authorization');
    // Authenticated requests use Supabase BYOK vault + usage logging on Neon Functions
    if (authHeader && env.NEON_FUNCTIONS_URL?.trim()) {
      return proxyToNeonFunctions(request, env, origin);
    }

    const cloned = request.clone();
    const body = (await cloned.json()) as {
      model?: string;
      systemInstruction?: string;
      useTools?: boolean;
      messages?: Array<{ role: 'user' | 'assistant'; content: string }>;
    };

    const model = (body.model && MODEL_PROVIDER_MAP[body.model]
      ? body.model
      : 'gemini-4-hydrogen') as AIModelId;
    const provider: AIProviderId = MODEL_PROVIDER_MAP[model] ?? 'gemini';
    const systemText = body.systemInstruction?.trim() || DEFAULT_SYSTEM_INSTRUCTION;

    // Route native Workers AI [ai] binding directly at edge (<10ms CPU)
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
          aiStream.pipeThrough(createOpenAISseTransform()),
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

    if (env.NEON_FUNCTIONS_URL?.trim()) {
      return proxyToNeonFunctions(request, env, origin);
    }

    return jsonResponse(
      {
        error:
          'Connect NEON_FUNCTIONS_URL (or Cloudflare [ai] binding) to stream chat responses from this Worker.',
      },
      503,
      origin,
    );
  }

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
