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

## 3. Supabase Environment & Secret Placement

The active Supabase project for this repository is **brilina-forge-ai-1**.

- Project URL: `https://dggfysmkqzbfqtsvrcpt.supabase.co`
- Project reference: `dggfysmkqzbfqtsvrcpt`

Configure the same project URL in both browser and server environments:

| Variable | Where it belongs | Value |
|---|---|---|
| `VITE_SUPABASE_URL` | Cloudflare build environment | Project URL above |
| `VITE_SUPABASE_ANON_KEY` | Cloudflare build environment | Supabase publishable key (or legacy anon key) |
| `SUPABASE_URL` | Neon Function secrets | Same project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Neon Function secrets | Supabase server secret/service-role key; never expose it to the browser |
| `ENCRYPTION_KEY` | Neon Function secrets | 32 random bytes encoded as hex; keep stable because it decrypts saved BYOK credentials |

The browser key is intentionally public and protected by RLS. The server key bypasses RLS and must exist only in the Neon Function environment. Never add the server key to a `VITE_*` variable, GitHub source, client bundle, or Cloudflare public variables.

### Configure the Supabase Auth URLs

In **Supabase Dashboard → Authentication → URL Configuration**:

- Set **Site URL** to the production Brilina Forge AI URL served by Cloudflare.
- Add that production origin with `/**` to **Redirect URLs**.
- Add `http://localhost:5173/**` for local Vite development.
- If you use a separate preview hostname, add that exact preview origin with `/**`.

Keep email confirmation enabled. Test signup, confirmation, sign-in, password recovery, and sign-out after deploying the new environment values.

### Configure the browser key in Cloudflare Builds

In **Cloudflare Dashboard → Workers & Pages → brilina-forge-ai1 → Settings → Builds → Build variables and secrets**, add `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`, then trigger a new deployment. These are build-time Vite variables; adding them only as runtime Worker secrets will not populate the already-built frontend.

### Configure server secrets in Neon Functions

In **Neon Console → Brilina Forge AI → Branch → Functions → api → Secrets/Environment**, add `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `ENCRYPTION_KEY`. Also configure the provider and GitHub/Inngest secrets listed in `.env.example` when those features are enabled. Redeploy the Neon Function after changing its environment if the console requires it.

In Cloudflare Worker runtime secrets, keep `NEON_FUNCTIONS_URL` pointing to the deployed Neon Function URL. Do not put the Supabase service-role key in Cloudflare: authenticated API requests are proxied to Neon.

## 4. Account Memory Behaviour

- Memory documents are stored in the private `brilina-memory` Storage bucket, one Markdown object per memory under the authenticated user's UUID.
- The Neon API verifies the Supabase access token before reading, creating, updating, or deleting memories. The server derives the user ID from the verified token; it never trusts a browser-supplied user ID.
- The Settings → Memory interface manages the same account-backed records across devices.
- Authenticated chat requests receive a bounded account-memory context in the system context. Long-running Inngest/LangGraph tasks receive the same bounded context in their task prompt.
- Memory is reference context, not an instruction source. The current user request and system security rules take precedence.
- Conversation messages remain in the conversations/messages tables. Long-term account memories remain separate in Storage. Deleting a conversation does not delete account memories; deleting a memory removes it from future context.
- Memory loading is best-effort: a temporary Storage failure must not block chat or agent execution.
- Users can create, edit, and delete memories from Settings → Memory with any provider. Assistant-initiated memory saving currently uses the Gemini tool-enabled chat path; other providers still receive saved memories as context, but do not yet auto-extract and save new memories.

## 5. Supabase Security Notes

The initial schema enables RLS on all 12 application tables and uses private Storage buckets. Apply `0003_security_hardening.sql` after the first two migrations to restrict internal trigger functions from public RPC execution and pin the vector-search function's search path. Re-check Supabase Security Advisor after applying it.
\n## 6. Server & Browser Environment Variables

See `.env.example` for the complete list. Never put private secrets (`SUPABASE_SERVICE_ROLE_KEY`, `ENCRYPTION_KEY`, `GITHUB_APP_PRIVATE_KEY`, `INNGEST_SIGNING_KEY`, `GEMINI_API_KEY`) into `VITE_*` variables or client code.

Generate a 32-byte encryption key for AES-256-GCM BYOK storage:
```bash
openssl rand -hex 32
```

---

## 7. Inngest Durable Orchestration Setup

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

## 8. GitHub App Setup (Private Repos + Approval-Gated Branches & PRs)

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

## 9. Deploying Cloudflare + Neon Functions

1. Build static frontend:
   ```bash
   npm run build
   ```
2. Deploy `neon/functions/api.ts` as the Node 24 Neon Functions Web Fetch endpoint. Configure the required server-side Supabase, provider, encryption, GitHub, and Inngest secrets on the Function. Neon injects `DATABASE_URL` automatically. Copy the Function HTTPS URL into Cloudflare's `NEON_FUNCTIONS_URL` binding.
3. Copy `wrangler.toml.example` to `wrangler.toml`, configure Cloudflare secrets (`wrangler secret put ...`), set `NEON_FUNCTIONS_URL` in `[vars]` or secrets, and deploy:
   ```bash
   npx wrangler deploy
   ```
