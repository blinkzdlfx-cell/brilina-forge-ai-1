-- ============================================================================
-- Brilina Forge AI — Phase 5: Provider-Neutral Embeddings, Alternate Spaces,
-- Resumable Re-Indexing Jobs, and Dimension/Model-Safe Knowledge Retrieval
-- ============================================================================
-- Strictly ADDITIVE migration (preserves existing 0001_initial_schema objects).

-- 1. Embedding Spaces registry per user (tracks active, indexing, and retired spaces)
CREATE TABLE IF NOT EXISTS public.embedding_spaces (
  space_id TEXT NOT NULL,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('gemini', 'cloudflare', 'huggingface')),
  model TEXT NOT NULL,
  model_version TEXT NOT NULL DEFAULT 'v1',
  dimensions INTEGER NOT NULL CHECK (dimensions > 0 AND dimensions <= 8192),
  index_version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'indexing', 'retired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  activated_at TIMESTAMPTZ,
  PRIMARY KEY (user_id, space_id)
);

CREATE INDEX IF NOT EXISTS idx_embedding_spaces_user_status
  ON public.embedding_spaces (user_id, status);

-- 2. Resumable Re-Indexing Jobs (keeps source space serving traffic until cutover)
CREATE TABLE IF NOT EXISTS public.knowledge_reindex_jobs (
  job_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  source_space_id TEXT NOT NULL,
  target_space_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'completed', 'failed', 'rolled_back')),
  processed_chunks INTEGER NOT NULL DEFAULT 0,
  total_chunks INTEGER NOT NULL DEFAULT 0,
  cursor_chunk_id TEXT,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_reindex_jobs_user
  ON public.knowledge_reindex_jobs (user_id, created_at DESC);

-- 3. Additive metadata columns on primary 768-dim knowledge_chunks table
ALTER TABLE public.knowledge_chunks
  ADD COLUMN IF NOT EXISTS space_id TEXT NOT NULL DEFAULT 'gemini:gemini-embedding-2:v1:768',
  ADD COLUMN IF NOT EXISTS embedding_provider TEXT NOT NULL DEFAULT 'gemini',
  ADD COLUMN IF NOT EXISTS embedding_model TEXT NOT NULL DEFAULT 'gemini-embedding-2',
  ADD COLUMN IF NOT EXISTS embedding_version TEXT NOT NULL DEFAULT 'v1',
  ADD COLUMN IF NOT EXISTS embedding_dimensions INTEGER NOT NULL DEFAULT 768,
  ADD COLUMN IF NOT EXISTS index_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_space_active
  ON public.knowledge_chunks (
    user_id,
    embedding_provider,
    embedding_model,
    embedding_dimensions,
    is_active
  );

-- 4. Alternate-dimension storage table for non-768 models (e.g. 384, 1024, 1536, 3072 dims)
CREATE TABLE IF NOT EXISTS public.knowledge_chunks_alt (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  space_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('upload', 'note', 'url', 'drive', 'github')),
  chunk_index INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL,
  embedding_provider TEXT NOT NULL,
  embedding_model TEXT NOT NULL,
  embedding_version TEXT NOT NULL DEFAULT 'v1',
  embedding_dimensions INTEGER NOT NULL CHECK (embedding_dimensions > 0),
  index_version INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN NOT NULL DEFAULT false,
  embedding FLOAT8[] NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_alt_space_active
  ON public.knowledge_chunks_alt (user_id, space_id, is_active, embedding_dimensions);

-- 5. Dimension & model-aware 768-dim RPC (never compares across mismatched model/dims/users)
CREATE OR REPLACE FUNCTION public.match_knowledge_chunks_v2(
  query_embedding VECTOR(768),
  match_count INTEGER DEFAULT 4,
  match_threshold DOUBLE PRECISION DEFAULT 0.25,
  filter_user_id UUID DEFAULT auth.uid(),
  filter_provider TEXT DEFAULT 'gemini',
  filter_model TEXT DEFAULT 'gemini-embedding-2',
  filter_space_id TEXT DEFAULT NULL
)
RETURNS TABLE (
  id UUID,
  doc_id TEXT,
  title TEXT,
  source TEXT,
  chunk_index INTEGER,
  content TEXT,
  embedding_provider TEXT,
  embedding_model TEXT,
  embedding_dimensions INTEGER,
  space_id TEXT,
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
    kc.embedding_provider,
    kc.embedding_model,
    kc.embedding_dimensions,
    kc.space_id,
    1 - (kc.embedding <=> query_embedding) AS similarity
  FROM public.knowledge_chunks kc
  WHERE kc.user_id = COALESCE(filter_user_id, auth.uid())
    AND kc.is_active = true
    AND kc.embedding_provider = filter_provider
    AND kc.embedding_model = filter_model
    AND kc.embedding_dimensions = 768
    AND (filter_space_id IS NULL OR kc.space_id = filter_space_id)
    AND 1 - (kc.embedding <=> query_embedding) >= match_threshold
  ORDER BY kc.embedding <=> query_embedding ASC
  LIMIT match_count;
$$;

-- 6. Strict Row Level Security on Phase 5 tables
ALTER TABLE public.embedding_spaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_reindex_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_chunks_alt ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'embedding_spaces',
    'knowledge_reindex_jobs',
    'knowledge_chunks_alt'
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
