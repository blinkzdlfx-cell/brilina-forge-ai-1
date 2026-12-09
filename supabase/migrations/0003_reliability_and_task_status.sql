-- ============================================================================
-- Brilina Forge AI — Phase 1B Additive Supabase Migration
-- ============================================================================
-- Additive only; safe on already-applied environments.
--   1. Widen user_tasks.status CHECK constraint to support 'paused'
--   2. Extend usage_logs with task_id, thinking_tokens, usage_source, step_node
-- ============================================================================

DO $$
DECLARE
  c_name TEXT;
BEGIN
  SELECT conname INTO c_name
  FROM pg_constraint
  WHERE conrelid = 'public.user_tasks'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) ILIKE '%status%';

  IF c_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.user_tasks DROP CONSTRAINT %I;', c_name);
  END IF;
END $$;

ALTER TABLE public.user_tasks
  ADD CONSTRAINT user_tasks_status_check CHECK (
    status IN (
      'task_created',
      'planning',
      'subtask_started',
      'subtask_completed',
      'paused',
      'waiting_for_approval',
      'verifying',
      'completed',
      'failed',
      'cancelled'
    )
  );

ALTER TABLE public.usage_logs
  ADD COLUMN IF NOT EXISTS task_id UUID REFERENCES public.user_tasks(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS thinking_tokens INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS usage_source TEXT NOT NULL DEFAULT 'reported',
  ADD COLUMN IF NOT EXISTS step_node TEXT;

CREATE INDEX IF NOT EXISTS idx_usage_logs_task_id
  ON public.usage_logs (task_id)
  WHERE task_id IS NOT NULL;
