-- ============================================================================
-- Brilina Forge AI — Phase 2 Additive Neon Migration
-- ============================================================================
-- Durable execution primitives:
--   1. execution_artifacts (immutable content-addressed outputs/proposals outside graph state)
--   2. task_budget_reservations (atomic parallel/nested budget reservations & expiry)
--   3. llm_calls (durable model-call journal: prepared -> executing -> succeeded/failed/outcome_unknown)
--   4. tool_receipts (durable idempotent GitHub/tool receipts with lease & fencing token)
--   5. github_proposals (immutable proposal payloads bound to exact content hashes)
-- ============================================================================

CREATE TABLE IF NOT EXISTS execution_artifacts (
  artifact_id TEXT PRIMARY KEY,
  task_id UUID NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  content_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_execution_artifacts_task
  ON execution_artifacts (task_id, created_at DESC);

CREATE TABLE IF NOT EXISTS task_budget_reservations (
  reservation_id TEXT PRIMARY KEY,
  task_id UUID NOT NULL,
  scope_id TEXT NOT NULL,
  parent_scope_id TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  max_calls INTEGER NOT NULL,
  max_tokens INTEGER NOT NULL,
  used_calls INTEGER NOT NULL DEFAULT 0,
  used_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_tokens INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'cancelled', 'expired')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_budget_reservations_task_scope
  ON task_budget_reservations (task_id, scope_id, status);

CREATE TABLE IF NOT EXISTS llm_calls (
  call_id TEXT PRIMARY KEY,
  task_id UUID NOT NULL,
  step_node TEXT NOT NULL,
  call_sequence INTEGER NOT NULL,
  branch_or_role TEXT NOT NULL DEFAULT 'primary',
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  credential_source TEXT NOT NULL DEFAULT 'unknown',
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('prepared', 'executing', 'succeeded', 'failed', 'outcome_unknown')),
  reserved_tokens INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  thinking_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  usage_source TEXT NOT NULL DEFAULT 'unknown' CHECK (usage_source IN ('reported', 'estimated', 'unknown')),
  result_artifact_id TEXT,
  error_code TEXT,
  error_message TEXT,
  skill_hashes JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_llm_calls_task_seq
  ON llm_calls (task_id, call_sequence ASC);

CREATE TABLE IF NOT EXISTS tool_receipts (
  operation_id TEXT PRIMARY KEY,
  task_id UUID NOT NULL,
  user_id TEXT NOT NULL,
  step_node TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  repo TEXT,
  base_branch TEXT,
  target_branch TEXT,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('prepared', 'executing', 'succeeded', 'failed', 'outcome_unknown')),
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  fencing_token BIGINT NOT NULL DEFAULT 1,
  expected_head_sha TEXT,
  commit_sha TEXT,
  pr_number INTEGER,
  pr_url TEXT,
  result_json JSONB,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (task_id, step_node, request_hash)
);

CREATE INDEX IF NOT EXISTS idx_tool_receipts_task
  ON tool_receipts (task_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS github_proposals (
  proposal_id TEXT PRIMARY KEY,
  proposal_version INTEGER NOT NULL DEFAULT 1,
  task_id UUID NOT NULL,
  user_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  target_branch TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('branch-commit', 'pull-request')),
  permission_level TEXT NOT NULL,
  commit_message TEXT NOT NULL,
  pr_title TEXT,
  pr_body TEXT,
  proposal_hash TEXT NOT NULL,
  files_json JSONB NOT NULL,
  artifact_id TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_github_proposals_task
  ON github_proposals (task_id, created_at DESC);
