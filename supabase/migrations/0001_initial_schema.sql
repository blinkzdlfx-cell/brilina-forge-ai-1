-- ============================================================================
-- Brilina Forge AI — Supabase PostgreSQL Initial Schema, RLS, Storage & Realtime
-- ============================================================================
-- Supabase is the SINGLE SOURCE OF TRUTH for:
--   - Authentication (`auth.users`)
--   - Application Data (`profiles`, `conversations`, `messages`, `user_settings`,
--     `provider_configs`, `user_tasks`, `task_events`, `github_installations`,
--     `file_metadata`, `knowledge_chunks`, `usage_logs`, `feedback`)
--   - Supabase Storage (`brilina-attachments` private bucket)
--   - Supabase Realtime private channel authorization (`realtime.messages`)
--
-- Agent execution state, LangGraph checkpoints, subtasks, and execution logs
-- belong in Neon PostgreSQL (`neon/migrations/0001_agent_execution.sql`).
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;

-- ----------------------------------------------------------------------------
-- 1. Profiles (1:1 with auth.users)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT 'Builder',
  avatar_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.profiles (id, email, display_name)
  VALUES (
    NEW.id,
    COALESCE(NEW.email, ''),
    COALESCE(
      NULLIF(NEW.raw_user_meta_data ->> 'display_name', ''),
      NULLIF(split_part(COALESCE(NEW.email, ''), '@', 1), ''),
      'Builder'
    )
  )
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- ----------------------------------------------------------------------------
-- 2. Conversations & Messages
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'New chat',
  provider TEXT NOT NULL DEFAULT 'gemini',
  model TEXT NOT NULL DEFAULT 'gemini-4-hydrogen',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_conversations_user_updated
  ON public.conversations (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL DEFAULT '',
  reasoning TEXT,
  grounding_sources JSONB NOT NULL DEFAULT '[]'::jsonb,
  tool_parts JSONB NOT NULL DEFAULT '[]'::jsonb,
  attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  feedback TEXT CHECK (feedback IN ('like', 'dislike')),
  model TEXT,
  provider TEXT,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation_created
  ON public.messages (conversation_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_messages_user
  ON public.messages (user_id);

-- ----------------------------------------------------------------------------
-- 3. User Settings
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_settings (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL DEFAULT 'Brilina Forge',
  system_instruction TEXT NOT NULL DEFAULT 'You are Brilina Forge AI, a helpful AI development assistant. Always format tables using Markdown tables. Always format JSON using code blocks.',
  show_reasoning BOOLEAN NOT NULL DEFAULT true,
  thinking_level TEXT NOT NULL DEFAULT 'HIGH' CHECK (thinking_level IN ('LOW', 'MEDIUM', 'HIGH', 'XHIGH')),
  enable_rag_by_default BOOLEAN NOT NULL DEFAULT true,
  default_provider TEXT NOT NULL DEFAULT 'gemini',
  default_model TEXT NOT NULL DEFAULT 'gemini-4-hydrogen',
  github_repo TEXT NOT NULL DEFAULT '',
  github_branch TEXT NOT NULL DEFAULT 'main',
  github_permission_mode TEXT NOT NULL DEFAULT 'read-only' CHECK (github_permission_mode IN ('read-only', 'propose-changes', 'branch-commit', 'pull-request')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 4. Encrypted User BYOK AI Provider Configs
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.provider_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('gemini', 'groq', 'cloudflare', 'huggingface')),
  encrypted_api_key TEXT NOT NULL,
  key_hint TEXT NOT NULL,
  account_id TEXT,
  is_enabled BOOLEAN NOT NULL DEFAULT true,
  last_verified_at TIMESTAMPTZ,
  last_status TEXT NOT NULL DEFAULT 'configured' CHECK (last_status IN ('connected', 'configured', 'invalid', 'unavailable')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_provider_configs_user
  ON public.provider_configs (user_id, provider);

-- ----------------------------------------------------------------------------
-- 5. Agent Tasks & Lifecycle Events (User-facing status + Realtime recovery)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'gemini',
  model TEXT NOT NULL DEFAULT 'gemini-4-hydrogen',
  status TEXT NOT NULL DEFAULT 'task_created' CHECK (
    status IN (
      'task_created',
      'planning',
      'subtask_started',
      'subtask_completed',
      'waiting_for_approval',
      'verifying',
      'completed',
      'failed',
      'cancelled'
    )
  ),
  idempotency_key TEXT NOT NULL,
  inngest_run_id TEXT,
  neon_execution_id TEXT,
  current_stage TEXT NOT NULL DEFAULT 'queued',
  progress_percent INTEGER NOT NULL DEFAULT 0 CHECK (progress_percent BETWEEN 0 AND 100),
  approval_required BOOLEAN NOT NULL DEFAULT false,
  approval_payload JSONB,
  approval_decision TEXT CHECK (approval_decision IN ('approved', 'rejected')),
  result_summary TEXT,
  error_message TEXT,
  github_repo TEXT,
  github_branch TEXT,
  github_pr_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_user_tasks_user_updated
  ON public.user_tasks (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.task_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES public.user_tasks(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  stage TEXT,
  message TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_task_events_task_created
  ON public.task_events (task_id, created_at ASC);

-- ----------------------------------------------------------------------------
-- 6. GitHub App Installations (Never stores long-lived secrets/private keys)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.github_installations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  installation_id BIGINT NOT NULL,
  account_login TEXT NOT NULL,
  account_type TEXT NOT NULL DEFAULT 'User',
  selected_repo TEXT,
  default_branch TEXT NOT NULL DEFAULT 'main',
  permission_level TEXT NOT NULL DEFAULT 'read-only' CHECK (
    permission_level IN ('read-only', 'propose-changes', 'branch-commit', 'pull-request')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, installation_id)
);

CREATE INDEX IF NOT EXISTS idx_github_installations_user
  ON public.github_installations (user_id);

-- ----------------------------------------------------------------------------
-- 7. File Attachment Metadata (backed by Supabase Storage)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.file_metadata (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  storage_bucket TEXT NOT NULL DEFAULT 'brilina-attachments',
  storage_path TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_file_metadata_user
  ON public.file_metadata (user_id, created_at DESC);

-- ----------------------------------------------------------------------------
-- 8. Semantic Knowledge Chunks (Vector RAG via gemini-embedding-2 @ 768 dims)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.knowledge_chunks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  doc_id TEXT NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('upload', 'note', 'url', 'drive', 'github')),
  chunk_index INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL,
  embedding VECTOR(768) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_embedding_hnsw
  ON public.knowledge_chunks
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_user
  ON public.knowledge_chunks (user_id, doc_id);

CREATE OR REPLACE FUNCTION public.match_knowledge_chunks(
  query_embedding VECTOR(768),
  match_count INTEGER DEFAULT 4,
  match_threshold DOUBLE PRECISION DEFAULT 0.25,
  filter_user_id UUID DEFAULT auth.uid()
)
RETURNS TABLE (
  id UUID,
  doc_id TEXT,
  title TEXT,
  source TEXT,
  chunk_index INTEGER,
  content TEXT,
  similarity DOUBLE PRECISION
)
LANGUAGE SQL
STABLE
SECURITY INVOKER
AS $$
  SELECT
    kc.id,
    kc.doc_id,
    kc.title,
    kc.source,
    kc.chunk_index,
    kc.content,
    1 - (kc.embedding <=> query_embedding) AS similarity
  FROM public.knowledge_chunks kc
  WHERE kc.user_id = COALESCE(filter_user_id, auth.uid())
    AND 1 - (kc.embedding <=> query_embedding) >= match_threshold
  ORDER BY kc.embedding <=> query_embedding ASC
  LIMIT match_count;
$$;

-- ----------------------------------------------------------------------------
-- 9. Usage Logs & Message Feedback
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.usage_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_usage_logs_user_created
  ON public.usage_logs (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.feedback (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  rating TEXT NOT NULL CHECK (rating IN ('like', 'dislike')),
  comment TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, message_id)
);

-- ----------------------------------------------------------------------------
-- 10. Strict Row Level Security (RLS) on All Application Tables
-- ----------------------------------------------------------------------------
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.provider_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.github_installations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.file_metadata ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.usage_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feedback ENABLE ROW LEVEL SECURITY;

-- Profiles
DROP POLICY IF EXISTS "profiles_select_own" ON public.profiles;
CREATE POLICY "profiles_select_own" ON public.profiles
  FOR SELECT TO authenticated USING (auth.uid() = id);
DROP POLICY IF EXISTS "profiles_update_own" ON public.profiles;
CREATE POLICY "profiles_update_own" ON public.profiles
  FOR UPDATE TO authenticated USING (auth.uid() = id) WITH CHECK (auth.uid() = id);

-- Standard user_id ownership policies
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'conversations',
    'messages',
    'user_settings',
    'provider_configs',
    'user_tasks',
    'task_events',
    'github_installations',
    'file_metadata',
    'knowledge_chunks',
    'usage_logs',
    'feedback'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS "%s_select_own" ON public.%I;', tbl, tbl);
    EXECUTE format('CREATE POLICY "%s_select_own" ON public.%I FOR SELECT TO authenticated USING (auth.uid() = user_id);', tbl, tbl);

    EXECUTE format('DROP POLICY IF EXISTS "%s_insert_own" ON public.%I;', tbl, tbl);
    EXECUTE format('CREATE POLICY "%s_insert_own" ON public.%I FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);', tbl, tbl);

    EXECUTE format('DROP POLICY IF EXISTS "%s_update_own" ON public.%I;', tbl, tbl);
    EXECUTE format('CREATE POLICY "%s_update_own" ON public.%I FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);', tbl, tbl);

    EXECUTE format('DROP POLICY IF EXISTS "%s_delete_own" ON public.%I;', tbl, tbl);
    EXECUTE format('CREATE POLICY "%s_delete_own" ON public.%I FOR DELETE TO authenticated USING (auth.uid() = user_id);', tbl, tbl);
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- 11. Supabase Storage Bucket & Policies (Private user attachments)
-- ----------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public)
VALUES ('brilina-attachments', 'brilina-attachments', false)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "storage_attachments_select_own" ON storage.objects;
CREATE POLICY "storage_attachments_select_own"
ON storage.objects FOR SELECT TO authenticated
USING (
  bucket_id = 'brilina-attachments'
  AND (storage.foldername(name))[1] = auth.uid()::text
);

DROP POLICY IF EXISTS "storage_attachments_insert_own" ON storage.objects;
CREATE POLICY "storage_attachments_insert_own"
ON storage.objects FOR INSERT TO authenticated
WITH CHECK (
  bucket_id = 'brilina-attachments'
  AND (storage.foldername(name))[1] = auth.uid()::text
);

DROP POLICY IF EXISTS "storage_attachments_delete_own" ON storage.objects;
CREATE POLICY "storage_attachments_delete_own"
ON storage.objects FOR DELETE TO authenticated
USING (
  bucket_id = 'brilina-attachments'
  AND (storage.foldername(name))[1] = auth.uid()::text
);

-- ----------------------------------------------------------------------------
-- 12. Supabase Realtime Private Channel RLS Policies
-- ----------------------------------------------------------------------------
-- NOTE: `realtime.messages` already has RLS enabled by Supabase; do NOT run
-- `ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY` as it requires owner rights.
-- Private channel naming convention: `task-progress:<auth_user_uuid>`
DROP POLICY IF EXISTS "realtime_task_progress_select_own" ON realtime.messages;
CREATE POLICY "realtime_task_progress_select_own"
ON realtime.messages FOR SELECT TO authenticated
USING (
  realtime.messages.extension = 'broadcast'
  AND realtime.topic() = ('task-progress:' || auth.uid()::text)
);

DROP POLICY IF EXISTS "realtime_task_progress_insert_own" ON realtime.messages;
CREATE POLICY "realtime_task_progress_insert_own"
ON realtime.messages FOR INSERT TO authenticated
WITH CHECK (
  realtime.messages.extension = 'broadcast'
  AND realtime.topic() = ('task-progress:' || auth.uid()::text)
);
