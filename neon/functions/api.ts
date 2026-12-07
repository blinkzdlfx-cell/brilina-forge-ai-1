/**
 * ============================================================================
 * Brilina Forge AI — Neon Functions Entrypoint (Node.js 24 Web Fetch)
 * ============================================================================
 * Runs directly on Neon Functions (Node 24 standard Fetch export):
 *   `export default { fetch(request) { ... } }`
 *
 * Strictly NO Express.js, NO `.listen(port)`, and NO heavy middleware.
 * Handles long-running operations outside Cloudflare's 10ms Free Tier CPU cap:
 *   - `/api/inngest` (Inngest durable workflow callback & step execution)
 *   - `/api/tasks*` (LangGraph.js + Neon PostgreSQL checkpointed execution)
 *   - `/api/github/*` (GitHub App JWT signing, installation tokens, branch/PR writes)
 *   - `/api/providers*` (AES-256-GCM BYOK encryption/decryption & verification)
 *   - `/api/chat/stream`, `/api/embeddings`, `/api/knowledge/*`, `/api/tts`
 */
import { handleApiRequest } from '../../src/server/router';

export default {
  async fetch(request: Request): Promise<Response> {
    return handleApiRequest(request);
  },
};
