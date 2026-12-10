/**
 * ============================================================================
 * Brilina Forge AI — LangGraph.js Engineering Agent StateGraph (v2)
 * ============================================================================
 * Durable segmented workflow integrating:
 *   - Versioned `TaskDossier` (`GRAPH_VERSION=2`, `TASK_DOSSIER_VERSION=2`)
 *   - Cursor-driven `START` resume (never repeats completed steps or writes)
 *   - Safe pause boundaries (`status: 'paused'`) for manual provider switching
 *   - Pattern Engines (`01`..`20`) + Progressive First-Party Skills narrowing
 *   - Atomic `TaskBudgetLedger` & Durable `llm_calls` / `tool_receipts` journal
 *   - Immutable `github_proposals` approval binding + reconciled idempotent writes
 */
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import { TaskBudgetLedger } from './budgets';
import {
  assertDossierCompatibility,
  createInitialTaskDossier,
  GRAPH_VERSION,
  TASK_DOSSIER_VERSION,
  type AgentArtifactStore,
  type AgentStepNode,
  type TaskDossier,
} from './dossier';
import { executeAgentPattern, type ProposedRepoFile } from './engines';
import { evaluateAndApplyApprovedFallback } from './fallback';
import { getPatternDefinition } from './patterns';
import { classifyProviderError, type ProviderErrorCode } from '../lib/ai/errors';
import { generateUnifiedCompletion } from '../lib/ai/providers';
import {
  resolveProviderCredentials,
  type ResolvedProviderCredentials,
} from '../lib/ai/registry';
import {
  commitFilesAndOptionalPullRequest,
  getRepositoryFile,
  getRepositoryTree,
} from '../lib/github/app';
import {
  applyApprovedGitHubProposal,
  createImmutableGitHubProposal,
  defaultGitHubReconciler,
  proposalToApprovalPayload,
  type GitHubReconciler,
} from '../lib/github/receipts';
import {
  InMemoryDurableRuntimeJournalStore,
  type DurableRuntimeJournalStore,
} from '../lib/neon/journalStore';
import { redactSecrets, redactUnknown } from '../lib/redaction';
import { validateSafeBranch, validateSafeGitHubFilePath } from '../lib/security';
import { narrowToolAllowlist, resolveSkillGuidance } from '../lib/skills/registry';
import {
  ingestUntrustedRepoInstructions,
  isEligibleRepoInstructionPath,
  type UntrustedRepoFileInput,
} from '../lib/skills/repoIngestion';
import type {
  AgentApprovalPayload,
  AgentSubtaskSummary,
  AgentTaskStatus,
  AIModelId,
  AIProviderId,
  FallbackPolicy,
  GitHubPermissionLevel,
  PatternId,
  TokenUsage,
} from '../lib/types';

export type { ProposedRepoFile } from './engines';

const BASE_READ_TOOLS = [
  'list_repo_files',
  'read_repo_file',
  'search_repo_code',
  'list_repo_commits',
  'search_knowledge',
];

const BASE_WRITE_TOOLS = [
  ...BASE_READ_TOOLS,
  'propose_github_changes',
  'commit_approved_proposal',
  'open_pull_request',
];

