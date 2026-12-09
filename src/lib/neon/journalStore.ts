/**
 * ============================================================================
 * Brilina Forge AI — Durable LLM Call Journal, Tool Receipts & Proposal Store
 * ============================================================================
 * Provides SQL (Neon PostgreSQL) and in-memory implementations for:
 *   1. `llm_calls` durable model-call journal
 *   2. `tool_receipts` durable GitHub write receipts with atomic claim, lease,
 *      and fencing token protection
 *   3. `github_proposals` immutable proposal storage for approval binding
 *   4. `execution_artifacts` storage backing `AgentArtifactStore`
 */
import crypto from 'crypto';
import { neon } from '@neondatabase/serverless';
import type {
  AgentArtifactStore,
  ArtifactReference,
  StoredExecutionArtifact,
} from '../../agent/dossier';
import { canonicalStringify } from '../../agent/dossier';
import type { ProviderErrorCode, UsageSource } from '../ai/errors';
import { redactSecrets, redactUnknown } from '../redaction';
import type { AIModelId, AIProviderId, GitHubPermissionLevel } from '../types';

export type CallJournalStatus =
  | 'prepared'
  | 'executing'
  | 'succeeded'
  | 'failed'
  | 'outcome_unknown';

export interface LlmCallRecord {
  callId: string;
  taskId: string;
  stepNode: string;
  callSequence: number;
  branchOrRole: string;
  provider: AIProviderId;
  model: AIModelId;
  credentialSource: 'byok' | 'system' | 'unknown';
  requestHash: string;
  status: CallJournalStatus;
  reservedTokens: number;
  promptTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  usageSource: UsageSource;
  resultArtifactId?: string | null;
  errorCode?: ProviderErrorCode | null;
  errorMessage?: string | null;
  skillHashes: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ToolReceiptRecord {
  operationId: string;
  taskId: string;
  userId: string;
  stepNode: string;
  toolName: string;
  repo?: string | null;
  baseBranch?: string | null;
  targetBranch?: string | null;
  requestHash: string;
  status: CallJournalStatus;
  leaseOwner?: string | null;
  leaseExpiresAt?: string | null;
  fencingToken: number;
  expectedHeadSha?: string | null;
  commitSha?: string | null;
  prNumber?: number | null;
  prUrl?: string | null;
  resultJson?: Record<string, unknown> | null;
  errorMessage?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ImmutableGitHubFileProposal {
  path: string;
  operation: 'create' | 'update';
  content: string;
  sha256: string;
  unifiedDiff: string;
}

export interface ImmutableGitHubProposal {
  proposalId: string;
  proposalVersion: number;
  taskId: string;
  userId: string;
  repo: string;
  baseBranch: string;
  targetBranch: string;
  action: 'branch-commit' | 'pull-request';
  permissionLevel: GitHubPermissionLevel;
  commitMessage: string;
  prTitle?: string;
  prBody?: string;
  files: ImmutableGitHubFileProposal[];
  proposalHash: string;
  artifactId?: string;
  expiresAt: string;
  revokedAt?: string | null;
  createdAt: string;
}

export class StaleFencingTokenError extends Error {
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'StaleFencingTokenError';
  }
}

export class ReceiptClaimConflictError extends Error {
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'ReceiptClaimConflictError';
  }
}

export interface DurableRuntimeJournalStore extends AgentArtifactStore {
  createPreparedLlmCall(input: {
    callId?: string;
    taskId: string;
    stepNode: string;
    callSequence: number;
    branchOrRole?: string;
    provider: AIProviderId;
    model: AIModelId;
    credentialSource?: 'byok' | 'system' | 'unknown';
    requestHash: string;
    reservedTokens: number;
    skillHashes?: string[];
  }): Promise<LlmCallRecord>;
  updateLlmCallStatus(input: {
    callId: string;
    status: CallJournalStatus;
    promptTokens?: number;
    outputTokens?: number;
    thinkingTokens?: number;
    totalTokens?: number;
    usageSource?: UsageSource;
    resultArtifactId?: string | null;
    errorCode?: ProviderErrorCode | null;
    errorMessage?: string | null;
  }): Promise<LlmCallRecord>;
  listLlmCalls(taskId: string): Promise<LlmCallRecord[]>;
  markStaleExecutingCallsUnknown(taskId: string): Promise<number>;

