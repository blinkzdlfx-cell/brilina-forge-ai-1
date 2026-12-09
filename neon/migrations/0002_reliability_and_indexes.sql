-- ============================================================================
-- Brilina Forge AI — Phase 1B Additive Neon Migration
-- ============================================================================
-- Additive version/pattern tracking and pause metadata on agent_executions plus
-- composite indexes for checkpoint listing & execution lookup.
-- ============================================================================

ALTER TABLE agent_executions
  ADD COLUMN IF NOT EXISTS graph_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS task_dossier_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS pattern_id TEXT NOT NULL DEFAULT '01-prompt-chaining',
  ADD COLUMN IF NOT EXISTS pattern_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS pause_reason TEXT,
  ADD COLUMN IF NOT EXISTS last_error_code TEXT;

CREATE INDEX IF NOT EXISTS idx_langgraph_checkpoint_writes_lookup
  ON langgraph_checkpoint_writes (thread_id, checkpoint_ns, checkpoint_id, idx ASC);
