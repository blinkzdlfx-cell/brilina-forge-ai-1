/**
 * ============================================================================
 * Brilina Forge AI — Atomic Task Budgets & Nested Child Scope Reservations
 * ============================================================================
 * Separates Brilina task execution budgets strictly from external provider quotas:
 *   - Default ceilings: 12 LLM calls, 60,000 tokens, parallelism 1 (max 2),
 *     nested depth 2, 1 automatic retry
 *   - Conditional atomic reservations for parallel branches & child scopes
 *   - Refunds unused child allocation ONLY after child completion/cancel
 *   - Reservation expiry & crash reconciliation
 */
import crypto from 'crypto';
import type { DetailedTokenUsage, UsageSource } from '../lib/ai/errors';

export interface TaskBudgetConfig {
  maxCalls: number;
  maxTokens: number;
  maxParallelism: number; // default 1, max 2
  maxDepth: number; // default 2
  maxAutoRetries: number; // default 1
  maxDurationMs: number;
}

export const DEFAULT_TASK_BUDGET: TaskBudgetConfig = {
  maxCalls: 12,
  maxTokens: 60_000,
  maxParallelism: 1,
  maxDepth: 2,
  maxAutoRetries: 1,
  maxDurationMs: 180_000,
};

export interface BudgetScopeState {
  reservationId: string;
  taskId: string;
  scopeId: string;
  parentScopeId?: string;
  depth: number;
  maxCalls: number;
  maxTokens: number;
  reservedCalls: number;
  reservedTokens: number;
  usedCalls: number;
  usedTokens: number;
  reportedTokens: number;
  estimatedTokens: number;
  unknownUsageCalls: number;
  status: 'active' | 'completed' | 'cancelled' | 'expired';
  expiresAtMs: number;
}

export class BudgetExceededError extends Error {
  readonly code = 'budget_exceeded';
  constructor(message: string) {
    super(message);
    this.name = 'BudgetExceededError';
  }
}

export class TaskBudgetLedger {
  private readonly scopes = new Map<string, BudgetScopeState>();
  readonly config: TaskBudgetConfig;
  private readonly rootScopeId = 'root';

  constructor(
    public readonly taskId: string,
    overrides: Partial<TaskBudgetConfig> = {},
    nowMs: number = Date.now(),
  ) {
    this.config = {
      maxCalls: overrides.maxCalls ?? DEFAULT_TASK_BUDGET.maxCalls,
      maxTokens: overrides.maxTokens ?? DEFAULT_TASK_BUDGET.maxTokens,
      maxParallelism: Math.min(Math.max(overrides.maxParallelism ?? DEFAULT_TASK_BUDGET.maxParallelism, 1), 2),
      maxDepth: Math.min(Math.max(overrides.maxDepth ?? DEFAULT_TASK_BUDGET.maxDepth, 0), 2),
      maxAutoRetries: Math.min(Math.max(overrides.maxAutoRetries ?? DEFAULT_TASK_BUDGET.maxAutoRetries, 0), 3),
      maxDurationMs: overrides.maxDurationMs ?? DEFAULT_TASK_BUDGET.maxDurationMs,
    };
    this.scopes.set(this.rootScopeId, {
      reservationId: `res-root-${taskId.slice(0, 8)}`,
      taskId,
      scopeId: this.rootScopeId,
      depth: 0,
      maxCalls: this.config.maxCalls,
      maxTokens: this.config.maxTokens,
      reservedCalls: 0,
      reservedTokens: 0,
      usedCalls: 0,
      usedTokens: 0,
      reportedTokens: 0,
      estimatedTokens: 0,
      unknownUsageCalls: 0,
      status: 'active',
      expiresAtMs: nowMs + this.config.maxDurationMs,
    });
  }

  getScope(scopeId: string = 'root'): BudgetScopeState {
    const scope = this.scopes.get(scopeId);
    if (!scope) {
      throw new BudgetExceededError(`Unknown budget scope "${scopeId}".`);
    }
    return { ...scope };
  }

