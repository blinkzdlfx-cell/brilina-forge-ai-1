# Brilina Forge AI

**Brilina Forge AI** (`https://github.com/blinkzdlfx-cell/brilina-forge-ai-1`) is a multi-provider AI chat workspace and durable engineering agent platform built with **React + Vite + TypeScript + Tailwind CSS**, **Supabase**, **Neon PostgreSQL & Neon Functions**, **Inngest**, **LangGraph.js**, and **Cloudflare Workers**.

## Architecture Overview

- **Frontend (`src/`)**: React 19 SPA with streaming SSE chat (`src/lib/gemini.ts`), Markdown/GFM tables, syntax-highlighted code blocks & live Artifact preview, Vector RAG modal, 2026–2028 Model Matrix, encrypted BYOK Settings (`AI Providers`), **GitHub App** explorer, and real-time **Agent Tasks** panel (`src/components/AgentTasksPanel.tsx`).
- **API Router (`src/server/router.ts`)**: Framework-free Web Fetch (`Request -> Response`) API serving local Node 24 (`server.ts`, zero Express), **Neon Functions** (`neon/functions/api.ts`), and **Cloudflare Workers** (`src/edge/worker.ts`).
- **Supabase**: Single authentication authority (Supabase Auth + RLS), user profile/chat/settings persistence, AES-256-GCM encrypted BYOK `provider_configs`, `user_tasks` + `task_events`, `github_installations`, `knowledge_chunks` (`pgvector` + HNSW), private Storage (`brilina-attachments`), and private Realtime broadcast channels (`task-progress:<userId>`).
- **Neon + LangGraph.js + Inngest**: Durable multi-node engineering agent workflows (`src/agent/graph.ts`) with checkpointing into Neon PostgreSQL (`src/agent/checkpointer.ts` + `src/lib/neon/executionStore.ts`), orchestrated by Inngest (`src/inngest/functions/agentTask.ts`) with retries, concurrency caps, idempotency, and human-in-the-loop approval before GitHub branch commits or PRs.
- **Multi-Provider AI**: Supports **Google Gemini**, **Groq**, **Cloudflare Workers AI**, and **Hugging Face (optional)** with strict model/provider resolution (zero silent cross-provider fallbacks).

## Quick Start

1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure environment variables from `.env.example` (never hardcode secrets):
   ```bash
   cp .env.example .env
   ```
3. Run unit & integration tests:
   ```bash
   npm test
   ```
4. Start the local Node 24 development server (port `3000`):
   ```bash
   npm run dev
   ```
5. (Optional) Start local Inngest Dev Server for background workflows:
   ```bash
   npx inngest-cli@latest dev -u http://localhost:3000/api/inngest
   ```

See [`docs/DEPLOYMENT_GUIDE.md`](./docs/DEPLOYMENT_GUIDE.md) for Supabase & Neon SQL migrations, GitHub App setup, and Cloudflare + Neon deployment instructions.

- **Contact**: `brilinaent@gmail.com`
