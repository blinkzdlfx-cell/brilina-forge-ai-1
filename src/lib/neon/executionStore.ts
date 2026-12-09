/**
 * ============================================================================
 * Brilina Forge AI — Neon PostgreSQL Agent Execution & Checkpoint Store
 * ============================================================================
 * Neon PostgreSQL stores ONLY agent execution runtime state:
 *   - `agent_executions`
 *   - `agent_subtasks`
 *   - `langgraph_checkpoints`
 *   - `langgraph_checkpoint_writes`
 *   - `execution_logs`
 *
 * Uses `@neondatabase/serverless` HTTP driver (`neon(url).query(...)`) with strict
 * parameterized SQL (`$1, $2, ...`) — safe for Neon Functions (Node 24 Fetch)
 * and serverless scale-to-zero.
 */
import crypto from 'crypto';
import { neon } from '@neondatabase/serverless';
import { redactSecrets, redactUnknown } from '../redaction';
import type {
  AgentApprovalPayload,
  AgentSubtaskSummary,
  AgentTaskStatus,
} from '../types';

export interface StoredAgentExecution {
  id: string;
  taskId: string;
  userId: string;
  threadId: string;
  status: AgentTaskStatus;
  currentNode: string;
  graphVersion?: number;
  taskDossierVersion?: number;
  patternId?: string;
  patternVersion?: number;
  pausedAt?: string | null;
  pauseReason?: string | null;
  lastErrorCode?: string | null;
  plan: AgentSubtaskSummary[];
  repoContext?: Record<string, unknown> | null;
  intermediateOutputs: Record<string, unknown>;
  retryCount: number;
  errorMessage?: string | null;
  approvalRequest?: AgentApprovalPayload | null;
  approvalDecision?: 'approved' | 'rejected' | null;
  finalOutput?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StoredCheckpointRow {
  threadId: string;
  checkpointNs: string;
  checkpointId: string;
  parentCheckpointId: string | null;
  checkpointType: string;
  checkpointData: string;
  metadataType: string;
  metadataData: string;
  createdAt: string;
}

export interface StoredCheckpointWriteRow {
  threadId: string;
  checkpointNs: string;
  checkpointId: string;
  taskId: string;
  idx: number;
  taskPath: string;
  channel: string;
  valueType: string;
  valueData: string;
}

export interface NeonExecutionStore {
  readonly isDurablePostgres: boolean;
  upsertExecution(input: {
    taskId: string;
    userId: string;
    threadId: string;
    status: AgentTaskStatus;
    currentNode: string;
    graphVersion?: number;
    taskDossierVersion?: number;
    patternId?: string;
    patternVersion?: number;
    pausedAt?: string | null;
    pauseReason?: string | null;
    lastErrorCode?: string | null;
    plan?: AgentSubtaskSummary[];
    repoContext?: Record<string, unknown> | null;
    intermediateOutputs?: Record<string, unknown>;
    retryCount?: number;
    errorMessage?: string | null;
    approvalRequest?: AgentApprovalPayload | null;
    approvalDecision?: 'approved' | 'rejected' | null;
    finalOutput?: string | null;
  }): Promise<StoredAgentExecution>;
  getExecutionByTaskId(
    taskId: string,
    userId: string,
  ): Promise<StoredAgentExecution | null>;
  upsertSubtasks(
    executionId: string,
    taskId: string,
    subtasks: AgentSubtaskSummary[],
  ): Promise<void>;
  listSubtasks(taskId: string): Promise<AgentSubtaskSummary[]>;
  appendExecutionLog(entry: {
    executionId: string;
    taskId: string;
    level: 'info' | 'warn' | 'error';
    nodeName: string;
    message: string;
    metadata?: Record<string, unknown>;
  }): Promise<void>;
  putCheckpoint(row: Omit<StoredCheckpointRow, 'createdAt'>): Promise<void>;
  getCheckpoint(params: {
    threadId: string;
    checkpointNs: string;
    checkpointId?: string;
  }): Promise<StoredCheckpointRow | null>;
  listCheckpoints(params: {
    threadId: string;
    checkpointNs?: string;
    beforeCheckpointId?: string;
    limit?: number;
  }): Promise<StoredCheckpointRow[]>;
  putCheckpointWrites(rows: StoredCheckpointWriteRow[]): Promise<void>;
  getCheckpointWrites(params: {
    threadId: string;
    checkpointNs: string;
    checkpointId: string;
  }): Promise<StoredCheckpointWriteRow[]>;
  deleteThreadCheckpoints(threadId: string): Promise<void>;
}

export class DurableStorageUnavailableError extends Error {
  readonly statusCode = 503;

