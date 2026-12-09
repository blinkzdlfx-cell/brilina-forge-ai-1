/**
 * ============================================================================
 * Brilina Forge AI — Read-Only Dry-Run Legacy Credential Exposure Audit
 * ============================================================================
 * Safely inspects historical Neon checkpoints, checkpoint writes, execution
 * records, execution logs, and optional Supabase task projections WITHOUT
 * deleting/updating records or printing raw recovered secrets.
 *
 * Operator guidance:
 *   - Treat any BYOK key previously used before Phase 1A credential isolation
 *     as potentially exposed until verified clean.
 *   - Rotate any flagged provider keys in upstream dashboards and re-save
 *     encrypted keys in Settings.
 *   - Only run destructive SQL cleanup after explicit operator approval.
 */
import { neon } from '@neondatabase/serverless';
import { detectSecretExposures, maskSecretSample } from '../redaction';

export interface LegacyAuditFinding {
  table:
    | 'langgraph_checkpoints'
    | 'langgraph_checkpoint_writes'
    | 'agent_executions'
    | 'execution_logs'
    | 'user_tasks'
    | 'task_events';
  recordRef: string;
  threadId?: string;
  taskId?: string;
  channel?: string;
  exposureKind: string;
  redactedPreview: string;
}

export interface LegacyAuditDataset {
  checkpoints?: Array<{
    threadId: string;
    checkpointNs: string;
    checkpointId: string;
    checkpointData: string;
    metadataData: string;
  }>;
  checkpointWrites?: Array<{
    threadId: string;
    checkpointNs: string;
    checkpointId: string;
    taskId: string;
    idx: number;
    channel: string;
    valueData: string;
  }>;
  executions?: Array<{
    id: string;
    taskId: string;
    threadId: string;
    intermediateOutputs?: unknown;
    errorMessage?: string | null;
    approvalRequest?: unknown;
    finalOutput?: string | null;
  }>;
  executionLogs?: Array<{
    id: string;
    taskId: string;
    nodeName: string;
    message: string;
    metadata?: unknown;
  }>;
  userTasks?: Array<{
    id: string;
    errorMessage?: string | null;
    resultSummary?: string | null;
    approvalPayload?: unknown;
  }>;
  taskEvents?: Array<{
    id: string;
    taskId: string;
    message?: string | null;
    payload?: unknown;
  }>;
}

export interface LegacyExposureReport {
  dryRun: true;
  scannedAt: string;
  storageMode: 'neon-postgres' | 'dataset';
  exposedRecordsCount: number;
  countsByTable: Record<string, number>;
  findings: LegacyAuditFinding[];
  recommendedActions: string[];
}

function decodeEncodedPayload(raw: string): string {
  if (!raw) return '';
  // Try base64 -> UTF-8 first, then fall back cleanly to raw text
  if (/^[A-Za-z0-9+/=]+$/.test(raw) && raw.length % 4 === 0 && raw.length >= 8) {
    try {
      const decoded = Buffer.from(raw, 'base64').toString('utf8');
      if (decoded.includes('{') || decoded.includes('"') || decoded.includes('byok')) {
        return decoded;
      }
    } catch {
      // ignore non-base64 text
    }
  }
  return raw;
}

function checkByokChannelLeak(decodedText: string): Array<{ kind: string; preview: string }> {
  const hits = detectSecretExposures(decodedText);
  try {
    const parsed = JSON.parse(decodedText) as Record<string, unknown>;
    const channels =
      (parsed.channel_values as Record<string, unknown> | undefined) ?? parsed;
    if (channels && typeof channels === 'object' && 'byok' in channels && channels.byok != null) {
      const byokVal = channels.byok as Record<string, unknown> | string;
      const sample =
        typeof byokVal === 'string'
          ? byokVal
          : typeof byokVal?.apiKey === 'string'
            ? byokVal.apiKey
            : JSON.stringify(byokVal);
      hits.push({
        kind: 'byok_state_channel',
        preview: maskSecretSample(sample),
      });
    }
  } catch {
    if (/"byok"\s*:\s*\{[^}]*"apiKey"/i.test(decodedText)) {
      hits.push({
        kind: 'byok_state_channel',
        preview: 'byok...key',
      });
    }
  }
  return hits;
}