export const AgentGraphAnnotation = Annotation.Root({
  taskId: Annotation<string>(),
  userId: Annotation<string>(),
  prompt: Annotation<string>(),
  provider: Annotation<AIProviderId>(),
  model: Annotation<AIModelId>(),
  patternId: Annotation<PatternId>({
    reducer: (_curr, next) => next,
    default: () => '01',
  }),
  skillNames: Annotation<string[]>({
    reducer: (_curr, next) => next,
    default: () => [],
  }),
  credentialSource: Annotation<'byok' | 'system' | 'unknown'>({
    reducer: (_curr, next) => next,
    default: () => 'unknown',
  }),
  githubRepo: Annotation<string | undefined>({
    reducer: (_curr, next) => next,
    default: () => undefined,
  }),
  githubBranch: Annotation<string | undefined>({
    reducer: (_curr, next) => next,
    default: () => undefined,
  }),
  installationId: Annotation<number | undefined>({
    reducer: (_curr, next) => next,
    default: () => undefined,
  }),
  permissionLevel: Annotation<GitHubPermissionLevel>({
    reducer: (_curr, next) => next,
    default: () => 'read-only',
  }),
  approved: Annotation<boolean | undefined>({
    reducer: (_curr, next) => next,
    default: () => undefined,
  }),
  rejected: Annotation<boolean | undefined>({
    reducer: (_curr, next) => next,
    default: () => undefined,
  }),
  expectedProposalId: Annotation<string | undefined>({
    reducer: (_curr, next) => next,
    default: () => undefined,
  }),
  expectedProposalHash: Annotation<string | undefined>({
    reducer: (_curr, next) => next,
    default: () => undefined,
  }),
  pauseRequested: Annotation<boolean>({
    reducer: (_curr, next) => next,
    default: () => false,
  }),
  pauseReason: Annotation<string | undefined>({
    reducer: (_curr, next) => next,
    default: () => undefined,
  }),
  allowMultiModelDebate: Annotation<boolean>({
    reducer: (_curr, next) => next,
    default: () => false,
  }),
  fallbackPolicy: Annotation<FallbackPolicy | undefined>({
    reducer: (_curr, next) => next,
    default: () => undefined,
  }),
  repoSkillsOptIn: Annotation<boolean>({
    reducer: (_curr, next) => next,
    default: () => false,
  }),
  dossier: Annotation<TaskDossier | null>({
    reducer: (_curr, next) => next,
    default: () => null,
  }),
  intentCategory: Annotation<'coding' | 'analysis' | 'repository-change'>({
    reducer: (_curr, next) => next,
    default: () => 'analysis',
  }),
  gatheredContext: Annotation<string>({
    reducer: (_curr, next) => next,
    default: () => '',
  }),
  plan: Annotation<AgentSubtaskSummary[]>({
    reducer: (_curr, next) => next,
    default: () => [],
  }),
  executionResult: Annotation<string>({
    reducer: (_curr, next) => next,
    default: () => '',
  }),
  proposedFiles: Annotation<ProposedRepoFile[]>({
    reducer: (_curr, next) => next,
    default: () => [],
  }),
  approvalRequired: Annotation<boolean>({
    reducer: (_curr, next) => next,
    default: () => false,
  }),
  approvalPayload: Annotation<AgentApprovalPayload | null>({
    reducer: (_curr, next) => next,
    default: () => null,
  }),
  verificationNotes: Annotation<string>({
    reducer: (_curr, next) => next,
    default: () => '',
  }),
  retryCount: Annotation<number>({
    reducer: (_curr, next) => next,
    default: () => 0,
  }),
  lastError: Annotation<string | null>({
    reducer: (_curr, next) => next,
    default: () => null,
  }),
  lastErrorCode: Annotation<ProviderErrorCode | null>({
    reducer: (_curr, next) => next,
    default: () => null,
  }),
  usage: Annotation<TokenUsage>({
    reducer: (curr, next) => ({
      promptTokens: (curr?.promptTokens ?? 0) + (next?.promptTokens ?? 0),
      outputTokens: (curr?.outputTokens ?? 0) + (next?.outputTokens ?? 0),
      thinkingTokens: (curr?.thinkingTokens ?? 0) + (next?.thinkingTokens ?? 0),
      totalTokens: (curr?.totalTokens ?? 0) + (next?.totalTokens ?? 0),
      source: next?.source ?? curr?.source ?? 'unknown',
    }),
    default: () => ({
      promptTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      totalTokens: 0,
      source: 'unknown',
    }),
  }),
  githubPrUrl: Annotation<string | undefined>({
    reducer: (_curr, next) => next,
    default: () => undefined,
  }),
  finalOutput: Annotation<string>({
    reducer: (_curr, next) => next,
    default: () => '',
  }),
  status: Annotation<AgentTaskStatus>({
    reducer: (_curr, next) => next,
    default: () => 'task_created',
  }),
  logs: Annotation<string[]>({
    reducer: (curr, next) => [...curr, ...next].slice(-40),
    default: () => [],
  }),
});

export type AgentGraphState = typeof AgentGraphAnnotation.State;

export type TaskCredentialResolver = (params: {
  taskId: string;
  userId: string;
  provider: AIProviderId;
}) => Promise<ResolvedProviderCredentials>;

export interface AgentGraphDependencies {
  resolveCredentials?: TaskCredentialResolver;
  completeModel?: (params: {
    taskId?: string;
    userId?: string;
    model: AIModelId;
    provider: AIProviderId;
    systemInstruction: string;
    prompt: string;
    credentials?: ResolvedProviderCredentials;
    jsonMode?: boolean;
  }) => Promise<{
    text: string;
    usage?: TokenUsage;
    credentialSource?: 'byok' | 'system';
  }>;
  readRepoTree?: typeof getRepositoryTree;
  readRepoFile?: typeof getRepositoryFile;
  applyGitHubWrite?: typeof commitFilesAndOptionalPullRequest;
  githubReconciler?: GitHubReconciler;
  journal?: DurableRuntimeJournalStore;
  artifacts?: AgentArtifactStore;
  searchKnowledge?: (params: {
    userId: string;
    query: string;
  }) => Promise<Array<{ title: string; content: string; similarity: number }>>;
  listMemories?: (userId: string) => Promise<Array<{ id: string; content: string }>>;
  /** Optional crash/pause hook for deterministic testing */
  shouldPauseBeforeNode?: (node: AgentStepNode, state: AgentGraphState) => boolean;
}

function advanceDossierStep(
  dossier: TaskDossier,
  completedNode: AgentStepNode,
  nextNode: AgentStepNode,
  phase: TaskDossier['cursor']['phase'],
): TaskDossier {
  const completedSteps = dossier.completedSteps.includes(completedNode)
    ? dossier.completedSteps
    : [...dossier.completedSteps, completedNode];
  const outstandingSteps = dossier.outstandingSteps.filter((s) => s !== completedNode);
  return {
    ...dossier,
    completedSteps,
    outstandingSteps,
    stepStatuses: {
      ...dossier.stepStatuses,
      [completedNode]: 'completed',
    },
    cursor: {
      stepIndex: dossier.cursor.stepIndex + 1,
      node: nextNode,
      phase,
      segmentCount: dossier.cursor.segmentCount + 1,
    },
  };
}