  constructor(
    message: string = 'Durable Neon PostgreSQL storage is unavailable. Configure NEON_DATABASE_URL or DATABASE_URL before executing agent tasks.',
  ) {
    super(message);
    this.name = 'DurableStorageUnavailableError';
  }
}

export function isNeonDatabaseConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  // Neon Functions inject DATABASE_URL automatically. Cloudflare and local
  // runtimes use the explicit NEON_DATABASE_URL binding.
  return Boolean(env.NEON_DATABASE_URL?.trim() || env.DATABASE_URL?.trim());
}

export class SqlNeonExecutionStore implements NeonExecutionStore {
  readonly isDurablePostgres = true;
  private readonly sql: ReturnType<typeof neon>;

  constructor(databaseUrl: string) {
    this.sql = neon(databaseUrl);
  }

  async upsertExecution(input: {
    taskId: string;
    userId: string;
    threadId: string;
    status: AgentTaskStatus;
    currentNode: string;
    graphVersion?: number;
    taskDossierVersion?: number;
    patternId?: string;
    patternVersion?: number;
    pausedAt?: string | null;
    pauseReason?: string | null;
    lastErrorCode?: string | null;
    plan?: AgentSubtaskSummary[];
    repoContext?: Record<string, unknown> | null;
    intermediateOutputs?: Record<string, unknown>;
    retryCount?: number;
    errorMessage?: string | null;
    approvalRequest?: AgentApprovalPayload | null;
    approvalDecision?: 'approved' | 'rejected' | null;
    finalOutput?: string | null;
  }): Promise<StoredAgentExecution> {
    const safeErrorMessage =
      input.errorMessage !== undefined && input.errorMessage !== null
        ? redactSecrets(input.errorMessage)
        : input.errorMessage ?? null;
    const safePauseReason =
      input.pauseReason !== undefined && input.pauseReason !== null
        ? redactSecrets(input.pauseReason)
        : input.pauseReason ?? null;
    const safeFinalOutput =
      input.finalOutput !== undefined && input.finalOutput !== null
        ? redactSecrets(input.finalOutput)
        : input.finalOutput ?? null;
    const safeIntermediate = redactUnknown(input.intermediateOutputs ?? {});
    const safeApprovalRequest = input.approvalRequest
      ? redactUnknown(input.approvalRequest)
      : null;

    const rows = (await this.sql.query(
      `INSERT INTO agent_executions (
         task_id, user_id, thread_id, status, current_node,
         graph_version, task_dossier_version, pattern_id, pattern_version,
         paused_at, pause_reason, last_error_code,
         plan, repo_context, intermediate_outputs, retry_count,
         error_message, approval_request, approval_decision, final_output, updated_at
       ) VALUES (
         $1::uuid, $2, $3, $4, $5,
         COALESCE($6, 2), COALESCE($7, 2), COALESCE($8, '01-prompt-chaining'), COALESCE($9, 1),
         $10::timestamptz, $11, $12,
         $13::jsonb, $14::jsonb, $15::jsonb, $16,
         $17, $18::jsonb, $19, $20, NOW()
       )
       ON CONFLICT (task_id) DO UPDATE SET
         status = EXCLUDED.status,
         current_node = EXCLUDED.current_node,
         graph_version = COALESCE($6, agent_executions.graph_version),
         task_dossier_version = COALESCE($7, agent_executions.task_dossier_version),
         pattern_id = COALESCE($8, agent_executions.pattern_id),
         pattern_version = COALESCE($9, agent_executions.pattern_version),
         paused_at = CASE WHEN $10::timestamptz IS NOT NULL THEN $10::timestamptz WHEN EXCLUDED.status <> 'paused' THEN NULL ELSE agent_executions.paused_at END,
         pause_reason = CASE WHEN $11 IS NOT NULL THEN $11 WHEN EXCLUDED.status <> 'paused' THEN NULL ELSE agent_executions.pause_reason END,
         last_error_code = COALESCE($12, agent_executions.last_error_code),
         plan = COALESCE(EXCLUDED.plan, agent_executions.plan),
         repo_context = COALESCE(EXCLUDED.repo_context, agent_executions.repo_context),
         intermediate_outputs = COALESCE(EXCLUDED.intermediate_outputs, agent_executions.intermediate_outputs),
         retry_count = EXCLUDED.retry_count,
         error_message = EXCLUDED.error_message,
         approval_request = EXCLUDED.approval_request,
         approval_decision = COALESCE(EXCLUDED.approval_decision, agent_executions.approval_decision),
         final_output = COALESCE(EXCLUDED.final_output, agent_executions.final_output),
         updated_at = NOW()
       RETURNING *`,
      [
        input.taskId,
        input.userId,
        input.threadId,
        input.status,
        input.currentNode,
        input.graphVersion ?? null,
        input.taskDossierVersion ?? null,
        input.patternId ?? null,
        input.patternVersion ?? null,
        input.pausedAt ?? null,
        safePauseReason,
        input.lastErrorCode ?? null,
        JSON.stringify(redactUnknown(input.plan ?? [])),
        input.repoContext ? JSON.stringify(redactUnknown(input.repoContext)) : null,
        JSON.stringify(safeIntermediate),
        input.retryCount ?? 0,
        safeErrorMessage,
        safeApprovalRequest ? JSON.stringify(safeApprovalRequest) : null,
        input.approvalDecision ?? null,
        safeFinalOutput,
      ],
    )) as Array<Record<string, unknown>>;

    return mapExecutionRow(rows[0]);
  }