  claimOrGetToolReceipt(input: {
    operationId?: string;
    taskId: string;
    userId: string;
    stepNode: string;
    toolName: string;
    repo?: string;
    baseBranch?: string;
    targetBranch?: string;
    requestHash: string;
    leaseOwner: string;
    leaseTtlMs?: number;
    expectedHeadSha?: string;
    nowMs?: number;
  }): Promise<{ receipt: ToolReceiptRecord; acquired: boolean }>;
  getToolReceiptByKey(
    taskId: string,
    stepNode: string,
    requestHash: string,
  ): Promise<ToolReceiptRecord | null>;
  listToolReceipts(taskId: string): Promise<ToolReceiptRecord[]>;
  assertFencingToken(operationId: string, fencingToken: number): Promise<ToolReceiptRecord>;
  updateToolReceiptOutcome(input: {
    operationId: string;
    fencingToken: number;
    status: CallJournalStatus;
    commitSha?: string | null;
    prNumber?: number | null;
    prUrl?: string | null;
    resultJson?: Record<string, unknown> | null;
    errorMessage?: string | null;
  }): Promise<ToolReceiptRecord>;

  saveGitHubProposal(proposal: ImmutableGitHubProposal): Promise<void>;
  getGitHubProposal(
    proposalId: string,
    taskId: string,
    userId: string,
  ): Promise<ImmutableGitHubProposal | null>;
  revokeGitHubProposal(
    proposalId: string,
    taskId: string,
    userId: string,
  ): Promise<void>;
}

export class SqlDurableRuntimeJournalStore implements DurableRuntimeJournalStore {
  private readonly sql: ReturnType<typeof neon>;

  constructor(databaseUrl: string) {
    this.sql = neon(databaseUrl);
  }

  async putArtifact(params: {
    taskId: string;
    userId: string;
    kind: ArtifactReference['kind'];
    content: unknown;
    artifactId?: string;
  }): Promise<ArtifactReference> {
    const safeContent = redactUnknown(params.content);
    const serialized = canonicalStringify(safeContent);
    const sha256 = crypto.createHash('sha256').update(serialized).digest('hex');
    const artifactId =
      params.artifactId || `art-${sha256.slice(0, 16)}-${crypto.randomUUID().slice(0, 6)}`;
    const byteSize = Buffer.byteLength(serialized, 'utf8');
    const createdAt = new Date().toISOString();

    await this.sql.query(
      `INSERT INTO execution_artifacts (
         artifact_id, task_id, user_id, kind, sha256, byte_size, content_json
       ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7::jsonb)
       ON CONFLICT (artifact_id) DO NOTHING`,
      [artifactId, params.taskId, params.userId, params.kind, sha256, byteSize, serialized],
    );

    return { artifactId, kind: params.kind, sha256, byteSize, createdAt };
  }

  async getArtifact(params: {
    artifactId: string;
    taskId: string;
    userId: string;
  }): Promise<StoredExecutionArtifact | null> {
    const rows = (await this.sql.query(
      `SELECT * FROM execution_artifacts
       WHERE artifact_id = $1 AND task_id = $2::uuid AND user_id = $3
       LIMIT 1`,
      [params.artifactId, params.taskId, params.userId],
    )) as Array<Record<string, unknown>>;
    const r = rows[0];
    if (!r) return null;
    return {
      artifactId: String(r.artifact_id),
      taskId: String(r.task_id),
      userId: String(r.user_id),
      kind: String(r.kind) as ArtifactReference['kind'],
      sha256: String(r.sha256),
      byteSize: Number(r.byte_size ?? 0),
      content: r.content_json,
      createdAt: String(r.created_at),
    };
  }

  async createPreparedLlmCall(input: {
    callId?: string;
    taskId: string;
    stepNode: string;
    callSequence: number;
    branchOrRole?: string;
    provider: AIProviderId;
    model: AIModelId;
    credentialSource?: 'byok' | 'system' | 'unknown';
    requestHash: string;
    reservedTokens: number;
    skillHashes?: string[];
  }): Promise<LlmCallRecord> {
    const callId = input.callId || `call-${crypto.randomUUID()}`;
    const rows = (await this.sql.query(
      `INSERT INTO llm_calls (
         call_id, task_id, step_node, call_sequence, branch_or_role,
         provider, model, credential_source, request_hash, status,
         reserved_tokens, skill_hashes
       ) VALUES (
         $1, $2::uuid, $3, $4, $5,
         $6, $7, $8, $9, 'prepared',
         $10, $11::jsonb
       )
       RETURNING *`,
      [
        callId,
        input.taskId,
        input.stepNode,
        input.callSequence,
        input.branchOrRole ?? 'primary',
        input.provider,
        input.model,
        input.credentialSource ?? 'unknown',
        input.requestHash,
        input.reservedTokens,
        JSON.stringify(input.skillHashes ?? []),
      ],
    )) as Array<Record<string, unknown>>;
    return mapLlmCallRow(rows[0]);
  }