/**
 * Pure, read-only scanner over an exported or queried dataset of runtime rows.
 * Never mutates input rows and never prints unmasked credentials.
 */
export function scanLegacyCredentialExposure(
  dataset: LegacyAuditDataset,
  storageMode: 'neon-postgres' | 'dataset' = 'dataset',
): LegacyExposureReport {
  const findings: LegacyAuditFinding[] = [];
  const countsByTable: Record<string, number> = {
    langgraph_checkpoints: 0,
    langgraph_checkpoint_writes: 0,
    agent_executions: 0,
    execution_logs: 0,
    user_tasks: 0,
    task_events: 0,
  };

  for (const row of dataset.checkpoints ?? []) {
    const decodedCp = decodeEncodedPayload(row.checkpointData);
    const decodedMeta = decodeEncodedPayload(row.metadataData);
    const hits = [
      ...checkByokChannelLeak(decodedCp),
      ...detectSecretExposures(decodedMeta),
    ];
    if (hits.length > 0) {
      countsByTable.langgraph_checkpoints += 1;
      findings.push({
        table: 'langgraph_checkpoints',
        recordRef: `${row.threadId}:${row.checkpointNs}:${row.checkpointId}`,
        threadId: row.threadId,
        exposureKind: hits[0].kind,
        redactedPreview: hits[0].preview,
      });
    }
  }

  for (const row of dataset.checkpointWrites ?? []) {
    const decodedVal = decodeEncodedPayload(row.valueData);
    const hits =
      row.channel === 'byok'
        ? [
            {
              kind: 'byok_checkpoint_write',
              preview: maskSecretSample(decodedVal),
            },
          ]
        : detectSecretExposures(decodedVal);
    if (hits.length > 0) {
      countsByTable.langgraph_checkpoint_writes += 1;
      findings.push({
        table: 'langgraph_checkpoint_writes',
        recordRef: `${row.threadId}:${row.checkpointId}:${row.taskId}:${row.idx}`,
        threadId: row.threadId,
        taskId: row.taskId,
        channel: row.channel,
        exposureKind: hits[0].kind,
        redactedPreview: hits[0].preview,
      });
    }
  }

  for (const row of dataset.executions ?? []) {
    const combined = JSON.stringify({
      intermediateOutputs: row.intermediateOutputs ?? null,
      errorMessage: row.errorMessage ?? null,
      approvalRequest: row.approvalRequest ?? null,
      finalOutput: row.finalOutput ?? null,
    });
    const hits = detectSecretExposures(combined);
    if (hits.length > 0) {
      countsByTable.agent_executions += 1;
      findings.push({
        table: 'agent_executions',
        recordRef: row.id,
        threadId: row.threadId,
        taskId: row.taskId,
        exposureKind: hits[0].kind,
        redactedPreview: hits[0].preview,
      });
    }
  }

  for (const row of dataset.executionLogs ?? []) {
    const combined = `${row.message || ''}\n${JSON.stringify(row.metadata ?? {})}`;
    const hits = detectSecretExposures(combined);
    if (hits.length > 0) {
      countsByTable.execution_logs += 1;
      findings.push({
        table: 'execution_logs',
        recordRef: row.id,
        taskId: row.taskId,
        exposureKind: hits[0].kind,
        redactedPreview: hits[0].preview,
      });
    }
  }

  for (const row of dataset.userTasks ?? []) {
    const combined = JSON.stringify({
      errorMessage: row.errorMessage ?? null,
      resultSummary: row.resultSummary ?? null,
      approvalPayload: row.approvalPayload ?? null,
    });
    const hits = detectSecretExposures(combined);
    if (hits.length > 0) {
      countsByTable.user_tasks += 1;
      findings.push({
        table: 'user_tasks',
        recordRef: row.id,
        taskId: row.id,
        exposureKind: hits[0].kind,
        redactedPreview: hits[0].preview,
      });
    }
  }

  for (const row of dataset.taskEvents ?? []) {
    const combined = `${row.message || ''}\n${JSON.stringify(row.payload ?? {})}`;
    const hits = detectSecretExposures(combined);
    if (hits.length > 0) {
      countsByTable.task_events += 1;
      findings.push({
        table: 'task_events',
        recordRef: row.id,
        taskId: row.taskId,
        exposureKind: hits[0].kind,
        redactedPreview: hits[0].preview,
      });
    }
  }

  return {
    dryRun: true,
    scannedAt: new Date().toISOString(),
    storageMode,
    exposedRecordsCount: findings.length,
    countsByTable,
    findings,
    recommendedActions: [
      'Treat any BYOK key used in agent tasks prior to Phase 1A credential isolation as potentially exposed.',
      'Rotate affected provider API keys in upstream provider consoles and re-save encrypted keys in Settings.',
      'Obtain explicit operator approval before running cleanup SQL against flagged Neon checkpoints, checkpoint writes, execution records, or logs.',
    ],
  };
}

