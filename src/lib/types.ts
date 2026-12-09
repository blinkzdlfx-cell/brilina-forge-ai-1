export type AIProviderId = 'gemini' | 'groq' | 'cloudflare' | 'huggingface';

export type GeminiModelId =
  | 'gemini-4-hydrogen'
  | 'gemini-3.1-flash-lite';

export type AIModelId =
  | GeminiModelId
  | 'llama-3.3-70b-versatile'
  | 'deepseek-r1-distill-llama-70b'
  | 'qwen-qwq-32b'
  | '@cf/meta/llama-3.3-70b-instruct-fp8-fast'
  | '@cf/qwen/qwen2.5-coder-32b-instruct'
  | 'meta-llama/Llama-3.3-70B-Instruct'
  | 'Qwen/Qwen2.5-Coder-32B-Instruct';

export type ThinkingDepth = 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH';

export type ProviderReadinessStatus =
  | 'connected'
  | 'not_configured'
  | 'invalid'
  | 'unavailable';

export type GitHubPermissionLevel =
  | 'read-only'
  | 'propose-changes'
  | 'branch-commit'
  | 'pull-request';

export type AgentTaskStatus =
  | 'task_created'
  | 'planning'
  | 'subtask_started'
  | 'subtask_completed'
  | 'paused'
  | 'waiting_for_approval'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface ModelOption {
  id: AIModelId;
  provider: AIProviderId;
  providerLabel: string;
  label: string;
  description: string;
  supportsThinking: boolean;
  supportsGrounding: boolean;
  freeTierSupported: boolean;
  requiresByokOrSecret: boolean;
}

export interface Attachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: 'file' | 'image' | 'drive' | 'github';
  dataUrl?: string;
  textContent?: string;
  storagePath?: string;
}

export interface GroundingSource {
  uri: string;
  title?: string;
}

export interface TokenUsage {
  promptTokens: number;
  outputTokens: number;
  thinkingTokens?: number;
  totalTokens: number;
  source?: 'reported' | 'estimated' | 'unknown';
  cached?: boolean;
}

export interface ToolPart {
  id: string;
  title: string;
  kind:
    | 'file-context'
    | 'drive-doc'
    | 'json-output'
    | 'vector-rag'
    | 'github-repo'
    | 'agent-tool';
  summary: string;
  metadata?: Record<string, string>;
}

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string;
  attachments?: Attachment[];
  toolParts?: ToolPart[];
  groundingSources?: GroundingSource[];
  usage?: TokenUsage;
  feedback?: 'like' | 'dislike' | null;
  error?: string;
  model?: AIModelId;
  provider?: AIProviderId;
  createdAt: number;
}

export interface Conversation {
  id: string;
  title: string;
  messages: Message[];
  model: AIModelId;
  createdAt: number;
  updatedAt: number;
}

export interface GitHubConfig {
  repo: string; // owner/repo
  branch: string;
  accessMode: GitHubPermissionLevel;
  installationId?: number;
  accountLogin?: string;
  selectedPaths: string[];
  appInstalled: boolean;
  /** Phase 8: Off by default. Only reads untrusted repo AGENTS.md/.agents/skills when explicitly enabled. */
  repoSkillsOptIn?: boolean;
}

export interface GitHubInstallationRecord {
  id: string;
  installationId: number;
  accountLogin: string;
  accountType: string;
  selectedRepo?: string;
  defaultBranch: string;
  permissionLevel: GitHubPermissionLevel;
  createdAt: string;
  updatedAt: string;
}

export interface AuthUser {
  userId: string;
  email: string;
  displayName: string;
  emailConfirmed?: boolean;
}

export interface ProviderConfigSummary {
  provider: AIProviderId;
  hasByokKey: boolean;
  keyHint?: string;
  accountId?: string;
  isEnabled: boolean;
  systemConfigured: boolean;
  status: ProviderReadinessStatus;
  lastVerifiedAt?: string;
}

export interface AgentSubtaskSummary {
  stepIndex: number;
  title: string;
  toolName?: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped' | 'waiting_for_approval';
  attempt: number;
  outputSummary?: string;
  errorMessage?: string;
}

export type PatternId =
  | '01' | '02' | '03' | '04' | '05'
  | '06' | '07' | '08' | '09' | '10'
  | '11' | '12' | '13' | '14' | '15'
  | '16' | '17' | '18' | '19' | '20';

export interface FallbackPolicy {
  enabled: boolean;
  approvedTargets: Array<{ provider: AIProviderId; model: AIModelId }>;
}

export interface ProviderHistoryEntry {
  fromProvider: AIProviderId;
  fromModel: AIModelId;
  toProvider: AIProviderId;
  toModel: AIModelId;
  reason: string;
  mode: 'manual' | 'auto-fallback';
  switchedAt: string;
}

export interface TaskBudgetSummary {
  maxModelCalls: number;
  usedModelCalls: number;
  maxTokens: number;
  usedTokens: number;
  estimatedTokens: number;
  maxParallelBranches: number;
  maxDepth: number;
  maxAutoRetries: number;
}

export interface AgentApprovalPayload {
  proposalId?: string;
  proposalVersion?: number;
  proposalHash?: string;
  expiresAt?: string;
  action: 'branch-commit' | 'pull-request';
  repo: string;
  baseBranch: string;
  targetBranch: string;
  commitMessage: string;
  prTitle?: string;
  prBody?: string;
  files: Array<{
    path: string;
    operation: 'create' | 'update';
    sha256?: string;
    unifiedDiff?: string;
    contentPreview: string;
  }>;
}

export interface UserTaskRecord {
  id: string;
  userId: string;
  conversationId?: string;
  title: string;
  prompt: string;
  provider: AIProviderId;
  model: AIModelId;
  patternId?: PatternId;
  skillNames?: string[];
  status: AgentTaskStatus;
  pauseReason?: string;
  idempotencyKey: string;
  inngestRunId?: string;
  neonExecutionId?: string;
  currentStage: string;
  progressPercent: number;
  approvalRequired: boolean;
  approvalPayload?: AgentApprovalPayload;
  approvalDecision?: 'approved' | 'rejected';
  resultSummary?: string;
  errorMessage?: string;
  githubRepo?: string;
  githubBranch?: string;
  githubPrUrl?: string;
  subtasks?: AgentSubtaskSummary[];
  budgetSummary?: TaskBudgetSummary;
  providerHistory?: ProviderHistoryEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface TaskProgressEvent {
  taskId: string;
  userId: string;
  status: AgentTaskStatus;
  stage: string;
  progressPercent: number;
  message: string;
  timestamp: string;
  approvalRequired?: boolean;
  resultSummary?: string;
  errorMessage?: string;
  githubPrUrl?: string;
}

export interface ChatSettings {
  systemInstruction: string;
  showReasoning: boolean;
  thinkingLevel: ThinkingDepth;
  userName: string;
  enableRagByDefault: boolean;
  github: GitHubConfig;
}

export type HistoryGroupLabel =
  | 'Today'
  | 'Previous 7 days'
  | 'Previous 30 days'
  | 'Older';

export interface GroupedConversations {
  label: HistoryGroupLabel;
  items: Conversation[];
}