  async updateLlmCallStatus(input: {
    callId: string;
    status: CallJournalStatus;
    promptTokens?: number;
    outputTokens?: number;
    thinkingTokens?: number;
    totalTokens?: number;
    usageSource?: UsageSource;
    resultArtifactId?: string | null;
    errorCode?: ProviderErrorCode | null;
    errorMessage?: string | null;
  }): Promise<LlmCallRecord> {
    const safeErr = input.errorMessage ? redactSecrets(input.errorMessage) : input.errorMessage ?? null;
    const rows = (await this.sql.query(
      `UPDATE llm_calls SET
         status = $2,
         prompt_tokens = COALESCE($3, prompt_tokens),
         output_tokens = COALESCE($4, output_tokens),
         thinking_tokens = COALESCE($5, thinking_tokens),
         total_tokens = COALESCE($6, total_tokens),
         usage_source = COALESCE($7, usage_source),
         result_artifact_id = COALESCE($8, result_artifact_id),
         error_code = COALESCE($9, error_code),
         error_message = COALESCE($10, error_message),
         updated_at = NOW()
       WHERE call_id = $1
       RETURNING *`,
      [
        input.callId,
        input.status,
        input.promptTokens ?? null,
        input.outputTokens ?? null,
        input.thinkingTokens ?? null,
        input.totalTokens ?? null,
        input.usageSource ?? null,
        input.resultArtifactId ?? null,
        input.errorCode ?? null,
        safeErr,
      ],
    )) as Array<Record<string, unknown>>;
    if (!rows[0]) throw new Error(`LLM call record ${input.callId} not found.`);
    return mapLlmCallRow(rows[0]);
  }

  async listLlmCalls(taskId: string): Promise<LlmCallRecord[]> {
    const rows = (await this.sql.query(
      `SELECT * FROM llm_calls WHERE task_id = $1::uuid ORDER BY call_sequence ASC`,
      [taskId],
    )) as Array<Record<string, unknown>>;
    return rows.map(mapLlmCallRow);
  }

  async markStaleExecutingCallsUnknown(taskId: string): Promise<number> {
    const rows = (await this.sql.query(
      `UPDATE llm_calls
       SET status = 'outcome_unknown', updated_at = NOW()
       WHERE task_id = $1::uuid AND status IN ('prepared', 'executing')
       RETURNING call_id`,
      [taskId],
    )) as Array<Record<string, unknown>>;
    return rows.length;
  }

  async claimOrGetToolReceipt(input: {
    operationId?: string;
    taskId: string;
    userId: string;
    stepNode: string;
    toolName: string;
    repo?: string;
    baseBranch?: string;
    targetBranch?: string;
    requestHash: string;
    leaseOwner: string;
    leaseTtlMs?: number;
    expectedHeadSha?: string;
    nowMs?: number;
  }): Promise<{ receipt: ToolReceiptRecord; acquired: boolean }> {
    const opId = input.operationId || `op-${crypto.randomUUID().slice(0, 12)}`;
    const now = input.nowMs ?? Date.now();
    const expiresAt = new Date(now + (input.leaseTtlMs ?? 60_000)).toISOString();

    const inserted = (await this.sql.query(
      `INSERT INTO tool_receipts (
         operation_id, task_id, user_id, step_node, tool_name,
         repo, base_branch, target_branch, request_hash, status,
         lease_owner, lease_expires_at, fencing_token, expected_head_sha
       ) VALUES (
         $1, $2::uuid, $3, $4, $5,
         $6, $7, $8, $9, 'executing',
         $10, $11::timestamptz, 1, $12
       )
       ON CONFLICT (task_id, step_node, request_hash) DO NOTHING
       RETURNING *`,
      [
        opId,
        input.taskId,
        input.userId,
        input.stepNode,
        input.toolName,
        input.repo ?? null,
        input.baseBranch ?? null,
        input.targetBranch ?? null,
        input.requestHash,
        input.leaseOwner,
        expiresAt,
        input.expectedHeadSha ?? null,
      ],
    )) as Array<Record<string, unknown>>;

    if (inserted[0]) {
      return { receipt: mapToolReceiptRow(inserted[0]), acquired: true };
    }

    const existing = await this.getToolReceiptByKey(
      input.taskId,
      input.stepNode,
      input.requestHash,
    );
    if (!existing) {
      throw new ReceiptClaimConflictError('Tool receipt conflict occurred.');
    }

    if (existing.status === 'succeeded') {
      return { receipt: existing, acquired: false };
    }

    // Attempt takeover ONLY if lease expired or prior run failed/outcome_unknown
    const takeOver = (await this.sql.query(
      `UPDATE tool_receipts
       SET status = 'executing',
           lease_owner = $4,
           lease_expires_at = $5::timestamptz,
           fencing_token = fencing_token + 1,
           updated_at = NOW()
       WHERE task_id = $1::uuid
         AND step_node = $2
         AND request_hash = $3
         AND status <> 'succeeded'
         AND (
           lease_expires_at IS NULL
           OR lease_expires_at < $6::timestamptz
           OR status IN ('failed', 'outcome_unknown', 'prepared')
         )
       RETURNING *`,
      [
        input.taskId,
        input.stepNode,
        input.requestHash,
        input.leaseOwner,
        expiresAt,
        new Date(now).toISOString(),
      ],
    )) as Array<Record<string, unknown>>;

    if (takeOver[0]) {
      return { receipt: mapToolReceiptRow(takeOver[0]), acquired: true };
    }

    throw new ReceiptClaimConflictError(
      `Operation ${existing.operationId} already has an active lease held by ${existing.leaseOwner || 'another worker'}.`,
    );
  }

