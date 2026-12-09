import type { TaskBudgetLedger } from '../budgets';
import type { AgentArtifactStore } from '../dossier';
import type { CompleteModelFn } from '../../lib/ai/adapter';
import type { DetailedTokenUsage } from '../../lib/ai/errors';
import type { ResolvedProviderCredentials } from '../../lib/ai/registry';
import type { DurableRuntimeJournalStore } from '../../lib/neon/journalStore';
import type {
  AIModelId,
  AIProviderId,
  GitHubPermissionLevel,
  PatternId,
} from '../../lib/types';

export interface ProposedRepoFile {
  path: string;
  operation: 'create' | 'update';
  content: string;
}

export interface EngineRunInput {
  taskId: string;
  userId: string;
  patternId: PatternId;
  prompt: string;
  gatheredContext: string;
  systemSkillGuidance: string;
  skillHashes: string[];
  allowedTools: string[];
  provider: AIProviderId;
  model: AIModelId;
  credentials?: ResolvedProviderCredentials;
  permissionLevel: GitHubPermissionLevel;
  githubRepo?: string;
  githubBranch?: string;
  attempt: number;
  lastError?: string | null;
  callSequenceCounter: { value: number };
  budget: TaskBudgetLedger;
  journal?: DurableRuntimeJournalStore;
  artifacts?: AgentArtifactStore;
  completeModel?: CompleteModelFn;
  readRepoFile?: (path: string) => Promise<string>;
  searchRepoCode?: (query: string) => Promise<Array<{ path: string }>>;
  searchKnowledge?: (query: string) => Promise<Array<{ title: string; content: string; similarity: number }>>;
  listMemories?: () => Promise<Array<{ id: string; content: string }>>;
  maxParallelism: number;
  maxDepth: number;
  allowMultiModelDebate?: boolean;
  secondaryDebateCredentials?: {
    provider: AIProviderId;
    model: AIModelId;
    credentials?: ResolvedProviderCredentials;
  };
}

export interface EngineRunOutput {
  executionResult: string;
  proposedFiles: ProposedRepoFile[];
  commitMessage: string;
  prTitle: string;
  prBody: string;
  decisions: string[];
  usage: DetailedTokenUsage;
  artifactRefs: Array<{
    artifactId: string;
    kind: 'context' | 'plan' | 'llm_output' | 'proposal_diff' | 'github_result' | 'verification';
    sha256: string;
    byteSize: number;
    createdAt: string;
  }>;
  toolCallCount: number;
  guardrailPassed: boolean;
  guardrailWarnings: string[];
  credentialSource?: 'byok' | 'system' | 'unknown';
}

export function initialZeroUsage(): DetailedTokenUsage {
  return {
    promptTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    totalTokens: 0,
    source: 'unknown',
  };
}

export function accumulateUsage(
  a: DetailedTokenUsage,
  b: DetailedTokenUsage,
): DetailedTokenUsage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    thinkingTokens: (a.thinkingTokens ?? 0) + (b.thinkingTokens ?? 0),
    totalTokens: a.totalTokens + b.totalTokens,
    source: b.source === 'reported' || a.source === 'reported' ? 'reported' : b.source,
  };
}

export function extractProposedFilesAndMetadata(params: {
  rawText: string;
  isRepoChange: boolean;
  prompt: string;
  activeSecrets: string[];
}): {
  summary: string;
  proposedFiles: ProposedRepoFile[];
  commitMessage: string;
  prTitle: string;
  prBody: string;
} {
  let summary = params.rawText.trim();
  let proposedFiles: ProposedRepoFile[] = [];
  let commitMessage = `brilina: ${params.prompt.slice(0, 60)}`;
  let prTitle = `Brilina Forge: ${params.prompt.slice(0, 60)}`;
  let prBody = summary;

  if (params.isRepoChange) {
    const cleaned = summary
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();
    try {
      let parsed = JSON.parse(cleaned) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object') throw new Error('Invalid');
      if (Array.isArray(parsed.files)) {
        proposedFiles = parsed.files
          .filter(
            (f): f is { path: string; operation?: string; content: string } =>
              Boolean(f && typeof f.path === 'string' && typeof f.content === 'string'),
          )
          .map((f) => ({
            path: f.path,
            operation: f.operation === 'create' ? 'create' : 'update',
            content: f.content,
          }));
      }
      if (typeof parsed.summary === 'string' && parsed.summary.trim()) {
        summary = parsed.summary.trim();
      }
      if (typeof parsed.commitMessage === 'string' && parsed.commitMessage.trim()) {
        commitMessage = parsed.commitMessage.trim();
      }
      if (typeof parsed.prTitle === 'string' && parsed.prTitle.trim()) {
        prTitle = parsed.prTitle.trim();
      }
      if (typeof parsed.prBody === 'string' && parsed.prBody.trim()) {
        prBody = parsed.prBody.trim();
      }
    } catch {
      // Non-JSON output remains as prose summary
    }
  }

  return { summary, proposedFiles, commitMessage, prTitle, prBody };
}

export function buildBaseSystemInstruction(params: {
  isRepoChange: boolean;
  roleInstruction?: string;
  skillGuidance?: string;
}): string {
  const core = params.isRepoChange
    ? `You are Brilina Forge AI Autonomous Engineering Agent.
Return a strict JSON object with:
{
  "summary": "concise technical explanation",
  "commitMessage": "chore: short conventional commit message",
  "prTitle": "PR title",
  "prBody": "Markdown PR summary",
  "files": [
    { "path": "relative/path.ts", "operation": "create|update", "content": "full safe file content" }
  ]
}
Never include secrets, credentials, or path traversal.`
    : `You are Brilina Forge AI Autonomous Engineering Agent.
Provide a clear, factual engineering analysis formatted in Markdown.`;

  return [core, params.roleInstruction || '', params.skillGuidance || '']
    .filter(Boolean)
    .join('\n\n');
}
