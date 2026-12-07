-- ============================================================================
-- Brilina Forge AI — Neon PostgreSQL Agent Execution & LangGraph Schema
-- ============================================================================
-- Neon PostgreSQL stores ONLY agent execution state:
--   - `agent_executions` (linked to verified Supabase `user_id` & `task_id`)
--   - `agent_subtasks` (step-level progress, attempts, tool outputs)
--   - `langgraph_checkpoints` (LangGraph.js BaseCheckpointSaver persistence)
--   - `langgraph_checkpoint_writes` (LangGraph.js pending superstep writes)
--   - `execution_logs` (structured agent telemetry / failure diagnostics)
--
-- User accounts, conversations, settings, encrypted BYOK keys, and file
-- metadata live strictly in Supabase PostgreSQL (`supabase/migrations/`).
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Agent Executions
CREATE TABLE IF NOT EXISTS agent_executions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  thread_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'task_created',
  current_node TEXT NOT NULL DEFAULT 'analyzeRequest',
  plan JSONB NOT NULL DEFAULT '[]'::jsonb,
  repo_context JSONB,
  intermediate_outputs JSONB NOT NULL DEFAULT '{}'::jsonb,
  retry_count INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  approval_request JSONB,
  approval_decision TEXT CHECK (approval_decision IN ('approved', 'rejected')),
  final_output TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_executions_user_updated
  ON agent_executions (user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_executions_task_id
  ON agent_executions (task_id);

-- 2. Agent Subtasks
CREATE TABLE IF NOT EXISTS agent_subtasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id UUID NOT NULL REFERENCES agent_executions(id) ON DELETE CASCADE,
  task_id UUID NOT NULL,
  step_index INTEGER NOT NULL,
  title TEXT NOT NULL,
  tool_name TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'in_progress', 'completed', 'failed', 'skipped', 'waiting_for_approval')
  ),
  attempt INTEGER NOT NULL DEFAULT 0,
  output JSONB,
  error_message TEXT,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  UNIQUE (execution_id, step_index)
);

CREATE INDEX IF NOT EXISTS idx_agent_subtasks_task
  ON agent_subtasks (task_id, step_index ASC);

-- 3. LangGraph Checkpoints (BaseCheckpointSaver persistence)
CREATE TABLE IF NOT EXISTS langgraph_checkpoints (
  thread_id TEXT NOT NULL,
  checkpoint_ns TEXT NOT NULL DEFAULT '',
  checkpoint_id TEXT NOT NULL,
  parent_checkpoint_id TEXT,
  checkpoint_type TEXT NOT NULL,
  checkpoint_data TEXT NOT NULL,
  metadata_type TEXT NOT NULL,
  metadata_data TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
);

CREATE INDEX IF NOT EXISTS idx_langgraph_checkpoints_lookup
  ON langgraph_checkpoints (thread_id, checkpoint_ns, checkpoint_id DESC);

-- 4. LangGraph Pending Superstep Writes
CREATE TABLE IF NOT EXISTS langgraph_checkpoint_writes (
  thread_id TEXT NOT NULL,
  checkpoint_ns TEXT NOT NULL DEFAULT '',
  checkpoint_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  task_path TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL,
  value_type TEXT NOT NULL,
  value_data TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
);

-- 5. Execution Diagnostic Logs
CREATE TABLE IF NOT EXISTS execution_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id UUID NOT NULL REFERENCES agent_executions(id) ON DELETE CASCADE,
  task_id UUID NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('info', 'warn', 'error')),
  node_name TEXT NOT NULL,
  message TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_execution_logs_task_created
  ON execution_logs (task_id, created_at ASC);