  getRemaining(scopeId: string = 'root'): { calls: number; tokens: number } {
    const s = this.getScope(scopeId);
    return {
      calls: Math.max(0, s.maxCalls - s.usedCalls - s.reservedCalls),
      tokens: Math.max(0, s.maxTokens - s.usedTokens - s.reservedTokens),
    };
  }

  /**
   * Atomically reserves capacity in a parent scope for a nested child agent or
   * parallel branch. Rejects if depth > maxDepth or remaining capacity cannot cover it.
   */
  reserveChildScope(params: {
    parentScopeId?: string;
    childScopeId: string;
    calls: number;
    tokens: number;
    ttlMs?: number;
    nowMs?: number;
  }): BudgetScopeState {
    const now = params.nowMs ?? Date.now();
    this.reconcileExpired(now);

    const parentId = params.parentScopeId ?? 'root';
    const parent = this.scopes.get(parentId);
    if (!parent || parent.status !== 'active') {
      throw new BudgetExceededError(`Parent budget scope "${parentId}" is not active.`);
    }

    const nextDepth = parent.depth + 1;
    if (nextDepth > this.config.maxDepth) {
      throw new BudgetExceededError(
        `Nested delegation depth ${nextDepth} exceeds maxDepth=${this.config.maxDepth}.`,
      );
    }

    if (params.calls <= 0 || params.tokens <= 0) {
      throw new BudgetExceededError('Child reservation calls and tokens must be positive.');
    }

    const activeParallelCount = Array.from(this.scopes.values()).filter(
      (s) => s.parentScopeId === parentId && s.status === 'active',
    ).length;
    if (activeParallelCount >= this.config.maxParallelism && params.calls > 0) {
      // Allow sequential reuse after settlement, forbid oversubscribing active concurrency
      if (this.config.maxParallelism === 1 && activeParallelCount >= 1) {
        throw new BudgetExceededError(
          `Active parallel branch limit (${this.config.maxParallelism}) reached in scope "${parentId}".`,
        );
      }
      if (activeParallelCount >= this.config.maxParallelism) {
        throw new BudgetExceededError(
          `Active parallel branch limit (${this.config.maxParallelism}) reached in scope "${parentId}".`,
        );
      }
    }

    const availCalls = parent.maxCalls - parent.usedCalls - parent.reservedCalls;
    const availTokens = parent.maxTokens - parent.usedTokens - parent.reservedTokens;
    if (params.calls > availCalls || params.tokens > availTokens) {
      throw new BudgetExceededError(
        `Insufficient budget in "${parentId}": requested (${params.calls} calls, ${params.tokens} tokens), available (${availCalls} calls, ${availTokens} tokens).`,
      );
    }

    parent.reservedCalls += params.calls;
    parent.reservedTokens += params.tokens;

    const child: BudgetScopeState = {
      reservationId: `res-${crypto.randomUUID().slice(0, 10)}`,
      taskId: this.taskId,
      scopeId: params.childScopeId,
      parentScopeId: parentId,
      depth: nextDepth,
      maxCalls: params.calls,
      maxTokens: params.tokens,
      reservedCalls: 0,
      reservedTokens: 0,
      usedCalls: 0,
      usedTokens: 0,
      reportedTokens: 0,
      estimatedTokens: 0,
      unknownUsageCalls: 0,
      status: 'active',
      expiresAtMs: now + (params.ttlMs ?? 60_000),
    };
    this.scopes.set(params.childScopeId, child);
    return { ...child };
  }

  /**
   * Reserves an estimated token allowance immediately before executing one model call.
   */
  reserveModelCall(params: {
    scopeId?: string;
    estimatedTokens: number;
    nowMs?: number;
  }): number {
    const now = params.nowMs ?? Date.now();
    this.reconcileExpired(now);

    const scopeId = params.scopeId ?? 'root';
    const scope = this.scopes.get(scopeId);
    if (!scope || scope.status !== 'active') {
      throw new BudgetExceededError(`Budget scope "${scopeId}" is not active.`);
    }

    const reserveTokens = Math.max(1, Math.ceil(params.estimatedTokens));
    const availCalls = scope.maxCalls - scope.usedCalls - scope.reservedCalls;
    const availTokens = scope.maxTokens - scope.usedTokens - scope.reservedTokens;
    if (availCalls < 1) {
      throw new BudgetExceededError(
        `LLM call limit (${scope.maxCalls}) reached for scope "${scopeId}".`,
      );
    }
    if (reserveTokens > availTokens) {
      throw new BudgetExceededError(
        `Token budget exhausted in scope "${scopeId}": needed ${reserveTokens}, available ${availTokens}.`,
      );
    }

    scope.reservedCalls += 1;
    scope.reservedTokens += reserveTokens;
    return reserveTokens;
  }