/**
 * Executes read-only SELECT queries against Neon PostgreSQL to identify legacy
 * checkpoints, writes, executions, and logs that may contain persisted credentials.
 * Never alters or deletes any rows.
 */
export async function runNeonLegacyExposureAudit(
  env: Record<string, string | undefined> = process.env,
  limitPerTable: number = 1000,
): Promise<LegacyExposureReport> {
  const url = env.NEON_DATABASE_URL?.trim() || env.DATABASE_URL?.trim() || '';
  if (!url) {
    throw new Error(
      'NEON_DATABASE_URL or DATABASE_URL is required to run the read-only Neon legacy exposure audit.',
    );
  }

  const sql = neon(url);
  const safeLimit = Math.min(Math.max(limitPerTable, 1), 5000);

  const [cpRows, writeRows, execRows, logRows] = await Promise.all([
    sql.query(
      `SELECT thread_id, checkpoint_ns, checkpoint_id, checkpoint_data, metadata_data
       FROM langgraph_checkpoints ORDER BY created_at DESC LIMIT $1`,
      [safeLimit],
    ) as Promise<Array<Record<string, unknown>>>,
    sql.query(
      `SELECT thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, value_data
       FROM langgraph_checkpoint_writes ORDER BY created_at DESC LIMIT $1`,
      [safeLimit],
    ) as Promise<Array<Record<string, unknown>>>,
    sql.query(
      `SELECT id, task_id, thread_id, intermediate_outputs, error_message, approval_request, final_output
       FROM agent_executions ORDER BY updated_at DESC LIMIT $1`,
      [safeLimit],
    ) as Promise<Array<Record<string, unknown>>>,
    sql.query(
      `SELECT id, task_id, node_name, message, metadata
       FROM execution_logs ORDER BY created_at DESC LIMIT $1`,
      [safeLimit],
    ) as Promise<Array<Record<string, unknown>>>,
  ]);

  return scanLegacyCredentialExposure(
    {
      checkpoints: cpRows.map((r) => ({
        threadId: String(r.thread_id),
        checkpointNs: String(r.checkpoint_ns ?? ''),
        checkpointId: String(r.checkpoint_id),
        checkpointData: String(r.checkpoint_data ?? ''),
        metadataData: String(r.metadata_data ?? ''),
      })),
      checkpointWrites: writeRows.map((r) => ({
        threadId: String(r.thread_id),
        checkpointNs: String(r.checkpoint_ns ?? ''),
        checkpointId: String(r.checkpoint_id),
        taskId: String(r.task_id),
        idx: Number(r.idx ?? 0),
        channel: String(r.channel ?? ''),
        valueData: String(r.value_data ?? ''),
      })),
      executions: execRows.map((r) => ({
        id: String(r.id),
        taskId: String(r.task_id),
        threadId: String(r.thread_id),
        intermediateOutputs: r.intermediate_outputs,
        errorMessage: r.error_message ? String(r.error_message) : null,
        approvalRequest: r.approval_request,
        finalOutput: r.final_output ? String(r.final_output) : null,
      })),
      executionLogs: logRows.map((r) => ({
        id: String(r.id),
        taskId: String(r.task_id),
        nodeName: String(r.node_name ?? ''),
        message: String(r.message ?? ''),
        metadata: r.metadata,
      })),
    },
    'neon-postgres',
  );
}