  async getToolReceiptByKey(
    taskId: string,
    stepNode: string,
    requestHash: string,
  ): Promise<ToolReceiptRecord | null> {
    const rows = (await this.sql.query(
      `SELECT * FROM tool_receipts WHERE task_id = $1::uuid AND step_node = $2 AND request_hash = $3 LIMIT 1`,
      [taskId, stepNode, requestHash],
    )) as Array<Record<string, unknown>>;
    return rows[0] ? mapToolReceiptRow(rows[0]) : null;
  }

  async listToolReceipts(taskId: string): Promise<ToolReceiptRecord[]> {
    const rows = (await this.sql.query(
      `SELECT * FROM tool_receipts WHERE task_id = $1::uuid ORDER BY created_at ASC`,
      [taskId],
    )) as Array<Record<string, unknown>>;
    return rows.map(mapToolReceiptRow);
  }

  async assertFencingToken(operationId: string, fencingToken: number): Promise<ToolReceiptRecord> {
    const rows = (await this.sql.query(
      `SELECT * FROM tool_receipts WHERE operation_id = $1 LIMIT 1`,
      [operationId],
    )) as Array<Record<string, unknown>>;
    const row = rows[0] ? mapToolReceiptRow(rows[0]) : null;
    if (!row) {
      throw new StaleFencingTokenError(`Receipt "${operationId}" not found.`);
    }
    if (row.fencingToken !== fencingToken) {
      throw new StaleFencingTokenError(
        `Stale worker fencing token (${fencingToken} !== active ${row.fencingToken}) for operation ${operationId}.`,
      );
    }
    return row;
  }

  async updateToolReceiptOutcome(input: {
    operationId: string;
    fencingToken: number;
    status: CallJournalStatus;
    commitSha?: string | null;
    prNumber?: number | null;
    prUrl?: string | null;
    resultJson?: Record<string, unknown> | null;
    errorMessage?: string | null;
  }): Promise<ToolReceiptRecord> {
    const safeErr = input.errorMessage ? redactSecrets(input.errorMessage) : input.errorMessage ?? null;
    const rows = (await this.sql.query(
      `UPDATE tool_receipts
       SET status = $3,
           commit_sha = COALESCE($4, commit_sha),
           pr_number = COALESCE($5, pr_number),
           pr_url = COALESCE($6, pr_url),
           result_json = COALESCE($7::jsonb, result_json),
           error_message = COALESCE($8, error_message),
           updated_at = NOW()
       WHERE operation_id = $1 AND fencing_token = $2
       RETURNING *`,
      [
        input.operationId,
        input.fencingToken,
        input.status,
        input.commitSha ?? null,
        input.prNumber ?? null,
        input.prUrl ?? null,
        input.resultJson ? JSON.stringify(redactUnknown(input.resultJson)) : null,
        safeErr,
      ],
    )) as Array<Record<string, unknown>>;
    if (!rows[0]) {
      throw new StaleFencingTokenError(
        `Rejected receipt outcome update for ${input.operationId}: stale fencing token ${input.fencingToken}.`,
      );
    }
    return mapToolReceiptRow(rows[0]);
  }