  /**
   * Settles a previously reserved model call with actual reported/estimated/unknown usage.
   */
  settleModelCall(params: {
    scopeId?: string;
    reservedTokens: number;
    usage?: DetailedTokenUsage;
    fallbackEstimatedTokens: number;
  }): { totalRecordedTokens: number; source: UsageSource } {
    const scopeId = params.scopeId ?? 'root';
    const scope = this.scopes.get(scopeId);
    if (!scope) {
      throw new BudgetExceededError(`Budget scope "${scopeId}" not found during settlement.`);
    }

    scope.reservedCalls = Math.max(0, scope.reservedCalls - 1);
    scope.reservedTokens = Math.max(0, scope.reservedTokens - params.reservedTokens);
    scope.usedCalls += 1;

    const source: UsageSource = params.usage?.source ?? 'unknown';
    let billedTokens = params.fallbackEstimatedTokens;
    if (params.usage && params.usage.source === 'reported' && params.usage.totalTokens > 0) {
      billedTokens = params.usage.totalTokens;
      scope.reportedTokens += billedTokens;
    } else if (params.usage && params.usage.source === 'estimated' && params.usage.totalTokens > 0) {
      billedTokens = params.usage.totalTokens;
      scope.estimatedTokens += billedTokens;
    } else {
      scope.unknownUsageCalls += 1;
      scope.estimatedTokens += billedTokens;
    }

    scope.usedTokens += billedTokens;
    return { totalRecordedTokens: billedTokens, source };
  }

  /**
   * Finalizes a child scope (`completed` or `cancelled`) and refunds ONLY the
   * genuinely unused remainder back to its parent scope.
   */
  settleChildScope(
    childScopeId: string,
    terminalStatus: 'completed' | 'cancelled',
  ): void {
    const child = this.scopes.get(childScopeId);
    if (!child || child.status !== 'active') return;

    child.status = terminalStatus;
    if (child.parentScopeId) {
      const parent = this.scopes.get(child.parentScopeId);
      if (parent) {
        parent.reservedCalls = Math.max(0, parent.reservedCalls - child.maxCalls);
        parent.reservedTokens = Math.max(0, parent.reservedTokens - child.maxTokens);
        parent.usedCalls += child.usedCalls;
        parent.usedTokens += child.usedTokens;
        parent.reportedTokens += child.reportedTokens;
        parent.estimatedTokens += child.estimatedTokens;
        parent.unknownUsageCalls += child.unknownUsageCalls;
      }
    }
  }

  /**
   * Reconciles expired child reservations after a worker crash or lease timeout.
   * Consumed calls/tokens remain spent; unspent remainder returns to parent.
   */
  reconcileExpired(nowMs: number = Date.now()): number {
    let reconciled = 0;
    for (const scope of this.scopes.values()) {
      if (scope.parentScopeId && scope.status === 'active' && nowMs >= scope.expiresAtMs) {
        scope.status = 'expired';
        const parent = this.scopes.get(scope.parentScopeId);
        if (parent) {
          parent.reservedCalls = Math.max(0, parent.reservedCalls - scope.maxCalls);
          parent.reservedTokens = Math.max(0, parent.reservedTokens - scope.maxTokens);
          parent.usedCalls += scope.usedCalls;
          parent.usedTokens += scope.usedTokens;
          parent.reportedTokens += scope.reportedTokens;
          parent.estimatedTokens += scope.estimatedTokens;
          parent.unknownUsageCalls += scope.unknownUsageCalls;
        }
        reconciled += 1;
      }
    }
    return reconciled;
  }
}
