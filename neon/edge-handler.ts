/**
 * ============================================================================
 * Brilina Forge AI — Neon Serverless / Neon Functions Adapter
 * ============================================================================
 * Why Neon Free Tier pairs best with Cloudflare Workers Free Tier:
 *   - Neon Free Tier gives 100 CU-hours/month compute, 0.5 GB storage,
 *     built-in `pgvector`, and automatic scale-to-zero after 5 minutes idle.
 *   - Using Neon's HTTPS SQL API (`https://<neon-host>/sql`) avoids opening raw
 *     TCP/TLS Postgres sockets inside Cloudflare Workers (which would otherwise
 *     consume precious milliseconds of the 10ms Worker CPU budget!).
 *
 * Usage:
 *   Can be deployed as a standalone Vercel/Cloudflare/Neon edge function or
 *   called from `src/edge/worker.ts` when `DB_PROVIDER="neon"`.
 */

import { handleEdgeRequest, type EdgeEnv, type ExecutionContextLike } from '../src/edge/worker';

export default async function neonEdgeHandler(
  request: Request,
  env: EdgeEnv,
  ctx?: ExecutionContextLike,
): Promise<Response> {
  return handleEdgeRequest(
    request,
    {
      ...env,
      DB_PROVIDER: 'neon',
    },
    ctx,
  );
}