  async saveGitHubProposal(proposal: ImmutableGitHubProposal): Promise<void> {
    await this.sql.query(
      `INSERT INTO github_proposals (
         proposal_id, proposal_version, task_id, user_id, repo,
         base_branch, target_branch, action, permission_level,
         commit_message, pr_title, pr_body, proposal_hash,
         files_json, artifact_id, expires_at
       ) VALUES (
         $1, $2, $3::uuid, $4, $5,
         $6, $7, $8, $9,
         $10, $11, $12, $13,
         $14::jsonb, $15, $16::timestamptz
       )
       ON CONFLICT (proposal_id) DO NOTHING`,
      [
        proposal.proposalId,
        proposal.proposalVersion,
        proposal.taskId,
        proposal.userId,
        proposal.repo,
        proposal.baseBranch,
        proposal.targetBranch,
        proposal.action,
        proposal.permissionLevel,
        proposal.commitMessage,
        proposal.prTitle ?? null,
        proposal.prBody ?? null,
        proposal.proposalHash,
        JSON.stringify(redactUnknown(proposal.files)),
        proposal.artifactId ?? null,
        proposal.expiresAt,
      ],
    );
  }

  async getGitHubProposal(
    proposalId: string,
    taskId: string,
    userId: string,
  ): Promise<ImmutableGitHubProposal | null> {
    const rows = (await this.sql.query(
      `SELECT * FROM github_proposals
       WHERE proposal_id = $1 AND task_id = $2::uuid AND user_id = $3
       LIMIT 1`,
      [proposalId, taskId, userId],
    )) as Array<Record<string, unknown>>;
    return rows[0] ? mapProposalRow(rows[0]) : null;
  }

  async revokeGitHubProposal(
    proposalId: string,
    taskId: string,
    userId: string,
  ): Promise<void> {
    await this.sql.query(
      `UPDATE github_proposals SET revoked_at = NOW()
       WHERE proposal_id = $1 AND task_id = $2::uuid AND user_id = $3`,
      [proposalId, taskId, userId],
    );
  }
}

export class InMemoryDurableRuntimeJournalStore implements DurableRuntimeJournalStore {
  private readonly artifacts = new Map<string, StoredExecutionArtifact>();
  private readonly llmCalls = new Map<string, LlmCallRecord>();
  private readonly receipts = new Map<string, ToolReceiptRecord>();
  private readonly receiptIndex = new Map<string, string>();
  private readonly proposals = new Map<string, ImmutableGitHubProposal>();

  async putArtifact(params: {
    taskId: string;
    userId: string;
    kind: ArtifactReference['kind'];
    content: unknown;
    artifactId?: string;
  }): Promise<ArtifactReference> {
    const safeContent = redactUnknown(params.content);
    const serialized = canonicalStringify(safeContent);
    const sha256 = crypto.createHash('sha256').update(serialized).digest('hex');
    const artifactId =
      params.artifactId || `art-${sha256.slice(0, 16)}-${crypto.randomUUID().slice(0, 6)}`;
    const byteSize = Buffer.byteLength(serialized, 'utf8');
    const createdAt = new Date().toISOString();

    if (!this.artifacts.has(artifactId)) {
      this.artifacts.set(artifactId, {
        artifactId,
        taskId: params.taskId,
        userId: params.userId,
        kind: params.kind,
        sha256,
        byteSize,
        content: safeContent,
        createdAt,
      });
    }
    return { artifactId, kind: params.kind, sha256, byteSize, createdAt };
  }

  async getArtifact(params: {
    artifactId: string;
    taskId: string;
    userId: string;
  }): Promise<StoredExecutionArtifact | null> {
    const found = this.artifacts.get(params.artifactId);
    if (!found || found.taskId !== params.taskId || found.userId !== params.userId) return null;
    return found;
  }

  async createPreparedLlmCall(input: {
    callId?: string;
    taskId: string;
    stepNode: string;
    callSequence: number;
    branchOrRole?: string;
    provider: AIProviderId;
    model: AIModelId;
    credentialSource?: 'byok' | 'system' | 'unknown';
    requestHash: string;
    reservedTokens: number;
    skillHashes?: string[];
  }): Promise<LlmCallRecord> {
    const now = new Date().toISOString();
    const record: LlmCallRecord = {
      callId: input.callId || `call-${crypto.randomUUID()}`,
      taskId: input.taskId,
      stepNode: input.stepNode,
      callSequence: input.callSequence,
      branchOrRole: input.branchOrRole ?? 'primary',
      provider: input.provider,
      model: input.model,
      credentialSource: input.credentialSource ?? 'unknown',
      requestHash: input.requestHash,
      status: 'prepared',
      reservedTokens: input.reservedTokens,
      promptTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      totalTokens: 0,
      usageSource: 'unknown',
      resultArtifactId: null,
      errorCode: null,
      errorMessage: null,
      skillHashes: [...(input.skillHashes ?? [])],
      createdAt: now,
      updatedAt: now,
    };
    this.llmCalls.set(record.callId, record);
    return { ...record };
  }