  async getExecutionByTaskId(
    taskId: string,
    userId: string,
  ): Promise<StoredAgentExecution | null> {
    const rows = (await this.sql.query(
      `SELECT * FROM agent_executions WHERE task_id = $1::uuid AND user_id = $2 LIMIT 1`,
      [taskId, userId],
    )) as Array<Record<string, unknown>>;
    return rows[0] ? mapExecutionRow(rows[0]) : null;
  }

  async upsertSubtasks(
    executionId: string,
    taskId: string,
    subtasks: AgentSubtaskSummary[],
  ): Promise<void> {
    for (const s of subtasks) {
      await this.sql.query(
        `INSERT INTO agent_subtasks (
           execution_id, task_id, step_index, title, tool_name, status, attempt, output, error_message,
           started_at, completed_at
         ) VALUES (
           $1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8::jsonb, $9,
           CASE WHEN $6 = 'in_progress' THEN NOW() ELSE NULL END,
           CASE WHEN $6 IN ('completed', 'failed', 'skipped') THEN NOW() ELSE NULL END
         )
         ON CONFLICT (execution_id, step_index) DO UPDATE SET
           title = EXCLUDED.title,
           tool_name = EXCLUDED.tool_name,
           status = EXCLUDED.status,
           attempt = EXCLUDED.attempt,
           output = EXCLUDED.output,
           error_message = EXCLUDED.error_message,
           completed_at = CASE WHEN EXCLUDED.status IN ('completed', 'failed', 'skipped') THEN NOW() ELSE agent_subtasks.completed_at END`,
        [
          executionId,
          taskId,
          s.stepIndex,
          s.title,
          s.toolName ?? null,
          s.status,
          s.attempt,
          s.outputSummary ? JSON.stringify({ summary: s.outputSummary }) : null,
          s.errorMessage ?? null,
        ],
      );
    }
  }

