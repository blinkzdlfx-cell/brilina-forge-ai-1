/**
 * ============================================================================
 * Brilina Forge AI — Versioned TaskDossier & Immutable Artifact Store
 * ============================================================================
 * Keeps checkpointed LangGraph state compact and explicit:
 *   - Explicit `graphVersion`, `taskDossierVersion`, `patternVersion`
 *   - Unsupported old checkpoints fail clearly (`IncompatibleCheckpointVersionError`)
 *   - Large outputs & proposed diffs live outside graph state in `execution_artifacts`
 *     referenced strictly by `(artifactId, sha256)`
 */
import crypto from 'crypto';
import type { AIModelId, AIProviderId } from '../lib/types';

export const GRAPH_VERSION = 2;
export const TASK_DOSSIER_VERSION = 2;
export const DEFAULT_PATTERN_VERSION = 1;

export type AgentStepNode =
  | 'analyzeRequest'
  | 'gatherContext'
  | 'createPlan'
  | 'executePattern'
  | 'verifyWork'
  | 'requestApproval'
  | 'applyApprovedWrite'
  | 'finalizeResponse';

export type StepExecutionStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'waiting_for_approval';

export interface AgentStepCursor {
  stepIndex: number;
  node: AgentStepNode;
  phase: 'planning' | 'executing' | 'verifying' | 'paused' | 'awaiting_approval' | 'applying' | 'done';
  segmentCount: number;
}

export interface DossierVersionHeader {
  graphVersion: number;
  taskDossierVersion: number;
  patternId: string;
  patternVersion: number;
}

export interface ArtifactReference {
  artifactId: string;
  kind: 'context' | 'plan' | 'llm_output' | 'proposal_diff' | 'github_result' | 'verification';
  sha256: string;
  byteSize: number;
  createdAt: string;
}

export interface ProviderHistoryEntry {
  provider: AIProviderId;
  model: AIModelId;
  switchedAt: string;
  reason: 'initial' | 'manual_switch' | 'approved_fallback';
  fromProvider?: AIProviderId;
  fromModel?: AIModelId;
  safeBoundaryNode?: AgentStepNode;
}

export interface SkillSelectionRef {
  name: string;
  contentHash: string;
  estimatedTokens: number;
  source: 'first-party' | 'repo-untrusted';
  commitSha?: string;
}

export interface TaskDossier {
  versions: DossierVersionHeader;
  taskId: string;
  userId: string;
  objective: string;
  patternConfig: {
    patternId: string;
    patternVersion: number;
    maxDepth: number;
    maxParallelism: number;
    allowMultiModelDebate?: boolean;
  };
  completedSteps: AgentStepNode[];
  outstandingSteps: AgentStepNode[];
  stepStatuses: Record<AgentStepNode, StepExecutionStatus>;
  cursor: AgentStepCursor;
  decisions: string[];
  artifactRefs: ArtifactReference[];
  approvalRef?: {
    proposalId: string;
    proposalVersion: number;
    proposalHash: string;
  };
  toolReceiptRefs: Array<{
    operationId: string;
    stepNode: string;
    status: string;
  }>;
  memoryRefs: string[];
  selectedSkills: SkillSelectionRef[];
  providerHistory: ProviderHistoryEntry[];
  budgetSummary: {
    maxCalls: number;
    maxTokens: number;
    usedCalls: number;
    usedTokens: number;
    estimatedTokens: number;
    unknownUsageCalls: number;
    maxParallelism: number;
    maxDepth: number;
    maxAutoRetries: number;
  };
}

export class IncompatibleCheckpointVersionError extends Error {
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'IncompatibleCheckpointVersionError';
  }
}

export function assertDossierCompatibility(dossier: TaskDossier | null | undefined): void {
  if (!dossier) return;
  const v = dossier.versions;
  if (!v) {
    throw new IncompatibleCheckpointVersionError(
      'Checkpoint is missing required TaskDossier version header and cannot be silently reinterpreted.',
    );
  }
  if (v.graphVersion !== GRAPH_VERSION) {
    throw new IncompatibleCheckpointVersionError(
      `Unsupported checkpoint graphVersion=${v.graphVersion} (expected ${GRAPH_VERSION}). Start a new task or run an explicit state migration.`,
    );
  }
  if (v.taskDossierVersion !== TASK_DOSSIER_VERSION) {
    throw new IncompatibleCheckpointVersionError(
      `Unsupported taskDossierVersion=${v.taskDossierVersion} (expected ${TASK_DOSSIER_VERSION}).`,
    );
  }
}

