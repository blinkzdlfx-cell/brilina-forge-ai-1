/**
 * ============================================================================
 * Brilina Forge AI — Supabase Edge Functions Entrypoint
 * ============================================================================
 * Runtime: Deno (Supabase Edge Functions Free Tier: 500K invocations/mo,
 * 2s CPU / 150s stream wall-clock timeout).
 *
 * Deployment steps:
 *   1. Install Supabase CLI: `npm i -g supabase`
 *   2. Link project: `supabase link --project-ref <YOUR_PROJECT_REF>`
 *   3. Apply schema: run `db/schema.sql` inside Supabase SQL Editor
 *   4. Set secrets (never hardcode!):
 *        supabase secrets set GEMINI_API_KEY="YOUR_KEY"
 *        supabase secrets set DB_PROVIDER="supabase"
 *        supabase secrets set SUPABASE_URL="https://<ref>.supabase.co"
 *        supabase secrets set SUPABASE_SERVICE_ROLE_KEY="YOUR_SERVICE_ROLE_KEY"
 *   5. Deploy: `supabase functions deploy brilina-ai --no-verify-jwt`
 */

import { handleEdgeRequest, type EdgeEnv } from '../../../src/edge/worker';

declare const Deno: {
  serve: (handler: (req: Request) => Promise<Response> | Response) => void;
  env: {
    get: (key: string) => string | undefined;
  };
};

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve(async (request: Request) => {
    const env: EdgeEnv = {
      GEMINI_API_KEY: Deno.env.get('GEMINI_API_KEY'),
      GROQ_API_KEY: Deno.env.get('GROQ_API_KEY'),
      HF_TOKEN: Deno.env.get('HF_TOKEN'),
      CLOUDFLARE_ACCOUNT_ID: Deno.env.get('CLOUDFLARE_ACCOUNT_ID'),
      CLOUDFLARE_API_TOKEN: Deno.env.get('CLOUDFLARE_API_TOKEN'),
      DB_PROVIDER: Deno.env.get('DB_PROVIDER') || 'supabase',
      SUPABASE_URL: Deno.env.get('SUPABASE_URL'),
      SUPABASE_SERVICE_ROLE_KEY: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'),
      NEON_DATABASE_URL: Deno.env.get('NEON_DATABASE_URL'),
      ALLOWED_ORIGIN: Deno.env.get('ALLOWED_ORIGIN') || '*',
    };

    // Strip the Supabase function prefix `/functions/v1/brilina-ai` if present
    // so `/api/chat/stream`, `/api/embeddings`, and `/api/knowledge/*` match cleanly.
    const url = new URL(request.url);
    const normalizedPath = url.pathname.replace(/^\/functions\/v1\/brilina-ai/, '') || '/';
    const rewrittenUrl = new URL(normalizedPath + url.search, url.origin);
    const rewrittenRequest = new Request(rewrittenUrl.toString(), request);

    return handleEdgeRequest(rewrittenRequest, env);
  });
}