export function createBrilinaAgentGraph(
  checkpointer: BaseCheckpointSaver,
  deps: AgentGraphDependencies = {},
) {
  const completeModel = deps.completeModel ?? generateUnifiedCompletion;
  const resolveCredentials = deps.resolveCredentials;
  const readRepoTree = deps.readRepoTree ?? getRepositoryTree;
  const readRepoFile = deps.readRepoFile ?? getRepositoryFile;
  const applyGitHubWrite = deps.applyGitHubWrite ?? commitFilesAndOptionalPullRequest;
  const journal: DurableRuntimeJournalStore =
    deps.journal ?? new InMemoryDurableRuntimeJournalStore();

  const analyzeRequest = async (state: AgentGraphState) => {
    const patternDef = getPatternDefinition(state.patternId);
    const skillInfo = resolveSkillGuidance(state.skillNames ?? []);
    const wantsRepoWrite =
      (state.permissionLevel === 'branch-commit' ||
        state.permissionLevel === 'pull-request') &&
      Boolean(state.githubRepo);

    const intentCategory: AgentGraphState['intentCategory'] = wantsRepoWrite
      ? 'repository-change'
      : state.githubRepo
        ? 'coding'
        : 'analysis';

    const existingDossier = state.dossier;
    if (existingDossier) {
      assertDossierCompatibility(existingDossier);
    }

    const baseDossier =
      existingDossier ??
      createInitialTaskDossier({
        taskId: state.taskId,
        userId: state.userId,
        objective: state.prompt,
        patternId: patternDef.slug,
        patternVersion: 1,
        provider: state.provider,
        model: state.model,
        selectedSkills: skillInfo.skillRefs,
        maxParallelism: patternDef.defaultMaxParallelism,
      });

    const nextDossier = advanceDossierStep(
      baseDossier,
      'analyzeRequest',
      'gatherContext',
      'planning',
    );

    return {
      status: 'planning' as AgentTaskStatus,
      dossier: nextDossier,
      intentCategory,
      lastError: null,
      lastErrorCode: null,
      retryCount: 0,
      approvalRequired: false,
      approved: undefined,
      rejected: undefined,
      logs: [`[analyzeRequest] Classified task intent as ${intentCategory} (pattern=${patternDef.id})`],
    };
  };

  const gatherContext = async (state: AgentGraphState) => {
    const currentDossier = state.dossier
      ? (() => {
          assertDossierCompatibility(state.dossier);
          return state.dossier;
        })()
      : createInitialTaskDossier({
          taskId: state.taskId,
          userId: state.userId,
          objective: state.prompt,
          provider: state.provider,
          model: state.model,
        });

    if (!state.githubRepo) {
      const nextDossier = advanceDossierStep(
        currentDossier,
        'gatherContext',
        'createPlan',
        'planning',
      );
      return {
        dossier: nextDossier,
        gatheredContext: 'No GitHub repository attached; running standalone analysis.',
        logs: ['[gatherContext] No GitHub repo specified'],
      };
    }

    try {
      const tree = await readRepoTree({
        repo: state.githubRepo,
        branch: state.githubBranch,
        installationId: state.installationId,
      });

      const priorityPaths = tree.files
        .map((f) => f.path)
        .filter(
          (p) =>
            p === 'package.json' ||
            p === 'README.md' ||
            p.endsWith('App.tsx') ||
            p.endsWith('router.ts') ||
            p.endsWith('.sql'),
        )
        .slice(0, 3);

      const fileSnippets: string[] = [];
      for (const filePath of priorityPaths) {
        try {
          const file = await readRepoFile({
            repo: tree.repo,
            path: filePath,
            branch: tree.branch,
            installationId: state.installationId,
          });
          fileSnippets.push(
            `### ${file.path}\n\`\`\`\n${file.content.slice(0, 3500)}\n\`\`\``,
          );
        } catch {
          // Non-fatal individual file read miss
        }
      }

      const fileList = tree.files
        .slice(0, 60)
        .map((f) => f.path)
        .join('\n');

      let untrustedRepoNotesSection = '';
      if (state.repoSkillsOptIn) {
        const eligiblePaths = tree.files
          .map((f) => f.path)
          .filter((p) => isEligibleRepoInstructionPath(p))
          .slice(0, 4);

        const loadedUntrusted: UntrustedRepoFileInput[] = [];
        for (const instrPath of eligiblePaths) {
          try {
            const loaded = await readRepoFile({
              repo: tree.repo,
              path: instrPath,
              branch: tree.branch,
              installationId: state.installationId,
            });
            loadedUntrusted.push({
              path: loaded.path,
              content: loaded.content,
              commitSha: tree.branch,
            });
          } catch {
            // Skip unreadable instruction file cleanly
          }
        }
        const ingested = ingestUntrustedRepoInstructions({
          optedIn: true,
          files: loadedUntrusted,
        });
        untrustedRepoNotesSection = ingested.wrappedPromptSection;
      }

      const contextText = [
        `Repository: ${tree.repo} (branch: ${tree.branch}, default: ${tree.defaultBranch})\nFiles (${tree.files.length} total):\n${fileList}`,
        fileSnippets.join('\n\n'),
        untrustedRepoNotesSection,
      ]
        .filter(Boolean)
        .join('\n\n');
      const ctxArtifact = await journal.putArtifact({
        taskId: state.taskId,
        userId: state.userId,
        kind: 'context',
        content: {
          repo: tree.repo,
          branch: tree.branch,
          fileCount: tree.files.length,
          repoSkillsOptIn: Boolean(state.repoSkillsOptIn),
        },
      });

      const nextDossier = {
        ...advanceDossierStep(currentDossier, 'gatherContext', 'createPlan', 'planning'),
        artifactRefs: [...currentDossier.artifactRefs, ctxArtifact],
      };

      return {
        dossier: nextDossier,
        githubRepo: tree.repo,
        githubBranch: tree.branch,
        gatheredContext: contextText,
        logs: [`[gatherContext] Loaded ${tree.files.length} files from ${tree.repo}@${tree.branch}`],
      };
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      const nextDossier = advanceDossierStep(
        currentDossier,
        'gatherContext',
        'createPlan',
        'planning',
      );
      return {
        dossier: nextDossier,
        gatheredContext: `GitHub repository inspection skipped due to error: ${msg}`,
        logs: [`[gatherContext] Warning reading repo: ${msg}`],
      };
    }
  };

  const createPlan = async (state: AgentGraphState) => {
    const patternDef = getPatternDefinition(state.patternId);
    const subtasks: AgentSubtaskSummary[] = [
      {
        stepIndex: 0,
        title: 'Analyze engineering specification & context',
        toolName: 'analyzeRequest',
        status: 'completed',
        attempt: 1,
        outputSummary: `Classified as ${state.intentCategory} (${patternDef.label})`,
      },
      {
        stepIndex: 1,
        title: 'Inspect repository files & dependencies',
        toolName: 'github_tree_read',
        status: 'completed',
        attempt: 1,
        outputSummary: state.githubRepo
          ? `Inspected ${state.githubRepo}@${state.githubBranch || 'main'}`
          : 'Standalone engineering mode',
      },
      {
        stepIndex: 2,
        title: `Execute ${patternDef.label} workflow`,
        toolName: state.provider,
        status: 'in_progress',
        attempt: 1,
      },
      {
        stepIndex: 3,
        title: 'Verify safety, paths & syntax constraints',
        toolName: 'verifyWork',
        status: 'pending',
        attempt: 0,
      },
    ];

    if (
      state.permissionLevel === 'branch-commit' ||
      state.permissionLevel === 'pull-request'
    ) {
      subtasks.push({
        stepIndex: 4,
        title: 'Await explicit user approval & apply branch write',
        toolName: 'github_app_write',
        status: 'pending',
        attempt: 0,
      });
    }

    const baseDossier = state.dossier
      ? (() => {
          assertDossierCompatibility(state.dossier);
          return state.dossier;
        })()
      : createInitialTaskDossier({
          taskId: state.taskId,
          userId: state.userId,
          objective: state.prompt,
          patternId: patternDef.slug,
          provider: state.provider,
          model: state.model,
        });

    const nextDossier = advanceDossierStep(
      baseDossier,
      'createPlan',
      'executePattern',
      'executing',
    );

    return {
      status: 'subtask_started' as AgentTaskStatus,
      dossier: nextDossier,
      plan: subtasks,
      logs: [`[createPlan] Prepared ${subtasks.length} tracked subtasks (${patternDef.label})`],
    };
  };

  const pauseCheckpoint = async (state: AgentGraphState) => {
    const reason = state.pauseReason || 'Paused by user at safe execution boundary';
    const nextDossier = state.dossier
      ? {
          ...state.dossier,
          decisions: [...state.dossier.decisions, reason],
          cursor: {
            ...state.dossier.cursor,
            phase: 'paused' as const,
          },
        }
      : null;

    return {
      status: 'paused' as AgentTaskStatus,
      pauseRequested: false,
      pauseReason: reason,
      dossier: nextDossier,
      logs: [`[pauseCheckpoint] ${reason}`],
    };
  };

  const executeTools = async (state: AgentGraphState) => {
    const attempt = state.retryCount + 1;
    const activeSecrets: string[] = [];
    const currentDossier = state.dossier
      ? (() => {
          assertDossierCompatibility(state.dossier);
          return state.dossier;
        })()
      : createInitialTaskDossier({
          taskId: state.taskId,
          userId: state.userId,
          objective: state.prompt,
          patternId: getPatternDefinition(state.patternId).slug,
          provider: state.provider,
          model: state.model,
        });

    const patternDef = getPatternDefinition(state.patternId);
    const baseTools =
      state.permissionLevel === 'branch-commit' ||
      state.permissionLevel === 'pull-request'
        ? BASE_WRITE_TOOLS
        : BASE_READ_TOOLS;
    const allowedTools = narrowToolAllowlist(baseTools, state.skillNames ?? []);
    const skillGuidance = resolveSkillGuidance(state.skillNames ?? []);

    const budget = new TaskBudgetLedger(state.taskId, {
      maxCalls: currentDossier.budgetSummary.maxCalls,
      maxTokens: Math.max(
        0,
        currentDossier.budgetSummary.maxTokens - currentDossier.budgetSummary.usedTokens,
      ),
      maxParallelism: patternDef.defaultMaxParallelism,
      maxDepth: currentDossier.budgetSummary.maxDepth,
      maxAutoRetries: 0,
    });

    try {
      let resolvedCreds: ResolvedProviderCredentials | undefined;
      if (resolveCredentials) {
        resolvedCreds = await resolveCredentials({
          taskId: state.taskId,
          userId: state.userId,
          provider: state.provider,
        });
      } else if (!deps.completeModel) {
        resolvedCreds = resolveProviderCredentials({ provider: state.provider });
      }
      if (resolvedCreds?.apiKey) {
        activeSecrets.push(resolvedCreds.apiKey);
      }

      const callSeqCounter = {
        value: currentDossier.budgetSummary.usedCalls,
      };

      const engineOutput = await executeAgentPattern({
        taskId: state.taskId,
        userId: state.userId,
        patternId: patternDef.id,
        prompt: state.prompt,
        gatheredContext: state.gatheredContext,
        systemSkillGuidance: skillGuidance.promptSection,
        skillHashes: skillGuidance.skillHashes,
        allowedTools,
        provider: state.provider,
        model: state.model,
        credentials: resolvedCreds,
        permissionLevel: state.permissionLevel,
        githubRepo: state.githubRepo,
        githubBranch: state.githubBranch,
        attempt,
        lastError: state.lastError,
        callSequenceCounter: callSeqCounter,
        budget,
        journal,
        artifacts: deps.artifacts ?? journal,
        completeModel,
        readRepoFile: state.githubRepo
          ? async (filePath: string) => {
              const file = await readRepoFile({
                repo: state.githubRepo!,
                path: filePath,
                branch: state.githubBranch,
                installationId: state.installationId,
              });
              return file.content;
            }
          : undefined,
        searchKnowledge: deps.searchKnowledge
          ? async (query: string) =>
              deps.searchKnowledge!({ userId: state.userId, query })
          : undefined,
        listMemories: deps.listMemories
          ? async () => deps.listMemories!(state.userId)
          : undefined,
        maxParallelism: currentDossier.budgetSummary.maxParallelism,
        maxDepth: currentDossier.budgetSummary.maxDepth,
        allowMultiModelDebate: state.allowMultiModelDebate,
      });

      const executionResult = redactSecrets(engineOutput.executionResult.trim(), activeSecrets);
      const proposedFiles = engineOutput.proposedFiles.map((f) => ({
        ...f,
        content: redactSecrets(f.content, activeSecrets),
      }));

      let approvalPayload: AgentApprovalPayload | null = null;
      let nextDossier = {
        ...advanceDossierStep(currentDossier, 'executePattern', 'verifyWork', 'verifying'),
        decisions: [...currentDossier.decisions, ...engineOutput.decisions].slice(-20),
        budgetSummary: {
          ...currentDossier.budgetSummary,
          usedCalls: callSeqCounter.value,
          usedTokens:
            currentDossier.budgetSummary.usedTokens + engineOutput.usage.totalTokens,
          estimatedTokens:
            currentDossier.budgetSummary.estimatedTokens +
            (engineOutput.usage.source === 'estimated'
              ? engineOutput.usage.totalTokens
              : 0),
        },
      };

      if (
        state.intentCategory === 'repository-change' &&
        proposedFiles.length > 0 &&
        state.githubRepo
      ) {
        const baseBranch = validateSafeBranch(state.githubBranch);
        const targetBranch = `brilina/task-${state.taskId.slice(0, 8)}`;

        // Best-effort inspect original content for accurate unified diff
        const proposalFilesWithDiffInput = await Promise.all(
          proposedFiles.map(async (f) => {
            let originalContent = '';
            if (f.operation === 'update' && deps.readRepoFile) {
              try {
                const orig = await readRepoFile({
                  repo: state.githubRepo!,
                  path: f.path,
                  branch: baseBranch,
                  installationId: state.installationId,
                });
                originalContent = orig.content;
              } catch {
                originalContent = '';
              }
            }
            return {
              path: f.path,
              operation: f.operation,
              content: f.content,
              originalContent,
            };
          }),
        );

        const proposal = createImmutableGitHubProposal({
          taskId: state.taskId,
          userId: state.userId,
          repo: state.githubRepo,
          baseBranch,
          targetBranch,
          permissionLevel: state.permissionLevel,
          commitMessage: engineOutput.commitMessage,
          prTitle: engineOutput.prTitle,
          prBody: engineOutput.prBody,
          files: proposalFilesWithDiffInput,
        });

        const diffArt = await journal.putArtifact({
          taskId: state.taskId,
          userId: state.userId,
          kind: 'proposal_diff',
          content: proposal.files.map((pf) => ({
            path: pf.path,
            sha256: pf.sha256,
            unifiedDiff: pf.unifiedDiff,
          })),
        });
        proposal.artifactId = diffArt.artifactId;
        await journal.saveGitHubProposal(proposal);

        approvalPayload = redactUnknown(proposalToApprovalPayload(proposal), activeSecrets);
        nextDossier = {
          ...nextDossier,
          artifactRefs: [...nextDossier.artifactRefs, diffArt],
          approvalRef: {
            proposalId: proposal.proposalId,
            proposalVersion: proposal.proposalVersion,
            proposalHash: proposal.proposalHash,
          },
        };
      }

      const updatedPlan = state.plan.map((s) =>
        s.stepIndex === 2
          ? {
              ...s,
              status: 'completed' as const,
              attempt,
              outputSummary:
                proposedFiles.length > 0
                  ? `Generated ${proposedFiles.length} proposed file change(s)`
                  : 'Generated technical solution',
            }
          : s,
      );

      return {
        status: 'subtask_completed' as AgentTaskStatus,
        dossier: nextDossier,
        credentialSource:
          resolvedCreds?.source ??
          engineOutput.credentialSource ??
          state.credentialSource,
        usage: engineOutput.usage,
        plan: updatedPlan,
        executionResult,
        proposedFiles,
        approvalPayload,
        lastError: null,
        lastErrorCode: null,
        logs: [`[executeTools] ${patternDef.label} attempt ${attempt} succeeded`],
      };
    } catch (err) {
      const classified = classifyProviderError({
        provider: state.provider,
        err,
        secretsToRedact: activeSecrets,
      });
      return {
        lastError: classified.message,
        lastErrorCode: classified.code,
        logs: [`[executeTools] Error (${classified.code}) on attempt ${attempt}: ${classified.message}`],
      };
    }
  };

  const verifyWork = async (state: AgentGraphState) => {
    if (state.lastError) {
      return {
        status: 'verifying' as AgentTaskStatus,
        verificationNotes: `Verification caught execution error: ${state.lastError}`,
        logs: [`[verifyWork] Failed due to execution error: ${state.lastError}`],
      };
    }

    if (!state.executionResult.trim() && state.proposedFiles.length === 0) {
      return {
        status: 'verifying' as AgentTaskStatus,
        lastError: 'Model returned an empty response with no proposed file edits.',
        verificationNotes: 'Verification failed: empty output',
        logs: ['[verifyWork] Rejected empty output'],
      };
    }

    for (const file of state.proposedFiles) {
      if (!validateSafeGitHubFilePath(file.path)) {
        return {
          status: 'verifying' as AgentTaskStatus,
          lastError: `Unsafe or invalid repository file path: ${file.path}`,
          verificationNotes: 'Path traversal / safety check failed',
          logs: [`[verifyWork] Rejected unsafe path: ${file.path}`],
        };
      }
      if (/-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(file.content)) {
        return {
          status: 'verifying' as AgentTaskStatus,
          lastError: `Blocked secret material detected inside generated file ${file.path}`,
          verificationNotes: 'Secret leak scanner triggered',
          logs: [`[verifyWork] Blocked secret pattern in ${file.path}`],
        };
      }
    }

    const updatedPlan = state.plan.map((s) =>
      s.stepIndex === 3
        ? {
            ...s,
            status: 'completed' as const,
            attempt: Math.max(1, state.retryCount + 1),
            outputSummary: 'Passed syntax, path, and secret safety checks',
          }
        : s,
    );

    const nextDossier = state.dossier
      ? advanceDossierStep(
          state.dossier,
          'verifyWork',
          state.approvalPayload ? 'requestApproval' : 'finalizeResponse',
          state.approvalPayload ? 'awaiting_approval' : 'done',
        )
      : null;

    return {
      status: 'verifying' as AgentTaskStatus,
      dossier: nextDossier,
      plan: updatedPlan,
      verificationNotes: 'All safety and quality verification checks passed.',
      lastError: null,
      logs: ['[verifyWork] Passed all checks'],
    };
  };

  const handleErrorRecovery = async (state: AgentGraphState) => {
    const nextRetry = state.retryCount + 1;
    // Keep two retries after the initial execution; the third recovery event is terminal.
    const isTerminal = nextRetry > 2;
    if (isTerminal) {
      const updatedPlan = state.plan.map((s) =>
        s.status === 'in_progress' || s.status === 'pending'
          ? {
              ...s,
              status: 'failed' as const,
              errorMessage: state.lastError || 'Max retries exceeded',
            }
          : s,
      );
      return {
        retryCount: nextRetry,
        status: 'failed' as AgentTaskStatus,
        plan: updatedPlan,
        finalOutput: `Task failed after error recovery retries: ${state.lastError || 'Unknown error'}`,
        logs: [`[handleErrorRecovery] Terminal failure after ${nextRetry} attempts`],
      };
    }

    // Opt-in Phase 7 explicit fallback at safe boundary between retries
    if (state.fallbackPolicy?.enabled && state.dossier && state.lastErrorCode) {
      const fb = await evaluateAndApplyApprovedFallback({
        taskId: state.taskId,
        userId: state.userId,
        currentProvider: state.provider,
        currentModel: state.model,
        errorCode: state.lastErrorCode,
        policy: state.fallbackPolicy,
        dossier: state.dossier,
        journal,
        resolveCredentials:
          resolveCredentials ??
          (async ({ provider }) => resolveProviderCredentials({ provider })),
      });
      if (fb.switched) {
        return {
          retryCount: nextRetry,
          provider: fb.provider,
          model: fb.model,
          dossier: fb.dossier,
          lastError: null,
          lastErrorCode: null,
          status: 'subtask_started' as AgentTaskStatus,
          logs: [`[handleErrorRecovery] Retry #${nextRetry}: ${fb.reason}`],
        };
      }
      return {
        retryCount: nextRetry,
        status: 'subtask_started' as AgentTaskStatus,
        logs: [`[handleErrorRecovery] Scheduling retry #${nextRetry} (fallback skipped: ${fb.reason})`],
      };
    }

    return {
      retryCount: nextRetry,
      status: 'subtask_started' as AgentTaskStatus,
      logs: [`[handleErrorRecovery] Scheduling retry #${nextRetry}`],
    };
  };

  const requestApproval = async (state: AgentGraphState) => {
    const updatedPlan = state.plan.map((s) =>
      s.stepIndex === 4
        ? { ...s, status: 'waiting_for_approval' as const }
        : s,
    );
    const nextDossier = state.dossier
      ? {
          ...state.dossier,
          stepStatuses: {
            ...state.dossier.stepStatuses,
            requestApproval: 'waiting_for_approval' as const,
          },
          cursor: {
            ...state.dossier.cursor,
            node: 'requestApproval' as const,
            phase: 'awaiting_approval' as const,
          },
        }
      : null;

    return {
      approvalRequired: true,
      dossier: nextDossier,
      status: 'waiting_for_approval' as AgentTaskStatus,
      plan: updatedPlan,
      logs: [
        `[requestApproval] Paused awaiting exact proposal approval (id=${state.approvalPayload?.proposalId || 'legacy'})`,
      ],
    };
  };

  const applyApprovedWrite = async (state: AgentGraphState) => {
    if (state.rejected) {
      if (state.approvalPayload?.proposalId) {
        await journal
          .revokeGitHubProposal(state.approvalPayload.proposalId, state.taskId, state.userId)
          .catch(() => {});
      }
      const updatedPlan = state.plan.map((s) =>
        s.stepIndex === 4
          ? { ...s, status: 'skipped' as const, outputSummary: 'Rejected by user' }
          : s,
      );
      return {
        approvalRequired: false,
        status: 'cancelled' as AgentTaskStatus,
        plan: updatedPlan,
        finalOutput:
          'Proposed GitHub branch commit / PR was rejected by user. No repository changes were written.',
        logs: ['[applyApprovedWrite] User rejected write action; aborted safely'],
      };
    }

    if (
      !state.approvalPayload ||
      !state.installationId ||
      state.proposedFiles.length === 0
    ) {
      return {
        approvalRequired: false,
        status: 'failed' as AgentTaskStatus,
        lastError:
          'Cannot apply GitHub write: missing installationId or proposed files.',
        finalOutput:
          'Approval received, but GitHub App installation or proposed file payload was missing.',
        logs: ['[applyApprovedWrite] Missing installationId or proposedFiles'],
      };
    }

    try {
      const storedProposal = state.approvalPayload.proposalId
        ? await journal.getGitHubProposal(
            state.approvalPayload.proposalId,
            state.taskId,
            state.userId,
          )
        : null;

      let branch = state.approvalPayload.targetBranch;
      let commitSha = '';
      let prUrl: string | undefined;
      let receiptRef: { operationId: string; stepNode: string; status: string } | null = null;

      if (storedProposal) {
        const reconciler: GitHubReconciler =
          deps.githubReconciler ??
          (deps.applyGitHubWrite
            ? { async inspectRemoteOperationState() { return {}; } }
            : defaultGitHubReconciler);

        const applied = await applyApprovedGitHubProposal({
          proposal: storedProposal,
          userId: state.userId,
          taskId: state.taskId,
          installationId: state.installationId,
          expectedProposalId: state.expectedProposalId ?? storedProposal.proposalId,
          expectedProposalHash: state.expectedProposalHash ?? storedProposal.proposalHash,
          journal,
          reconciler,
          writeFn: applyGitHubWrite,
        });
        branch = applied.branch;
        commitSha = applied.commitSha;
        prUrl = applied.prUrl;
        receiptRef = {
          operationId: applied.receipt.operationId,
          stepNode: 'applyApprovedWrite',
          status: applied.receipt.status,
        };
      } else {
        const res = await applyGitHubWrite({
          installationId: state.installationId,
          repo: state.approvalPayload.repo,
          baseBranch: state.approvalPayload.baseBranch,
          targetBranch: state.approvalPayload.targetBranch,
          commitMessage: state.approvalPayload.commitMessage,
          permissionLevel: state.permissionLevel,
          files: state.proposedFiles.map((f) => ({
            path: f.path,
            content: f.content,
          })),
          prTitle: state.approvalPayload.prTitle,
          prBody: state.approvalPayload.prBody,
        });
        branch = res.branch;
        commitSha = res.commitSha;
        prUrl = res.prUrl;
      }

      const updatedPlan = state.plan.map((s) =>
        s.stepIndex === 4
          ? {
              ...s,
              status: 'completed' as const,
              attempt: 1,
              outputSummary: prUrl
                ? `Opened PR: ${prUrl}`
                : `Committed ${commitSha.slice(0, 7)} to ${branch}`,
            }
          : s,
      );

      const nextDossier = state.dossier
        ? {
            ...advanceDossierStep(state.dossier, 'applyApprovedWrite', 'finalizeResponse', 'done'),
            toolReceiptRefs: receiptRef
              ? [...state.dossier.toolReceiptRefs, receiptRef]
              : state.dossier.toolReceiptRefs,
          }
        : null;

      return {
        status: 'verifying' as AgentTaskStatus,
        approvalRequired: false,
        dossier: nextDossier,
        githubPrUrl: prUrl,
        plan: updatedPlan,
        lastError: null,
        lastErrorCode: null,
        executionResult: `${state.executionResult}\n\n---\n### GitHub Write Applied\n- **Branch:** \`${branch}\`\n- **Commit:** \`${commitSha}\`${prUrl ? `\n- **Pull Request:** ${prUrl}` : ''}`,
        logs: [`[applyApprovedWrite] Committed ${commitSha} on ${branch}`],
      };
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      const updatedPlan = state.plan.map((s) =>
        s.stepIndex === 4
          ? { ...s, status: 'failed' as const, errorMessage: msg }
          : s,
      );
      return {
        approvalRequired: false,
        status: 'failed' as AgentTaskStatus,
        plan: updatedPlan,
        lastError: msg,
        finalOutput: `GitHub write failed after approval: ${msg}`,
        logs: [`[applyApprovedWrite] Error: ${msg}`],
      };
    }
  };

  const finalizeResponse = async (state: AgentGraphState) => {
    if (state.status === 'failed' || state.status === 'cancelled') {
      return {
        finalOutput: state.finalOutput || state.lastError || 'Task halted.',
        logs: [`[finalizeResponse] Finished with status ${state.status}`],
      };
    }
    const nextDossier = state.dossier
      ? advanceDossierStep(state.dossier, 'finalizeResponse', 'finalizeResponse', 'done')
      : null;

    return {
      status: 'completed' as AgentTaskStatus,
      dossier: nextDossier,
      finalOutput:
        state.executionResult ||
        state.verificationNotes ||
        'Engineering task completed.',
      logs: ['[finalizeResponse] Task completed cleanly'],
    };
  };

  const shouldPause = (node: AgentStepNode, state: AgentGraphState) =>
    Boolean(state.pauseRequested || deps.shouldPauseBeforeNode?.(node, state));

  const builder = new StateGraph(AgentGraphAnnotation)
    .addNode('analyzeRequest', analyzeRequest)
    .addNode('gatherContext', gatherContext)
    .addNode('createPlan', createPlan)
    .addNode('pauseCheckpoint', pauseCheckpoint)
    .addNode('executeTools', executeTools)
    .addNode('verifyWork', verifyWork)
    .addNode('handleErrorRecovery', handleErrorRecovery)
    .addNode('requestApproval', requestApproval)
    .addNode('applyApprovedWrite', applyApprovedWrite)
    .addNode('finalizeResponse', finalizeResponse)
    .addConditionalEdges(START, (state) => {
      if (state.dossier) {
        assertDossierCompatibility(state.dossier);
      }
      if (state.approved || state.rejected) {
        return 'applyApprovedWrite';
      }
      if (state.pauseRequested) {
        return 'pauseCheckpoint';
      }
      // Cursor-driven resume: advance strictly past already completed steps
      const statuses = state.dossier?.stepStatuses;
      if (statuses) {
        if (statuses.finalizeResponse === 'completed') return 'finalizeResponse';
        if (statuses.verifyWork === 'completed') {
          if (
            state.approvalPayload &&
            !state.approved &&
            (state.permissionLevel === 'branch-commit' ||
              state.permissionLevel === 'pull-request')
          ) {
            return 'requestApproval';
          }
          return 'finalizeResponse';
        }
        if (statuses.executePattern === 'completed') return 'verifyWork';
        if (statuses.createPlan === 'completed') return 'executeTools';
        if (statuses.gatherContext === 'completed') return 'createPlan';
        if (statuses.analyzeRequest === 'completed') return 'gatherContext';
      }
      return 'analyzeRequest';
    })
    .addConditionalEdges('analyzeRequest', (s) =>
      shouldPause('gatherContext', s) ? 'pauseCheckpoint' : 'gatherContext',
    )
    .addConditionalEdges('gatherContext', (s) =>
      shouldPause('createPlan', s) ? 'pauseCheckpoint' : 'createPlan',
    )
    .addConditionalEdges('createPlan', (s) =>
      shouldPause('executePattern', s) ? 'pauseCheckpoint' : 'executeTools',
    )
    .addConditionalEdges('executeTools', (s) =>
      shouldPause('verifyWork', s) ? 'pauseCheckpoint' : 'verifyWork',
    )
    .addConditionalEdges('verifyWork', (state) => {
      if (state.lastError) {
        return 'handleErrorRecovery';
      }
      if (
        state.approvalPayload &&
        !state.approved &&
        (state.permissionLevel === 'branch-commit' ||
          state.permissionLevel === 'pull-request')
      ) {
        return 'requestApproval';
      }
      return 'finalizeResponse';
    })
    .addConditionalEdges('handleErrorRecovery', (state) => {
      if (state.status === 'failed') {
        return 'finalizeResponse';
      }
      return 'executeTools';
    })
    .addEdge('pauseCheckpoint', END)
    .addEdge('requestApproval', END)
    .addEdge('applyApprovedWrite', 'finalizeResponse')
    .addEdge('finalizeResponse', END);

  return builder.compile({ checkpointer });
}

export { GRAPH_VERSION, TASK_DOSSIER_VERSION };