export function sha256Canonical(value: unknown): string {
  const normalized = canonicalStringify(value);
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalStringify(v)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(',')}}`;
}

export function createInitialTaskDossier(params: {
  taskId: string;
  userId: string;
  objective: string;
  patternId?: string;
  patternVersion?: number;
  provider: AIProviderId;
  model: AIModelId;
  selectedSkills?: SkillSelectionRef[];
  maxCalls?: number;
  maxTokens?: number;
  maxParallelism?: number;
  maxDepth?: number;
  maxAutoRetries?: number;
}): TaskDossier {
  const patternId = params.patternId || '01-prompt-chaining';
  const patternVersion = params.patternVersion ?? DEFAULT_PATTERN_VERSION;
  return {
    versions: {
      graphVersion: GRAPH_VERSION,
      taskDossierVersion: TASK_DOSSIER_VERSION,
      patternId,
      patternVersion,
    },
    taskId: params.taskId,
    userId: params.userId,
    objective: params.objective.slice(0, 2000),
    patternConfig: {
      patternId,
      patternVersion,
      maxDepth: params.maxDepth ?? 2,
      maxParallelism: Math.min(Math.max(params.maxParallelism ?? 1, 1), 2),
    },
    completedSteps: [],
    outstandingSteps: [
      'analyzeRequest',
      'gatherContext',
      'createPlan',
      'executePattern',
      'verifyWork',
      'finalizeResponse',
    ],
    stepStatuses: {
      analyzeRequest: 'pending',
      gatherContext: 'pending',
      createPlan: 'pending',
      executePattern: 'pending',
      verifyWork: 'pending',
      requestApproval: 'pending',
      applyApprovedWrite: 'pending',
      finalizeResponse: 'pending',
    },
    cursor: {
      stepIndex: 0,
      node: 'analyzeRequest',
      phase: 'planning',
      segmentCount: 0,
    },
    decisions: [],
    artifactRefs: [],
    toolReceiptRefs: [],
    memoryRefs: [],
    selectedSkills: params.selectedSkills ?? [],
    providerHistory: [
      {
        provider: params.provider,
        model: params.model,
        switchedAt: new Date().toISOString(),
        reason: 'initial',
      },
    ],
    budgetSummary: {
      maxCalls: params.maxCalls ?? 12,
      maxTokens: params.maxTokens ?? 60_000,
      usedCalls: 0,
      usedTokens: 0,
      estimatedTokens: 0,
      unknownUsageCalls: 0,
      maxParallelism: Math.min(Math.max(params.maxParallelism ?? 1, 1), 2),
      maxDepth: params.maxDepth ?? 2,
      maxAutoRetries: params.maxAutoRetries ?? 1,
    },
  };
}

export interface StoredExecutionArtifact {
  artifactId: string;
  taskId: string;
  userId: string;
  kind: ArtifactReference['kind'];
  sha256: string;
  byteSize: number;
  content: unknown;
  createdAt: string;
}

export interface AgentArtifactStore {
  putArtifact(params: {
    taskId: string;
    userId: string;
    kind: ArtifactReference['kind'];
    content: unknown;
    artifactId?: string;
  }): Promise<ArtifactReference>;
  getArtifact(params: {
    artifactId: string;
    taskId: string;
    userId: string;
  }): Promise<StoredExecutionArtifact | null>;
}

export class InMemoryArtifactStore implements AgentArtifactStore {
  private readonly artifacts = new Map<string, StoredExecutionArtifact>();

  async putArtifact(params: {
    taskId: string;
    userId: string;
    kind: ArtifactReference['kind'];
    content: unknown;
    artifactId?: string;
  }): Promise<ArtifactReference> {
    const serialized = canonicalStringify(params.content);
    const sha256 = crypto.createHash('sha256').update(serialized).digest('hex');
    const artifactId = params.artifactId || `art-${sha256.slice(0, 16)}-${crypto.randomUUID().slice(0, 6)}`;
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
        content: params.content,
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
    if (!found || found.taskId !== params.taskId || found.userId !== params.userId) {
      return null;
    }
    return found;
  }
}
