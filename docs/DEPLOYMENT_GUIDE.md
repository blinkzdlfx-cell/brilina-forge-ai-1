# Brilina Forge AI — Free-Tier Deployment & Architecture Guide

This guide explains how to run **Brilina Forge AI** on **Google AI Studio**, **Cloudflare Free**, **Neon Free**, and **Supabase Free** without hardcoding secrets or hitting edge CPU limits.

---

## 1. Environment Variables (Never Hardcode Secrets)

Configure these in your platform's secret manager (never commit `.env` or keys):

| Variable | Required For | Where to Set |
| --- | --- | --- |
| `GEMINI_API_KEY` | All AI chat, grounding & `gemini-embedding-2` | AI Studio **Settings > Secrets**, `wrangler secret put`, or `supabase secrets set` |
| `DB_PROVIDER` | `"local"`, `"neon"`, or `"supabase"` | `.env`, `wrangler.toml [vars]`, or Supabase Secrets |
| `NEON_DATABASE_URL` | Neon Serverless Postgres + `pgvector` | `wrangler secret put NEON_DATABASE_URL` |
| `SUPABASE_URL` | Supabase PostgREST + `pgvector` RPC | `wrangler secret put SUPABASE_URL` |
| `SUPABASE_SERVICE_ROLE_KEY` | Server/Edge vector writes & search | `wrangler secret put SUPABASE_SERVICE_ROLE_KEY` |

---

## 2. Why Neon + Cloudflare Workers Is Optimal for Free-Tier CPU Limits

- **Cloudflare Workers Free Plan** allows **100,000 requests/day** and **10 ms CPU time per request**.
- **Crucial insight**: Waiting on `fetch()` network streams (Gemini SSE token streaming, Neon HTTP SQL queries, or Supabase PostgREST RPCs) **does not count toward the 10 ms CPU limit**—only synchronous JavaScript execution counts.
- `src/edge/worker.ts` pipes Gemini's REST SSE stream directly through a `TransformStream` in ~1–2 ms of CPU time.
- **Neon Free Tier** gives **100 CU-hours/month**, **0.5 GB Postgres + `pgvector`**, and **scale-to-zero**. Using Neon's HTTPS `/sql` endpoint (`NeonHttpVectorAdapter`) avoids TCP/TLS connection handshake CPU inside Workers.

---

## 3. Deploying Database Schema (`Neon` or `Supabase`)

Run `db/schema.sql` once in either:
- **Neon Console > SQL Editor**, or
- **Supabase Dashboard > SQL Editor**

Both platforms get identical tables (`conversations`, `messages`, `knowledge_chunks` with `VECTOR(768)` + HNSW cosine index) and the `match_knowledge_chunks` RPC function.

---

## 4. Deploying Option A: Cloudflare Workers + Neon Free

1. Copy `wrangler.toml.example` to `wrangler.toml`.
2. Build the frontend SPA:
   ```bash
   npm run build
   ```
3. Set secrets via Wrangler:
   ```bash
   npx wrangler secret put GEMINI_API_KEY
   npx wrangler secret put NEON_DATABASE_URL
   ```
4. Deploy:
   ```bash
   npx wrangler deploy
   ```

---

## 5. Deploying Option B: Supabase Edge Functions + Supabase Postgres

1. Run `db/schema.sql` in the Supabase SQL Editor.
2. Set Supabase secrets:
   ```bash
   supabase secrets set GEMINI_API_KEY="YOUR_KEY"
   supabase secrets set DB_PROVIDER="supabase"
   supabase secrets set SUPABASE_URL="https://YOUR_REF.supabase.co"
   supabase secrets set SUPABASE_SERVICE_ROLE_KEY="YOUR_SERVICE_ROLE_KEY"
   ```
3. Deploy the Edge Function:
   ```bash
   supabase functions deploy brilina-ai --no-verify-jwt
   ```

To switch an existing Cloudflare deployment from **Neon** to **Supabase** (or back), simply update `DB_PROVIDER` to `"supabase"` or `"neon"` and set the corresponding secrets—no application code changes required.