  async updateLlmCallStatus(input: {
    callId: string;
    status: CallJournalStatus;
    promptTokens?: number;
    outputTokens?: number;
    thinkingTokens?: number;
    totalTokens?: number;
    usageSource?: UsageSource;
    resultArtifactId?: string | null;
    errorCode?: ProviderErrorCode | null;
    errorMessage?: string | null;
  }): Promise<LlmCallRecord> {
    const existing = this.llmCalls.get(input.callId);
    if (!existing) throw new Error(`LLM call record ${input.callId} not found.`);
    const updated: LlmCallRecord = {
      ...existing,
      status: input.status,
      promptTokens: input.promptTokens ?? existing.promptTokens,
      outputTokens: input.outputTokens ?? existing.outputTokens,
      thinkingTokens: input.thinkingTokens ?? existing.thinkingTokens,
      totalTokens: input.totalTokens ?? existing.totalTokens,
      usageSource: input.usageSource ?? existing.usageSource,
      resultArtifactId:
        input.resultArtifactId !== undefined ? input.resultArtifactId : existing.resultArtifactId,
      errorCode: input.errorCode !== undefined ? input.errorCode : existing.errorCode,
      errorMessage:
        input.errorMessage !== undefined
          ? input.errorMessage
            ? redactSecrets(input.errorMessage)
            : null
          : existing.errorMessage,
      updatedAt: new Date().toISOString(),
    };
    this.llmCalls.set(input.callId, updated);
    return { ...updated };
  }

  async listLlmCalls(taskId: string): Promise<LlmCallRecord[]> {
    return Array.from(this.llmCalls.values())
      .filter((c) => c.taskId === taskId)
      .sort((a, b) => a.callSequence - b.callSequence)
      .map((c) => ({ ...c }));
  }

  async markStaleExecutingCallsUnknown(taskId: string): Promise<number> {
    let count = 0;
    for (const [id, rec] of this.llmCalls.entries()) {
      if (rec.taskId === taskId && (rec.status === 'prepared' || rec.status === 'executing')) {
        this.llmCalls.set(id, {
          ...rec,
          status: 'outcome_unknown',
          updatedAt: new Date().toISOString(),
        });
        count += 1;
      }
    }
    return count;
  }

  private receiptKey(taskId: string, stepNode: string, requestHash: string): string {
    return `${taskId}::${stepNode}::${requestHash}`;
  }

