/**
 * ============================================================================
 * Brilina Forge AI — Optional Supabase Edge Function Proxy
 * ============================================================================
 * All authoritative backend logic (Inngest workflows, LangGraph.js checkpoints,
 * BYOK vault, GitHub App tokens, and multi-provider SSE) lives in the Node 24
 * Web-Fetch router (`src/server/router.ts` / `neon/functions/api.ts`).
 *
 * Supabase's core roles in this stack are strictly:
 *   1. Supabase Auth (`auth.users`)
 *   2. Supabase PostgreSQL (`profiles`, `conversations`, `messages`, `user_settings`,
 *      encrypted `provider_configs`, `user_tasks`, `task_events`, `github_installations`,
 *      `file_metadata`, `knowledge_chunks`, `usage_logs`, `feedback`)
 *   3. Supabase Storage (`brilina-attachments`)
 *   4. Supabase Realtime private broadcast channels (`task-progress:<userId>`)
 *
 * If deployed, this Edge Function simply forwards `/api/*` requests cleanly to
 * `NEON_FUNCTIONS_URL` with CORS headers—zero duplicate backend logic.
 */
declare const Deno: {
  serve: (handler: (req: Request) => Promise<Response> | Response) => void;
  env: {
    get: (key: string) => string | undefined;
  };
};

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve(async (request: Request) => {
    const allowedOrigin = Deno.env.get('ALLOWED_ORIGIN') || '*';
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': allowedOrigin,
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        },
      });
    }

    const neonFunctionsUrl = Deno.env.get('NEON_FUNCTIONS_URL')?.replace(/\/+$/, '');
    if (!neonFunctionsUrl) {
      return new Response(
        JSON.stringify({
          error:
            'NEON_FUNCTIONS_URL is not configured on this Supabase Edge Function.',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const url = new URL(request.url);
    const normalizedPath =
      url.pathname.replace(/^\/functions\/v1\/brilina-ai/, '') || '/';
    return fetch(`${neonFunctionsUrl}${normalizedPath}${url.search}`, {
      method: request.method,
      headers: request.headers,
      body:
        request.method !== 'GET' && request.method !== 'HEAD'
          ? request.body
          : undefined,
    });
  });
}