  async listSubtasks(taskId: string): Promise<AgentSubtaskSummary[]> {
    const rows = (await this.sql.query(
      `SELECT step_index, title, tool_name, status, attempt, output, error_message
       FROM agent_subtasks WHERE task_id = $1::uuid ORDER BY step_index ASC`,
      [taskId],
    )) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const out = r.output as { summary?: string } | null;
      return {
        stepIndex: Number(r.step_index),
        title: String(r.title),
        toolName: r.tool_name ? String(r.tool_name) : undefined,
        status: r.status as AgentSubtaskSummary['status'],
        attempt: Number(r.attempt ?? 0),
        outputSummary: out?.summary,
        errorMessage: r.error_message ? String(r.error_message) : undefined,
      };
    });
  }

  async appendExecutionLog(entry: {
    executionId: string;
    taskId: string;
    level: 'info' | 'warn' | 'error';
    nodeName: string;
    message: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    await this.sql.query(
      `INSERT INTO execution_logs (execution_id, task_id, level, node_name, message, metadata)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::jsonb)`,
      [
        entry.executionId,
        entry.taskId,
        entry.level,
        entry.nodeName,
        redactSecrets(entry.message).slice(0, 2000),
        JSON.stringify(redactUnknown(entry.metadata ?? {})),
      ],
    );
  }

  async putCheckpoint(row: Omit<StoredCheckpointRow, 'createdAt'>): Promise<void> {
    await this.sql.query(
      `INSERT INTO langgraph_checkpoints (
         thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id,
         checkpoint_type, checkpoint_data, metadata_type, metadata_data
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (thread_id, checkpoint_ns, checkpoint_id) DO UPDATE SET
         parent_checkpoint_id = EXCLUDED.parent_checkpoint_id,
         checkpoint_type = EXCLUDED.checkpoint_type,
         checkpoint_data = EXCLUDED.checkpoint_data,
         metadata_type = EXCLUDED.metadata_type,
         metadata_data = EXCLUDED.metadata_data`,
      [
        row.threadId,
        row.checkpointNs,
        row.checkpointId,
        row.parentCheckpointId,
        row.checkpointType,
        row.checkpointData,
        row.metadataType,
        row.metadataData,
      ],
    );
  }

  async getCheckpoint(params: {
    threadId: string;
    checkpointNs: string;
    checkpointId?: string;
  }): Promise<StoredCheckpointRow | null> {
    const rows = params.checkpointId
      ? ((await this.sql.query(
          `SELECT * FROM langgraph_checkpoints
           WHERE thread_id = $1 AND checkpoint_ns = $2 AND checkpoint_id = $3
           LIMIT 1`,
          [params.threadId, params.checkpointNs, params.checkpointId],
        )) as Array<Record<string, unknown>>)
      : ((await this.sql.query(
          `SELECT * FROM langgraph_checkpoints
           WHERE thread_id = $1 AND checkpoint_ns = $2
           ORDER BY checkpoint_id DESC
           LIMIT 1`,
          [params.threadId, params.checkpointNs],
        )) as Array<Record<string, unknown>>);

    return rows[0] ? mapCheckpointRow(rows[0]) : null;
  }

  async listCheckpoints(params: {
    threadId: string;
    checkpointNs?: string;
    beforeCheckpointId?: string;
    limit?: number;
  }): Promise<StoredCheckpointRow[]> {
    const clauses = ['thread_id = $1'];
    const args: unknown[] = [params.threadId];

    if (params.checkpointNs !== undefined) {
      args.push(params.checkpointNs);
      clauses.push(`checkpoint_ns = $${args.length}`);
    }
    if (params.beforeCheckpointId) {
      args.push(params.beforeCheckpointId);
      clauses.push(`checkpoint_id < $${args.length}`);
    }
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 100);
    args.push(limit);

    const rows = (await this.sql.query(
      `SELECT * FROM langgraph_checkpoints
       WHERE ${clauses.join(' AND ')}
       ORDER BY checkpoint_id DESC
       LIMIT $${args.length}`,
      args,
    )) as Array<Record<string, unknown>>;

    return rows.map(mapCheckpointRow);
  }

  async putCheckpointWrites(rows: StoredCheckpointWriteRow[]): Promise<void> {
    for (const row of rows) {
      await this.sql.query(
        `INSERT INTO langgraph_checkpoint_writes (
           thread_id, checkpoint_ns, checkpoint_id, task_id, idx,
           task_path, channel, value_type, value_data
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (thread_id, checkpoint_ns, checkpoint_id, task_id, idx) DO UPDATE SET
           task_path = EXCLUDED.task_path,
           channel = EXCLUDED.channel,
           value_type = EXCLUDED.value_type,
           value_data = EXCLUDED.value_data`,
        [
          row.threadId,
          row.checkpointNs,
          row.checkpointId,
          row.taskId,
          row.idx,
          row.taskPath,
          row.channel,
          row.valueType,
          row.valueData,
        ],
      );
    }
  }

  async getCheckpointWrites(params: {
    threadId: string;
    checkpointNs: string;
    checkpointId: string;
  }): Promise<StoredCheckpointWriteRow[]> {
    const rows = (await this.sql.query(
      `SELECT * FROM langgraph_checkpoint_writes
       WHERE thread_id = $1 AND checkpoint_ns = $2 AND checkpoint_id = $3
       ORDER BY idx ASC`,
      [params.threadId, params.checkpointNs, params.checkpointId],
    )) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      threadId: String(r.thread_id),
      checkpointNs: String(r.checkpoint_ns),
      checkpointId: String(r.checkpoint_id),
      taskId: String(r.task_id),
      idx: Number(r.idx),
      taskPath: String(r.task_path ?? ''),
      channel: String(r.channel),
      valueType: String(r.value_type),
      valueData: String(r.value_data),
    }));
  }

  async deleteThreadCheckpoints(threadId: string): Promise<void> {
    await this.sql.query(
      `DELETE FROM langgraph_checkpoint_writes WHERE thread_id = $1`,
      [threadId],
    );
    await this.sql.query(
      `DELETE FROM langgraph_checkpoints WHERE thread_id = $1`,
      [threadId],
    );
  }
}

