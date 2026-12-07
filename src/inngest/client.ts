/**
 * ============================================================================
 * Brilina Forge AI — Official Inngest Durable Workflow Client
 * ============================================================================
 * Coordinates durable, retryable, concurrent-limited background agent tasks
 * across Supabase (task status + Realtime) and Neon (LangGraph checkpoints).
 */
import { Inngest } from 'inngest';

export interface BrilinaTaskRequestedEvent {
  name: 'brilina/task.requested';
  data: {
    taskId: string;
    userId: string;
    threadId: string;
    idempotencyKey: string;
    prompt: string;
    provider: 'gemini' | 'groq' | 'cloudflare' | 'huggingface';
    model: string;
    githubRepo?: string;
    githubBranch?: string;
    installationId?: number;
    permissionLevel:
      | 'read-only'
      | 'propose-changes'
      | 'branch-commit'
      | 'pull-request';
  };
}

export interface BrilinaTaskApprovalEvent {
  name: 'brilina/task.approval';
  data: {
    taskId: string;
    userId: string;
    decision: 'approved' | 'rejected';
    decidedAt: string;
  };
}

export interface BrilinaTaskCancelledEvent {
  name: 'brilina/task.cancelled';
  data: {
    taskId: string;
    userId: string;
    cancelledAt: string;
  };
}

export function isInngestConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(
    env.INNGEST_EVENT_KEY?.trim() ||
      env.INNGEST_SIGNING_KEY?.trim() ||
      env.INNGEST_BASE_URL?.trim() ||
      env.INNGEST_DEV?.trim(),
  );
}

export const inngest = new Inngest({
  id: 'brilina-forge-ai',
  name: 'Brilina Forge AI',
  ...(process.env.INNGEST_EVENT_KEY?.trim()
    ? { eventKey: process.env.INNGEST_EVENT_KEY.trim() }
    : {}),
});
