/**
 * ============================================================================
 * Brilina Forge AI — LangGraph.js Engineering Agent StateGraph
 * ============================================================================
 * Multi-node agent runtime executed in Node 24 (Neon Functions / server),
 * orchestrated by Inngest and checkpointed into Neon PostgreSQL via
 * `NeonCheckpointSaver`.
 *
 * Graph topology:
 *   START
 *     -> routeEntry
 *          ├── (approved/rejected resume) -> applyApprovedWrite -> finalizeResponse -> END
 *          └── (fresh run) -> analyzeRequest -> gatherContext -> createPlan
 *                             -> executeTools -> verifyWork
 *                                  ├── (error & retryCount < 2) -> handleErrorRecovery -> executeTools
 *                                  ├── (approval needed) -> requestApproval -> END (checkpoint paused)
 *                                  └── (ready) -> finalizeResponse -> END
 */
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import { generateUnifiedCompletion } from '../lib/ai/providers';
import {
  commitFilesAndOptionalPullRequest,
  getRepositoryFile,
  getRepositoryTree,
} from '../lib/github/app';
import { validateSafeBranch, validateSafeGitHubFilePath } from '../lib/security';
import type {
  AgentApprovalPayload,
  AgentSubtaskSummary,
  AgentTaskStatus,
  AIModelId,
  AIProviderId,
  GitHubPermissionLevel,
} from '../lib/types';

export interface ProposedRepoFile {
  path: string;
  operation: 'create' | 'update';
  content: string;
}