/**
 * In-memory implementation strictly for automated tests and local fallback when
 * `NEON_DATABASE_URL` / `DATABASE_URL` is not configured.
 */
export class InMemoryNeonExecutionStore implements NeonExecutionStore {
  readonly isDurablePostgres = false;
  private executions = new Map<string, StoredAgentExecution>();
  private subtasksByTask = new Map<string, AgentSubtaskSummary[]>();
  private checkpoints = new Map<string, StoredCheckpointRow>();
  private writes = new Map<string, StoredCheckpointWriteRow>();
  public logs: Array<{
    executionId: string;
    taskId: string;
    level: 'info' | 'warn' | 'error';
    nodeName: string;
    message: string;
    metadata?: Record<string, unknown>;
  }> = [];

  async upsertExecution(input: {
    taskId: string;
    userId: string;
    threadId: string;
    status: AgentTaskStatus;
    currentNode: string;
    graphVersion?: number;
    taskDossierVersion?: number;
    patternId?: string;
    patternVersion?: number;
    pausedAt?: string | null;
    pauseReason?: string | null;
    lastErrorCode?: string | null;
    plan?: AgentSubtaskSummary[];
    repoContext?: Record<string, unknown> | null;
    intermediateOutputs?: Record<string, unknown>;
    retryCount?: number;
    errorMessage?: string | null;
    approvalRequest?: AgentApprovalPayload | null;
    approvalDecision?: 'approved' | 'rejected' | null;
    finalOutput?: string | null;
  }): Promise<StoredAgentExecution> {
    const existing = this.executions.get(input.taskId);
    const now = new Date().toISOString();
    const record: StoredAgentExecution = {
      id: existing?.id ?? crypto.randomUUID(),
      taskId: input.taskId,
      userId: input.userId,
      threadId: input.threadId,
      status: input.status,
      currentNode: input.currentNode,
      graphVersion: input.graphVersion ?? existing?.graphVersion ?? 2,
      taskDossierVersion: input.taskDossierVersion ?? existing?.taskDossierVersion ?? 2,
      patternId: input.patternId ?? existing?.patternId ?? '01-prompt-chaining',
      patternVersion: input.patternVersion ?? existing?.patternVersion ?? 1,
      pausedAt:
        input.pausedAt !== undefined
          ? input.pausedAt
          : input.status === 'paused'
            ? existing?.pausedAt ?? now
            : null,
      pauseReason:
        input.pauseReason !== undefined
          ? input.pauseReason
            ? redactSecrets(input.pauseReason)
            : null
          : input.status === 'paused'
            ? existing?.pauseReason ?? null
            : null,
      lastErrorCode:
        input.lastErrorCode !== undefined
          ? input.lastErrorCode
          : existing?.lastErrorCode ?? null,
      plan: redactUnknown(input.plan ?? existing?.plan ?? []),
      repoContext: redactUnknown(input.repoContext ?? existing?.repoContext ?? null),
      intermediateOutputs: redactUnknown(
        input.intermediateOutputs ?? existing?.intermediateOutputs ?? {},
      ),
      retryCount: input.retryCount ?? existing?.retryCount ?? 0,
      errorMessage:
        input.errorMessage !== undefined
          ? input.errorMessage !== null
            ? redactSecrets(input.errorMessage)
            : null
          : existing?.errorMessage ?? null,
      approvalRequest:
        input.approvalRequest !== undefined
          ? input.approvalRequest
            ? redactUnknown(input.approvalRequest)
            : null
          : existing?.approvalRequest ?? null,
      approvalDecision:
        input.approvalDecision !== undefined
          ? input.approvalDecision
          : existing?.approvalDecision ?? null,
      finalOutput:
        input.finalOutput !== undefined
          ? input.finalOutput !== null
            ? redactSecrets(input.finalOutput)
            : null
          : existing?.finalOutput ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.executions.set(input.taskId, record);
    return record;
  }

  async getExecutionByTaskId(
    taskId: string,
    userId: string,
  ): Promise<StoredAgentExecution | null> {
    const rec = this.executions.get(taskId);
    if (!rec || rec.userId !== userId) return null;
    return rec;
  }

  async upsertSubtasks(
    _executionId: string,
    taskId: string,
    subtasks: AgentSubtaskSummary[],
  ): Promise<void> {
    this.subtasksByTask.set(taskId, redactUnknown([...subtasks]));
  }

  async listSubtasks(taskId: string): Promise<AgentSubtaskSummary[]> {
    return this.subtasksByTask.get(taskId) ?? [];
  }

  async appendExecutionLog(entry: {
    executionId: string;
    taskId: string;
    level: 'info' | 'warn' | 'error';
    nodeName: string;
    message: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    this.logs.push({
      ...entry,
      message: redactSecrets(entry.message),
      metadata: entry.metadata ? redactUnknown(entry.metadata) : undefined,
    });
  }

  private cpKey(threadId: string, ns: string, cpId: string): string {
    return `${threadId}::${ns}::${cpId}`;
  }

  async putCheckpoint(row: Omit<StoredCheckpointRow, 'createdAt'>): Promise<void> {
    this.checkpoints.set(
      this.cpKey(row.threadId, row.checkpointNs, row.checkpointId),
      { ...row, createdAt: new Date().toISOString() },
    );
  }

  async getCheckpoint(params: {
    threadId: string;
    checkpointNs: string;
    checkpointId?: string;
  }): Promise<StoredCheckpointRow | null> {
    if (params.checkpointId) {
      return (
        this.checkpoints.get(
          this.cpKey(params.threadId, params.checkpointNs, params.checkpointId),
        ) ?? null
      );
    }
    const matches = Array.from(this.checkpoints.values())
      .filter(
        (c) =>
          c.threadId === params.threadId &&
          c.checkpointNs === params.checkpointNs,
      )
      .sort((a, b) => (a.checkpointId < b.checkpointId ? 1 : -1));
    return matches[0] ?? null;
  }

  async listCheckpoints(params: {
    threadId: string;
    checkpointNs?: string;
    beforeCheckpointId?: string;
    limit?: number;
  }): Promise<StoredCheckpointRow[]> {
    return Array.from(this.checkpoints.values())
      .filter((c) => {
        if (c.threadId !== params.threadId) return false;
        if (
          params.checkpointNs !== undefined &&
          c.checkpointNs !== params.checkpointNs
        ) {
          return false;
        }
        if (
          params.beforeCheckpointId &&
          c.checkpointId >= params.beforeCheckpointId
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => (a.checkpointId < b.checkpointId ? 1 : -1))
      .slice(0, params.limit ?? 20);
  }

  async putCheckpointWrites(rows: StoredCheckpointWriteRow[]): Promise<void> {
    for (const row of rows) {
      const k = `${row.threadId}::${row.checkpointNs}::${row.checkpointId}::${row.taskId}::${row.idx}`;
      this.writes.set(k, row);
    }
  }

  async getCheckpointWrites(params: {
    threadId: string;
    checkpointNs: string;
    checkpointId: string;
  }): Promise<StoredCheckpointWriteRow[]> {
    return Array.from(this.writes.values())
      .filter(
        (w) =>
          w.threadId === params.threadId &&
          w.checkpointNs === params.checkpointNs &&
          w.checkpointId === params.checkpointId,
      )
      .sort((a, b) => a.idx - b.idx);
  }

  async deleteThreadCheckpoints(threadId: string): Promise<void> {
    for (const key of Array.from(this.checkpoints.keys())) {
      if (key.startsWith(`${threadId}::`)) this.checkpoints.delete(key);
    }
    for (const key of Array.from(this.writes.keys())) {
      if (key.startsWith(`${threadId}::`)) this.writes.delete(key);
    }
  }
}

let cachedNeonUrl = '';
let cachedStore: NeonExecutionStore | null = null;

/**
 * Returns a durable Neon PostgreSQL execution store, failing closed if
 * `NEON_DATABASE_URL` and `DATABASE_URL` are not configured.
 */
export function requireDurableNeonExecutionStore(
  env: Record<string, string | undefined> = process.env,
): SqlNeonExecutionStore {
  const url = env.NEON_DATABASE_URL?.trim() || env.DATABASE_URL?.trim() || '';
  if (!url) {
    throw new DurableStorageUnavailableError();
  }
  if (!cachedStore || cachedNeonUrl !== url || !cachedStore.isDurablePostgres) {
    cachedNeonUrl = url;
    cachedStore = new SqlNeonExecutionStore(url);
  }
  return cachedStore as SqlNeonExecutionStore;
}

/**
 * Returns the durable Neon store when configured. Never silently falls back
 * to volatile in-memory storage unless `options.allowInMemoryForTest === true`
 * is explicitly passed by an automated test harness.
 */
export function getNeonExecutionStore(
  env: Record<string, string | undefined> = process.env,
  options?: { allowInMemoryForTest?: boolean },
): NeonExecutionStore {
  const url = env.NEON_DATABASE_URL?.trim() || env.DATABASE_URL?.trim() || '';
  if (url) {
    return requireDurableNeonExecutionStore(env);
  }
  if (options?.allowInMemoryForTest) {
    if (!cachedStore || cachedStore.isDurablePostgres) {
      cachedStore = new InMemoryNeonExecutionStore();
    }
    return cachedStore;
  }
  throw new DurableStorageUnavailableError();
}

function mapExecutionRow(r: Record<string, unknown>): StoredAgentExecution {
  return {
    id: String(r.id),
    taskId: String(r.task_id),
    userId: String(r.user_id),
    threadId: String(r.thread_id),
    status: r.status as AgentTaskStatus,
    currentNode: String(r.current_node),
    graphVersion: r.graph_version !== undefined ? Number(r.graph_version) : 1,
    taskDossierVersion: r.task_dossier_version !== undefined ? Number(r.task_dossier_version) : 1,
    patternId: r.pattern_id ? String(r.pattern_id) : undefined,
    patternVersion: r.pattern_version !== undefined ? Number(r.pattern_version) : 1,
    pausedAt: r.paused_at ? String(r.paused_at) : null,
    pauseReason: r.pause_reason ? String(r.pause_reason) : null,
    lastErrorCode: r.last_error_code ? String(r.last_error_code) : null,
    plan: Array.isArray(r.plan) ? (r.plan as AgentSubtaskSummary[]) : [],
    repoContext: (r.repo_context as Record<string, unknown> | null) ?? null,
    intermediateOutputs:
      (r.intermediate_outputs as Record<string, unknown>) ?? {},
    retryCount: Number(r.retry_count ?? 0),
    errorMessage: r.error_message ? String(r.error_message) : null,
    approvalRequest:
      (r.approval_request as AgentApprovalPayload | null) ?? null,
    approvalDecision:
      (r.approval_decision as 'approved' | 'rejected' | null) ?? null,
    finalOutput: r.final_output ? String(r.final_output) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapCheckpointRow(r: Record<string, unknown>): StoredCheckpointRow {
  return {
    threadId: String(r.thread_id),
    checkpointNs: String(r.checkpoint_ns ?? ''),
    checkpointId: String(r.checkpoint_id),
    parentCheckpointId: r.parent_checkpoint_id
      ? String(r.parent_checkpoint_id)
      : null,
    checkpointType: String(r.checkpoint_type),
    checkpointData: String(r.checkpoint_data),
    metadataType: String(r.metadata_type),
    metadataData: String(r.metadata_data),
    createdAt: String(r.created_at ?? new Date().toISOString()),
  };
}
