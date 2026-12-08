# Brilina Forge AI — Deployment, Migrations & Free-Tier Setup Guide

This guide covers full production setup for **Brilina Forge AI** across **Cloudflare Workers**, **Supabase**, **Neon (Functions + PostgreSQL)**, **Inngest**, and **GitHub Apps**.

---

## 1. Architectural Ownership Boundaries

- **Supabase** (`supabase/migrations/0001_initial_schema.sql`):
  - Single identity authority (`auth.users`, `profiles`) — signup, login, email verification, password reset.
  - Application & user data (`conversations`, `messages`, `user_settings`, AES-256-GCM encrypted BYOK `provider_configs`, `user_tasks`, `task_events`, `github_installations`, `file_metadata`, `knowledge_chunks` + HNSW + `match_knowledge_chunks`, `usage_logs`, `feedback`) protected by strict RLS.
  - Private Storage bucket (`brilina-attachments`) and private Realtime channels (`task-progress:<userId>`).
- **Neon** (`neon/migrations/0001_agent_execution.sql` & `neon/functions/api.ts`):
  - Long-running Node 24 serverless runtime (`NEON_FUNCTIONS_URL`) + Neon PostgreSQL strictly for agent execution tracking, subtasks, execution logs, and `LangGraph.js` checkpoints (`agent_executions`, `agent_subtasks`, `langgraph_checkpoints`, `langgraph_checkpoint_writes`, `execution_logs`).
- **Inngest** (`src/inngest/client.ts` & `src/inngest/functions/agentTask.ts`):
  - Single durable orchestrator with retries, concurrency caps, idempotency deduplication, `cancelOn`, and `step.waitForEvent` for human approval before GitHub writes.
- **Cloudflare** (`wrangler.toml.example` & `src/edge/worker.ts`):
  - Static frontend (`[assets]`), optional Workers AI fallback binding (`[ai]`), and <10ms CPU Worker that streams `/api/chat/stream` via `TransformStream` and forwards stateful/orchestrated/agent/GitHub App/BYOK routes to `NEON_FUNCTIONS_URL`.

---

## 2. Database Migrations (Run Once Per Environment)

### Step A — Supabase SQL & Private Storage Setup
1. Open **Supabase Dashboard → SQL Editor** and run `supabase/migrations/0001_initial_schema.sql` completely.
2. In **Supabase Authentication → URL Configuration**:
   - **Site URL**: `https://ais-dev-bfjwfj6ptam7mgasngcmpq-767741995955.europe-west1.run.app` (or your Cloudflare custom domain)
   - **Redirect URLs**:
     - `http://localhost:3000/**`
     - `https://ais-dev-bfjwfj6ptam7mgasngcmpq-767741995955.europe-west1.run.app/**`
     - `https://ais-pre-bfjwfj6ptam7mgasngcmpq-767741995955.europe-west1.run.app/**`
3. Enable **Email** provider with email verification enabled for password resets and account confirmation.

### Step B — Neon Execution & LangGraph Checkpoint Schema
1. Apply `neon/migrations/0001_agent_execution.sql` once to the Neon project's `brilina_forge` database. It creates `agent_executions`, `agent_subtasks`, `langgraph_checkpoints`, `langgraph_checkpoint_writes`, and `execution_logs`.
2. Create a restricted `read_write` Postgres role scoped to the `public` schema and use its connection string as `NEON_DATABASE_URL` in local/Cloudflare runtimes. Do not use the owner role for application traffic.
3. Neon Functions provide `DATABASE_URL` automatically; the execution store uses it when `NEON_DATABASE_URL` is not explicitly set.

---

## 3. Server & Browser Environment Variables

See `.env.example` for the complete list. Never put private secrets (`SUPABASE_SERVICE_ROLE_KEY`, `ENCRYPTION_KEY`, `GITHUB_APP_PRIVATE_KEY`, `INNGEST_SIGNING_KEY`, `GEMINI_API_KEY`) into `VITE_*` variables or client code.

Generate a 32-byte encryption key for AES-256-GCM BYOK storage:
```bash
openssl rand -hex 32
```

---

## 4. Inngest Durable Orchestration Setup

- **Local Development**:
  1. Start the app server on port `3000` (`npm run dev`).
  2. Start the Inngest Dev Server pointing to `/api/inngest`:
     ```bash
     npx inngest-cli@latest dev -u http://localhost:3000/api/inngest
     ```
- **Production (Inngest Cloud)**:
  1. Sync your live app URL `https://<your-neon-or-worker-domain>/api/inngest` inside Inngest Cloud.
  2. Set `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY` on your Neon Functions / Worker / server environment.

---

## 5. GitHub App Setup (Private Repos + Approval-Gated Branches & PRs)

1. In GitHub **Settings → Developer settings → GitHub Apps → New GitHub App**:
   - **Homepage URL**: `https://github.com/blinkzdlfx-cell/brilina-forge-ai-1`
   - **Webhook URL**: `https://<your-domain>/api/github/webhook`
   - **Webhook Secret**: random string stored in `GITHUB_WEBHOOK_SECRET`
   - **Permissions**:
     - Repository **Contents**: Read & Write
     - Repository **Pull requests**: Read & Write
     - Repository **Metadata**: Read-only
   - **Subscribe to events**: `Installation`, `Installation repositories`, `Pull request`, `Push`
2. Generate a Private Key `.pem`, escape newlines as `\n` if storing in a single-line secret, and configure:
   - `GITHUB_APP_ID`
   - `GITHUB_APP_SLUG`
   - `GITHUB_APP_PRIVATE_KEY`
   - `GITHUB_WEBHOOK_SECRET`
3. Users install the app via the UI button (`Install GitHub App`) and link their numeric **Installation ID** in **Settings → GitHub App**. Default branches (`main`, `master`, repo default) are strictly protected against direct commits.

---

## 6. Deploying Cloudflare + Neon Functions

1. Build static frontend:
   ```bash
   npm run build
   ```
2. Deploy `neon/functions/api.ts` as the Node 24 Neon Functions Web Fetch endpoint. Configure the required server-side Supabase, provider, encryption, GitHub, and Inngest secrets on the Function. Neon injects `DATABASE_URL` automatically. Copy the Function HTTPS URL into Cloudflare's `NEON_FUNCTIONS_URL` binding.
3. Copy `wrangler.toml.example` to `wrangler.toml`, configure Cloudflare secrets (`wrangler secret put ...`), set `NEON_FUNCTIONS_URL` in `[vars]` or secrets, and deploy:
   ```bash
   npx wrangler deploy
   ```