  async claimOrGetToolReceipt(input: {
    operationId?: string;
    taskId: string;
    userId: string;
    stepNode: string;
    toolName: string;
    repo?: string;
    baseBranch?: string;
    targetBranch?: string;
    requestHash: string;
    leaseOwner: string;
    leaseTtlMs?: number;
    expectedHeadSha?: string;
    nowMs?: number;
  }): Promise<{ receipt: ToolReceiptRecord; acquired: boolean }> {
    const key = this.receiptKey(input.taskId, input.stepNode, input.requestHash);
    const existingId = this.receiptIndex.get(key);
    const now = input.nowMs ?? Date.now();
    const leaseExpiresAt = new Date(now + (input.leaseTtlMs ?? 60_000)).toISOString();

    if (!existingId) {
      const opId = input.operationId || `op-${crypto.randomUUID().slice(0, 12)}`;
      const nowIso = new Date(now).toISOString();
      const rec: ToolReceiptRecord = {
        operationId: opId,
        taskId: input.taskId,
        userId: input.userId,
        stepNode: input.stepNode,
        toolName: input.toolName,
        repo: input.repo ?? null,
        baseBranch: input.baseBranch ?? null,
        targetBranch: input.targetBranch ?? null,
        requestHash: input.requestHash,
        status: 'executing',
        leaseOwner: input.leaseOwner,
        leaseExpiresAt,
        fencingToken: 1,
        expectedHeadSha: input.expectedHeadSha ?? null,
        commitSha: null,
        prNumber: null,
        prUrl: null,
        resultJson: null,
        errorMessage: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.receipts.set(opId, rec);
      this.receiptIndex.set(key, opId);
      return { receipt: { ...rec }, acquired: true };
    }

    const existing = this.receipts.get(existingId)!;
    if (existing.status === 'succeeded') {
      return { receipt: { ...existing }, acquired: false };
    }

    const leaseExpired =
      !existing.leaseExpiresAt || Date.parse(existing.leaseExpiresAt) < now;
    const canTakeOver =
      leaseExpired ||
      existing.status === 'failed' ||
      existing.status === 'outcome_unknown' ||
      existing.status === 'prepared';

    if (!canTakeOver) {
      throw new ReceiptClaimConflictError(
        `Operation ${existing.operationId} already has an active lease held by ${existing.leaseOwner || 'another worker'}.`,
      );
    }

    const taken: ToolReceiptRecord = {
      ...existing,
      status: 'executing',
      leaseOwner: input.leaseOwner,
      leaseExpiresAt,
      fencingToken: existing.fencingToken + 1,
      updatedAt: new Date(now).toISOString(),
    };
    this.receipts.set(existing.operationId, taken);
    return { receipt: { ...taken }, acquired: true };
  }

  async getToolReceiptByKey(
    taskId: string,
    stepNode: string,
    requestHash: string,
  ): Promise<ToolReceiptRecord | null> {
    const opId = this.receiptIndex.get(this.receiptKey(taskId, stepNode, requestHash));
    if (!opId) return null;
    const rec = this.receipts.get(opId);
    return rec ? { ...rec } : null;
  }

  async listToolReceipts(taskId: string): Promise<ToolReceiptRecord[]> {
    return Array.from(this.receipts.values())
      .filter((r) => r.taskId === taskId)
      .map((r) => ({ ...r }));
  }

  async assertFencingToken(operationId: string, fencingToken: number): Promise<ToolReceiptRecord> {
    const rec = this.receipts.get(operationId);
    if (!rec) throw new StaleFencingTokenError(`Receipt "${operationId}" not found.`);
    if (rec.fencingToken !== fencingToken) {
      throw new StaleFencingTokenError(
        `Stale worker fencing token (${fencingToken} !== active ${rec.fencingToken}) for operation ${operationId}.`,
      );
    }
    return { ...rec };
  }

  async updateToolReceiptOutcome(input: {
    operationId: string;
    fencingToken: number;
    status: CallJournalStatus;
    commitSha?: string | null;
    prNumber?: number | null;
    prUrl?: string | null;
    resultJson?: Record<string, unknown> | null;
    errorMessage?: string | null;
  }): Promise<ToolReceiptRecord> {
    const existing = await this.assertFencingToken(input.operationId, input.fencingToken);
    const updated: ToolReceiptRecord = {
      ...existing,
      status: input.status,
      commitSha: input.commitSha !== undefined ? input.commitSha : existing.commitSha,
      prNumber: input.prNumber !== undefined ? input.prNumber : existing.prNumber,
      prUrl: input.prUrl !== undefined ? input.prUrl : existing.prUrl,
      resultJson:
        input.resultJson !== undefined
          ? redactUnknown(input.resultJson)
          : existing.resultJson,
      errorMessage:
        input.errorMessage !== undefined
          ? input.errorMessage
            ? redactSecrets(input.errorMessage)
            : null
          : existing.errorMessage,
      updatedAt: new Date().toISOString(),
    };
    this.receipts.set(input.operationId, updated);
    return { ...updated };
  }

  async saveGitHubProposal(proposal: ImmutableGitHubProposal): Promise<void> {
    if (!this.proposals.has(proposal.proposalId)) {
      this.proposals.set(proposal.proposalId, redactUnknown(proposal));
    }
  }

  async getGitHubProposal(
    proposalId: string,
    taskId: string,
    userId: string,
  ): Promise<ImmutableGitHubProposal | null> {
    const p = this.proposals.get(proposalId);
    if (!p || p.taskId !== taskId || p.userId !== userId) return null;
    return redactUnknown(p);
  }

  async revokeGitHubProposal(
    proposalId: string,
    taskId: string,
    userId: string,
  ): Promise<void> {
    const p = this.proposals.get(proposalId);
    if (p && p.taskId === taskId && p.userId === userId) {
      this.proposals.set(proposalId, { ...p, revokedAt: new Date().toISOString() });
    }
  }
}

function mapLlmCallRow(r: Record<string, unknown>): LlmCallRecord {
  return {
    callId: String(r.call_id),
    taskId: String(r.task_id),
    stepNode: String(r.step_node),
    callSequence: Number(r.call_sequence ?? 0),
    branchOrRole: String(r.branch_or_role ?? 'primary'),
    provider: r.provider as AIProviderId,
    model: r.model as AIModelId,
    credentialSource: (r.credential_source as LlmCallRecord['credentialSource']) ?? 'unknown',
    requestHash: String(r.request_hash),
    status: r.status as CallJournalStatus,
    reservedTokens: Number(r.reserved_tokens ?? 0),
    promptTokens: Number(r.prompt_tokens ?? 0),
    outputTokens: Number(r.output_tokens ?? 0),
    thinkingTokens: Number(r.thinking_tokens ?? 0),
    totalTokens: Number(r.total_tokens ?? 0),
    usageSource: (r.usage_source as UsageSource) ?? 'unknown',
    resultArtifactId: r.result_artifact_id ? String(r.result_artifact_id) : null,
    errorCode: (r.error_code as ProviderErrorCode | null) ?? null,
    errorMessage: r.error_message ? String(r.error_message) : null,
    skillHashes: Array.isArray(r.skill_hashes) ? (r.skill_hashes as string[]) : [],
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapToolReceiptRow(r: Record<string, unknown>): ToolReceiptRecord {
  return {
    operationId: String(r.operation_id),
    taskId: String(r.task_id),
    userId: String(r.user_id),
    stepNode: String(r.step_node),
    toolName: String(r.tool_name),
    repo: r.repo ? String(r.repo) : null,
    baseBranch: r.base_branch ? String(r.base_branch) : null,
    targetBranch: r.target_branch ? String(r.target_branch) : null,
    requestHash: String(r.request_hash),
    status: r.status as CallJournalStatus,
    leaseOwner: r.lease_owner ? String(r.lease_owner) : null,
    leaseExpiresAt: r.lease_expires_at ? String(r.lease_expires_at) : null,
    fencingToken: Number(r.fencing_token ?? 1),
    expectedHeadSha: r.expected_head_sha ? String(r.expected_head_sha) : null,
    commitSha: r.commit_sha ? String(r.commit_sha) : null,
    prNumber: r.pr_number !== null && r.pr_number !== undefined ? Number(r.pr_number) : null,
    prUrl: r.pr_url ? String(r.pr_url) : null,
    resultJson: (r.result_json as Record<string, unknown> | null) ?? null,
    errorMessage: r.error_message ? String(r.error_message) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapProposalRow(r: Record<string, unknown>): ImmutableGitHubProposal {
  return {
    proposalId: String(r.proposal_id),
    proposalVersion: Number(r.proposal_version ?? 1),
    taskId: String(r.task_id),
    userId: String(r.user_id),
    repo: String(r.repo),
    baseBranch: String(r.base_branch),
    targetBranch: String(r.target_branch),
    action: r.action as 'branch-commit' | 'pull-request',
    permissionLevel: r.permission_level as GitHubPermissionLevel,
    commitMessage: String(r.commit_message),
    prTitle: r.pr_title ? String(r.pr_title) : undefined,
    prBody: r.pr_body ? String(r.pr_body) : undefined,
    files: Array.isArray(r.files_json) ? (r.files_json as ImmutableGitHubFileProposal[]) : [],
    proposalHash: String(r.proposal_hash),
    artifactId: r.artifact_id ? String(r.artifact_id) : undefined,
    expiresAt: String(r.expires_at),
    revokedAt: r.revoked_at ? String(r.revoked_at) : null,
    createdAt: String(r.created_at),
  };
}

let cachedJournalUrl = '';
let cachedJournalStore: DurableRuntimeJournalStore | null = null;

export function getDurableRuntimeJournalStore(
  env: Record<string, string | undefined> = process.env,
  options?: { allowInMemoryForTest?: boolean },
): DurableRuntimeJournalStore {
  const url = env.NEON_DATABASE_URL?.trim() || env.DATABASE_URL?.trim() || '';
  if (url) {
    if (!cachedJournalStore || cachedJournalUrl !== url || !(cachedJournalStore instanceof SqlDurableRuntimeJournalStore)) {
      cachedJournalUrl = url;
      cachedJournalStore = new SqlDurableRuntimeJournalStore(url);
    }
    return cachedJournalStore;
  }
  if (options?.allowInMemoryForTest) {
    if (!cachedJournalStore || cachedJournalStore instanceof SqlDurableRuntimeJournalStore) {
      cachedJournalStore = new InMemoryDurableRuntimeJournalStore();
    }
    return cachedJournalStore;
  }
  throw new Error('Durable Neon runtime journal store is unavailable without NEON_DATABASE_URL or DATABASE_URL.');
}