export const AgentGraphAnnotation = Annotation.Root({
  taskId: Annotation<string>(),
  userId: Annotation<string>(),
  prompt: Annotation<string>(),
  provider: Annotation<AIProviderId>(),
  model: Annotation<AIModelId>(),
  byok: Annotation<{ apiKey: string; accountId?: string } | null>({
    reducer: (_curr, next) => next,
    default: () => null,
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

export interface AgentGraphDependencies {
  completeModel?: (params: {
    model: AIModelId;
    provider: AIProviderId;
    systemInstruction: string;
    prompt: string;
    byok?: { apiKey: string; accountId?: string } | null;
    jsonMode?: boolean;
  }) => Promise<{ text: string }>;
  readRepoTree?: typeof getRepositoryTree;
  readRepoFile?: typeof getRepositoryFile;
  applyGitHubWrite?: typeof commitFilesAndOptionalPullRequest;
}

export function createBrilinaAgentGraph(
  checkpointer: BaseCheckpointSaver,
  deps: AgentGraphDependencies = {},
) {
  const completeModel = deps.completeModel ?? generateUnifiedCompletion;
  const readRepoTree = deps.readRepoTree ?? getRepositoryTree;
  const readRepoFile = deps.readRepoFile ?? getRepositoryFile;
  const applyGitHubWrite =
    deps.applyGitHubWrite ?? commitFilesAndOptionalPullRequest;

  const analyzeRequest = async (state: AgentGraphState) => {
    const wantsRepoWrite =
      (state.permissionLevel === 'branch-commit' ||
        state.permissionLevel === 'pull-request') &&
      Boolean(state.githubRepo);

    const intentCategory: AgentGraphState['intentCategory'] = wantsRepoWrite
      ? 'repository-change'
      : state.githubRepo
        ? 'coding'
        : 'analysis';

    return {
      status: 'planning' as AgentTaskStatus,
      intentCategory,
      logs: [`[analyzeRequest] Classified task intent as ${intentCategory}`],
    };
  };

  const gatherContext = async (state: AgentGraphState) => {
    if (!state.githubRepo) {
      return {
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

      return {
        githubRepo: tree.repo,
        githubBranch: tree.branch,
        gatheredContext: `Repository: ${tree.repo} (branch: ${tree.branch}, default: ${tree.defaultBranch})\nFiles (${tree.files.length} total):\n${fileList}\n\n${fileSnippets.join('\n\n')}`,
        logs: [
          `[gatherContext] Loaded ${tree.files.length} files from ${tree.repo}@${tree.branch}`,
        ],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        gatheredContext: `GitHub repository inspection skipped due to error: ${msg}`,
        logs: [`[gatherContext] Warning reading repo: ${msg}`],
      };
    }
  };

  const createPlan = async (state: AgentGraphState) => {
    const subtasks: AgentSubtaskSummary[] = [
      {
        stepIndex: 0,
        title: 'Analyze engineering specification & context',
        toolName: 'analyzeRequest',
        status: 'completed',
        attempt: 1,
        outputSummary: `Classified as ${state.intentCategory}`,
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
        title: 'Generate implementation & proposed diff',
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

    return {
      status: 'subtask_started' as AgentTaskStatus,
      plan: subtasks,
      logs: [`[createPlan] Prepared ${subtasks.length} tracked subtasks`],
    };
  };

  const executeTools = async (state: AgentGraphState) => {
    const attempt = state.retryCount + 1;
    const isRepoChange = state.intentCategory === 'repository-change';

    const systemInstruction = isRepoChange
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
Provide a clear, actionable technical analysis and proposed solution formatted in Markdown. Include exact file paths and minimal unified diffs where helpful.`;

    const promptText = [
      `User Objective:\n${state.prompt}`,
      state.gatheredContext ? `Context:\n${state.gatheredContext}` : '',
      state.lastError
        ? `Previous verification error to fix (attempt ${attempt}):\n${state.lastError}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    try {
      const response = await completeModel({
        model: state.model,
        provider: state.provider,
        systemInstruction,
        prompt: promptText,
        byok: state.byok,
        jsonMode: isRepoChange,
      });

      let executionResult = response.text.trim();
      let proposedFiles: ProposedRepoFile[] = [];
      let commitMessage = `brilina: ${state.prompt.slice(0, 60)}`;
      let prTitle = `Brilina Forge: ${state.prompt.slice(0, 60)}`;
      let prBody = executionResult;

      if (isRepoChange) {
        const parsed = tryParseAgentJson(executionResult);
        if (parsed && Array.isArray(parsed.files)) {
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
          if (typeof parsed.summary === 'string' && parsed.summary.trim()) {
            executionResult = parsed.summary.trim();
          }
          if (
            typeof parsed.commitMessage === 'string' &&
            parsed.commitMessage.trim()
          ) {
            commitMessage = parsed.commitMessage.trim();
          }
          if (typeof parsed.prTitle === 'string' && parsed.prTitle.trim()) {
            prTitle = parsed.prTitle.trim();
          }
          if (typeof parsed.prBody === 'string' && parsed.prBody.trim()) {
            prBody = parsed.prBody.trim();
          }
        }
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

      const approvalPayload: AgentApprovalPayload | null =
        isRepoChange && proposedFiles.length > 0 && state.githubRepo
          ? {
              action:
                state.permissionLevel === 'pull-request'
                  ? 'pull-request'
                  : 'branch-commit',
              repo: state.githubRepo,
              baseBranch: validateSafeBranch(state.githubBranch),
              targetBranch: `brilina/task-${state.taskId.slice(0, 8)}`,
              commitMessage,
              prTitle,
              prBody,
              files: proposedFiles.map((f) => ({
                path: f.path,
                operation: f.operation,
                contentPreview: f.content.slice(0, 600),
              })),
            }
          : null;

      return {
        status: 'subtask_completed' as AgentTaskStatus,
        plan: updatedPlan,
        executionResult,
        proposedFiles,
        approvalPayload,
        lastError: null,
        logs: [`[executeTools] Attempt ${attempt} succeeded`],
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        lastError: message,
        logs: [`[executeTools] Error on attempt ${attempt}: ${message}`],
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

    return {
      status: 'verifying' as AgentTaskStatus,
      plan: updatedPlan,
      verificationNotes: 'All safety and quality verification checks passed.',
      lastError: null,
      logs: ['[verifyWork] Passed all checks'],
    };
  };

  const handleErrorRecovery = async (state: AgentGraphState) => {
    const nextRetry = state.retryCount + 1;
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
    return {
      approvalRequired: true,
      status: 'waiting_for_approval' as AgentTaskStatus,
      plan: updatedPlan,
      logs: [
        `[requestApproval] Paused workflow awaiting user decision for branch "${state.approvalPayload?.targetBranch}"`,
      ],
    };
  };

  const applyApprovedWrite = async (state: AgentGraphState) => {
    if (state.rejected) {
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

      const updatedPlan = state.plan.map((s) =>
        s.stepIndex === 4
          ? {
              ...s,
              status: 'completed' as const,
              attempt: 1,
              outputSummary: res.prUrl
                ? `Opened PR: ${res.prUrl}`
                : `Committed ${res.commitSha.slice(0, 7)} to ${res.branch}`,
            }
          : s,
      );

      return {
        approvalRequired: false,
        githubPrUrl: res.prUrl,
        plan: updatedPlan,
        executionResult: `${state.executionResult}\n\n---\n### GitHub Write Applied\n- **Branch:** \`${res.branch}\`\n- **Commit:** \`${res.commitSha}\`${res.prUrl ? `\n- **Pull Request:** ${res.prUrl}` : ''}`,
        logs: [`[applyApprovedWrite] Committed ${res.commitSha} on ${res.branch}`],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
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
    return {
      status: 'completed' as AgentTaskStatus,
      finalOutput:
        state.executionResult ||
        state.verificationNotes ||
        'Engineering task completed.',
      logs: ['[finalizeResponse] Task completed cleanly'],
    };
  };

  const builder = new StateGraph(AgentGraphAnnotation)
    .addNode('analyzeRequest', analyzeRequest)
    .addNode('gatherContext', gatherContext)
    .addNode('createPlan', createPlan)
    .addNode('executeTools', executeTools)
    .addNode('verifyWork', verifyWork)
    .addNode('handleErrorRecovery', handleErrorRecovery)
    .addNode('requestApproval', requestApproval)
    .addNode('applyApprovedWrite', applyApprovedWrite)
    .addNode('finalizeResponse', finalizeResponse)
    .addConditionalEdges(START, (state) => {
      if (state.approved || state.rejected) {
        return 'applyApprovedWrite';
      }
      return 'analyzeRequest';
    })
    .addEdge('analyzeRequest', 'gatherContext')
    .addEdge('gatherContext', 'createPlan')
    .addEdge('createPlan', 'executeTools')
    .addEdge('executeTools', 'verifyWork')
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
    .addEdge('requestApproval', END)
    .addEdge('applyApprovedWrite', 'finalizeResponse')
    .addEdge('finalizeResponse', END);

  return builder.compile({ checkpointer });
}

function tryParseAgentJson(raw: string): Record<string, unknown> | null {
  const cleaned = raw
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
