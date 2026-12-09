import { parseSseChunkBuffer } from './chatUtils';
import type {
  AIModelId,
  AIProviderId,
  ChatSettings,
  Conversation,
  FallbackPolicy,
  GitHubConfig,
  GitHubInstallationRecord,
  GitHubPermissionLevel,
  GroundingSource,
  Message,
  ModelOption,
  PatternId,
  ProviderConfigSummary,
  ThinkingDepth,
  TokenUsage,
  ToolPart,
  UserTaskRecord,
} from './types';
import type { KnowledgeChunk } from './vectorUtils';

export const MODEL_OPTIONS: ModelOption[] = [
  {
    id: 'gemini-4-hydrogen',
    provider: 'gemini',
    providerLabel: 'Google Gemini',
    label: 'gemini-4-hydrogen',
    description: 'Fast flagship model for reasoning, Agent Tools & Search grounding',
    supportsThinking: true,
    supportsGrounding: true,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
  {
    id: 'gemini-3.1-flash-lite',
    provider: 'gemini',
    providerLabel: 'Google Gemini',
    label: 'gemini-3.1-flash-lite',
    description: 'Lightweight ultra-low-latency edge responses & tool calls',
    supportsThinking: false,
    supportsGrounding: true,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
  {
    id: 'llama-3.3-70b-versatile',
    provider: 'groq',
    providerLabel: 'Groq',
    label: 'llama-3.3-70b-versatile',
    description: 'High-speed 70B inference on Groq LPU free tier',
    supportsThinking: false,
    supportsGrounding: false,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
  {
    id: 'deepseek-r1-distill-llama-70b',
    provider: 'groq',
    providerLabel: 'Groq',
    label: 'deepseek-r1-distill-llama-70b',
    description: 'Deep step-by-step reasoning distilled onto Groq LPU',
    supportsThinking: true,
    supportsGrounding: false,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
  {
    id: 'qwen-qwq-32b',
    provider: 'groq',
    providerLabel: 'Groq',
    label: 'qwen-qwq-32b',
    description: 'Compact QwQ reasoning & coding model on Groq',
    supportsThinking: true,
    supportsGrounding: false,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
  {
    id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    provider: 'cloudflare',
    providerLabel: 'Cloudflare Workers AI',
    label: 'llama-3.3-70b-fp8-fast',
    description: 'Edge-native Llama 3.3 (10,000 Neurons/day free)',
    supportsThinking: false,
    supportsGrounding: false,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
  {
    id: '@cf/qwen/qwen2.5-coder-32b-instruct',
    provider: 'cloudflare',
    providerLabel: 'Cloudflare Workers AI',
    label: 'qwen2.5-coder-32b',
    description: 'Edge code generation & PR review on Cloudflare Workers AI',
    supportsThinking: false,
    supportsGrounding: false,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
  {
    id: 'meta-llama/Llama-3.3-70B-Instruct',
    provider: 'huggingface',
    providerLabel: 'Hugging Face',
    label: 'Llama-3.3-70B-Instruct',
    description: 'Optional serverless OpenAI-compatible router on Hugging Face',
    supportsThinking: false,
    supportsGrounding: false,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
  {
    id: 'Qwen/Qwen2.5-Coder-32B-Instruct',
    provider: 'huggingface',
    providerLabel: 'Hugging Face',
    label: 'Qwen2.5-Coder-32B-Instruct',
    description: 'Optional open-weights code & TypeScript specialist via Hugging Face',
    supportsThinking: false,
    supportsGrounding: false,
    freeTierSupported: true,
    requiresByokOrSecret: true,
  },
];

export function getProviderForModel(modelId: AIModelId): AIProviderId {
  return (
    MODEL_OPTIONS.find((m) => m.id === modelId)?.provider ?? 'gemini'
  );
}

export interface HealthStatus {
  ok: boolean;
  app: string;
  dbProvider: string;
  supabaseConfigured?: boolean;
  neonConfigured?: boolean;
  inngestConfigured?: boolean;
  encryptionConfigured?: boolean;
  githubOauthConfigured: boolean;
  githubApp?: {
    configured: boolean;
    appSlug?: string;
    webhookConfigured: boolean;
    oauthConfigured?: boolean;
    installUrl?: string;
  };
  providers: Record<AIProviderId, boolean>;
}

export async function fetchHealthStatus(): Promise<HealthStatus> {
  const res = await fetch('/api/health');
  if (!res.ok) {
    throw new Error(`Health check failed (${res.status})`);
  }
  return (await res.json()) as HealthStatus;
}

export interface StreamChatParams {
  model: AIModelId;
  messages: Message[];
  systemInstruction: string;
  showReasoning?: boolean;
  thinkingLevel?: ThinkingDepth;
  useGoogleSearch?: boolean;
  useUrlContext?: boolean;
  useTools?: boolean;
  jsonMode?: boolean;
  ragContextBlock?: string;
  githubConfig?: GitHubConfig;
  authToken?: string | null;
  signal?: AbortSignal;
  onStart?: () => void;
  onToken: (token: string) => void;
  onThought?: (thought: string) => void;
  onSources?: (sources: GroundingSource[]) => void;
  onToolPart?: (tool: ToolPart) => void;
  onUsage?: (usage: TokenUsage) => void;
  onFinish: () => void;
  onError: (message: string) => void;
}

export async function streamChatResponse({
  model,
  messages,
  systemInstruction,
  showReasoning = true,
  thinkingLevel = 'HIGH',
  useGoogleSearch = false,
  useUrlContext = false,
  useTools = false,
  jsonMode = false,
  ragContextBlock,
  githubConfig,
  authToken,
  signal,
  onStart,
  onToken,
  onThought,
  onSources,
  onToolPart,
  onUsage,
  onFinish,
  onError,
}: StreamChatParams): Promise<void> {
  onStart?.();

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (authToken) {
      headers.Authorization = `Bearer ${authToken}`;
    }

    const response = await fetch('/api/chat/stream', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        provider: getProviderForModel(model),
        systemInstruction,
        showReasoning,
        thinkingLevel,
        useGoogleSearch,
        useUrlContext,
        useTools,
        jsonMode,
        ragContextBlock,
        githubConfig:
          githubConfig && githubConfig.repo
            ? {
                repo: githubConfig.repo,
                branch: githubConfig.branch,
                accessMode: githubConfig.accessMode,
              }
            : undefined,
        messages: messages.map((msg) => ({
          role: msg.role,
          content: msg.content,
          attachments: msg.attachments ?? [],
        })),
      }),
      signal,
    });

    if (!response.ok) {
      let errMsg = `Request failed (${response.status})`;
      try {
        const data = (await response.json()) as { error?: string };
        if (data?.error) errMsg = data.error;
      } catch {
        const text = await response.text().catch(() => '');
        if (text) errMsg = text;
      }
      onError(errMsg);
      return;
    }

    if (!response.body) {
      onError('Streaming response body is unavailable.');
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finished = false;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const { events, remainder } = parseSseChunkBuffer(buffer);
      buffer = remainder;

      for (const evt of events) {
        if (evt.type === 'thought' && evt.text) {
          onThought?.(evt.text);
        } else if (evt.type === 'token' && evt.text) {
          onToken(evt.text);
        } else if (evt.type === 'sources' && Array.isArray(evt.sources)) {
          onSources?.(evt.sources);
        } else if (evt.type === 'tool' && evt.tool) {
          onToolPart?.(evt.tool);
        } else if (evt.type === 'usage' && evt.usage) {
          onUsage?.(evt.usage);
        } else if (evt.type === 'error') {
          onError(evt.error || 'AI provider error occurred.');
          finished = true;
          return;
        } else if (evt.type === 'done') {
          finished = true;
          onFinish();
          return;
        }
      }
    }

    if (buffer.trim()) {
      const { events } = parseSseChunkBuffer(`${buffer}\n\n`);
      for (const evt of events) {
        if (evt.type === 'thought' && evt.text) onThought?.(evt.text);
        else if (evt.type === 'token' && evt.text) onToken(evt.text);
        else if (evt.type === 'sources' && Array.isArray(evt.sources)) {
          onSources?.(evt.sources);
        } else if (evt.type === 'tool' && evt.tool) {
          onToolPart?.(evt.tool);
        } else if (evt.type === 'usage' && evt.usage) {
          onUsage?.(evt.usage);
        } else if (evt.type === 'error') {
          onError(evt.error || 'AI provider error occurred.');
          return;
        }
      }
    }

    if (!finished) {
      onFinish();
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      onFinish();
      return;
    }
    const message =
      err instanceof Error ? err.message : 'Unexpected streaming error.';
    onError(message);
  }
}

export interface EmbeddingSpaceMeta {
  spaceId: string;
  provider: string;
  model: string;
  modelVersion: string;
  dimensions: number;
  indexVersion: number;
  label: string;
}

export interface ReindexJobMeta {
  jobId: string;
  sourceSpaceId: string;
  targetSpace: EmbeddingSpaceMeta;
  status: string;
  processedChunks: number;
  totalChunks: number;
  errorMessage?: string;
  createdAt?: string;
  updatedAt: string;
}

export async function fetchRagSpaces(authToken?: string | null): Promise<{
  supportedSpaces: EmbeddingSpaceMeta[];
  activeSpace: EmbeddingSpaceMeta | null;
  jobs: ReindexJobMeta[];
}> {
  const headers: Record<string, string> = {};
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  const res = await fetch('/api/rag/spaces', { headers });
  const data = (await res.json()) as {
    supportedSpaces?: EmbeddingSpaceMeta[];
    activeSpace?: EmbeddingSpaceMeta | null;
    jobs?: ReindexJobMeta[];
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to load embedding spaces.');
  }
  return {
    supportedSpaces: data.supportedSpaces ?? [],
    activeSpace: data.activeSpace ?? null,
    jobs: data.jobs ?? [],
  };
}

export async function triggerRagReindex(
  authToken: string,
  payload: {
    action: 'start' | 'step' | 'cutover' | 'rollback';
    targetSpaceId?: string;
    jobId?: string;
    batchSize?: number;
  },
): Promise<ReindexJobMeta> {
  const res = await fetch('/api/rag/reindex', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify(payload),
  });
  const data = (await res.json()) as { job?: ReindexJobMeta; error?: string };
  if (!res.ok || !data.job) {
    throw new Error(data.error || 'Re-index action failed.');
  }
  return data.job;
}

export async function indexKnowledgeDocument(params: {
  title: string;
  source: KnowledgeChunk['source'];
  content: string;
  spaceId?: string;
  authToken?: string | null;
}): Promise<{
  provider: string;
  docId: string;
  spaceId?: string;
  chunks: KnowledgeChunk[];
}> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (params.authToken) {
    headers.Authorization = `Bearer ${params.authToken}`;
  }
  const res = await fetch('/api/knowledge/index', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: params.title,
      source: params.source,
      content: params.content,
      ...(params.spaceId ? { spaceId: params.spaceId } : {}),
    }),
  });
  const data = (await res.json()) as {
    provider?: string;
    docId?: string;
    spaceId?: string;
    chunks?: KnowledgeChunk[];
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to index document.');
  }
  return {
    provider: data.provider || 'local',
    docId: data.docId || '',
    spaceId: data.spaceId,
    chunks: data.chunks || [],
  };
}

export async function embedSearchQuery(
  query: string,
  authToken?: string | null,
  spaceId?: string,
): Promise<{
  provider: string;
  queryEmbedding: number[];
  remoteMatches: Array<{
    id: string;
    docId: string;
    title: string;
    source: KnowledgeChunk['source'];
    chunkIndex: number;
    content: string;
    similarity: number;
  }>;
}> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }
  const res = await fetch('/api/knowledge/search', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      query,
      ...(spaceId ? { spaceId } : {}),
    }),
  });
  const data = (await res.json()) as {
    provider?: string;
    queryEmbedding?: number[];
    matches?: Array<{
      id: string;
      docId: string;
      title: string;
      source: KnowledgeChunk['source'];
      chunkIndex: number;
      content: string;
      similarity: number;
    }>;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || 'Vector search failed.');
  }
  return {
    provider: data.provider || 'local',
    queryEmbedding: data.queryEmbedding || [],
    remoteMatches: data.matches || [],
  };
}

export async function synthesizeGeminiSpeech(
  text: string,
  voiceName: string = 'Kore',
  authToken?: string | null,
): Promise<{ audioBase64: string; mimeType: string }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  const res = await fetch('/api/tts', {
    method: 'POST',
    headers,
    body: JSON.stringify({ text, voiceName }),
  });
  const data = (await res.json()) as {
    audioBase64?: string;
    mimeType?: string;
    error?: string;
  };
  if (!res.ok || !data.audioBase64) {
    throw new Error(data.error || 'Gemini TTS is unavailable.');
  }
  return {
    audioBase64: data.audioBase64,
    mimeType: data.mimeType || 'audio/wav',
  };
}

// ----------------------------------------------------------------------------
// Supabase Cloud Sync, Settings, Usage & Feedback
// ----------------------------------------------------------------------------
export async function fetchSyncedConversations(
  authToken: string,
): Promise<Conversation[]> {
  const res = await fetch('/api/conversations', {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  const data = (await res.json()) as {
    conversations?: Conversation[];
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to load synced conversations.');
  }
  return data.conversations ?? [];
}

export async function syncConversationToCloud(
  authToken: string,
  conversation: Conversation,
): Promise<void> {
  await fetch('/api/conversations', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({ conversation }),
  });
}

export async function fetchSyncedSettings(
  authToken: string,
): Promise<Partial<ChatSettings> | null> {
  const res = await fetch('/api/settings', {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { settings?: Partial<ChatSettings> | null };
  return data.settings ?? null;
}

export async function saveSyncedSettings(
  authToken: string,
  settings: ChatSettings,
): Promise<void> {
  await fetch('/api/settings', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({ settings }),
  });
}

export async function fetchUsageSummary(authToken: string): Promise<{
  totalRequests: number;
  totalPromptTokens: number;
  totalOutputTokens: number;
  byProvider: Record<string, { requests: number; tokens: number }>;
}> {
  const res = await fetch('/api/usage', {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  if (!res.ok) {
    throw new Error('Failed to load usage logs.');
  }
  return (await res.json()) as {
    totalRequests: number;
    totalPromptTokens: number;
    totalOutputTokens: number;
    byProvider: Record<string, { requests: number; tokens: number }>;
  };
}

export async function submitMessageFeedback(
  authToken: string,
  params: {
    conversationId?: string;
    messageId: string;
    rating: 'like' | 'dislike';
  },
): Promise<void> {
  await fetch('/api/feedback', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify(params),
  });
}

// ----------------------------------------------------------------------------
// Encrypted BYOK AI Provider Vault API
// ----------------------------------------------------------------------------
export async function fetchProviderSummaries(
  authToken?: string | null,
): Promise<{
  authenticated: boolean;
  providers: ProviderConfigSummary[];
}> {
  const headers: Record<string, string> = {};
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  const res = await fetch('/api/providers', { headers });
  const data = (await res.json()) as {
    authenticated?: boolean;
    providers?: ProviderConfigSummary[];
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to load AI provider statuses.');
  }
  return {
    authenticated: Boolean(data.authenticated),
    providers: data.providers ?? [],
  };
}

export async function saveByokProviderKey(
  authToken: string,
  params: {
    provider: AIProviderId;
    apiKey: string;
    accountId?: string;
  },
): Promise<ProviderConfigSummary> {
  const res = await fetch('/api/providers', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify(params),
  });
  const data = (await res.json()) as {
    provider?: ProviderConfigSummary;
    error?: string;
  };
  if (!res.ok || !data.provider) {
    throw new Error(data.error || 'Failed to save encrypted BYOK key.');
  }
  return data.provider;
}

export async function deleteByokProviderKey(
  authToken: string,
  provider: AIProviderId,
): Promise<void> {
  const res = await fetch(`/api/providers/${encodeURIComponent(provider)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${authToken}` },
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || 'Failed removing BYOK key.');
  }
}

export async function verifyProviderKeyRequest(
  params: { provider: AIProviderId; apiKey?: string; accountId?: string },
  authToken?: string | null,
): Promise<{
  valid: boolean;
  status: 'connected' | 'invalid' | 'unavailable' | 'not_configured';
  message: string;
}> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  const res = await fetch('/api/providers/verify', {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  const data = (await res.json()) as {
    valid?: boolean;
    status?: 'connected' | 'invalid' | 'unavailable' | 'not_configured';
    message?: string;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || 'Verification failed.');
  }
  return {
    valid: Boolean(data.valid),
    status: data.status || 'unavailable',
    message: data.message || 'Verification complete.',
  };
}

// ----------------------------------------------------------------------------
// Durable Agent Tasks (LangGraph + Neon + Inngest)
// ----------------------------------------------------------------------------
export interface AgentPatternMeta {
  id: PatternId;
  name: string;
  category: string;
  description: string;
  defaultMaxCalls: number;
  defaultMaxTokens: number;
}

export interface RuntimeSkillMeta {
  name: string;
  description: string;
  suggestedPattern: PatternId;
  risk: 'read' | 'propose' | 'write';
  tokenBudget: number;
  bodyTokens: number;
  toolAllowlist: string[];
  contentHash: string;
}

export async function fetchAgentPatterns(): Promise<AgentPatternMeta[]> {
  const res = await fetch('/api/patterns');
  const data = (await res.json()) as {
    patterns?: AgentPatternMeta[];
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || 'Failed loading agent patterns.');
  }
  return data.patterns ?? [];
}

export async function fetchRuntimeSkills(): Promise<RuntimeSkillMeta[]> {
  const res = await fetch('/api/skills');
  const data = (await res.json()) as {
    skills?: RuntimeSkillMeta[];
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || 'Failed loading runtime skills.');
  }
  return data.skills ?? [];
}

export async function fetchAgentTasks(
  authToken: string,
): Promise<UserTaskRecord[]> {
  const res = await fetch('/api/tasks', {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  const data = (await res.json()) as {
    tasks?: UserTaskRecord[];
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || 'Failed loading agent tasks.');
  }
  return data.tasks ?? [];
}

export async function createAgentTask(
  authToken: string,
  params: {
    prompt: string;
    title?: string;
    model: AIModelId;
    patternId?: PatternId;
    skillNames?: string[];
    allowMultiModelDebate?: boolean;
    fallbackPolicy?: FallbackPolicy;
    repoSkillsOptIn?: boolean;
    conversationId?: string;
    idempotencyKey?: string;
    githubRepo?: string;
    githubBranch?: string;
    installationId?: number;
    permissionLevel?: GitHubPermissionLevel;
  },
): Promise<{ task: UserTaskRecord; deduplicated?: boolean }> {
  const res = await fetch('/api/tasks', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify(params),
  });
  const data = (await res.json()) as {
    task?: UserTaskRecord;
    deduplicated?: boolean;
    error?: string;
  };
  if (!res.ok || !data.task) {
    throw new Error(data.error || 'Failed launching agent task.');
  }
  return { task: data.task, deduplicated: data.deduplicated };
}

export async function pauseAgentTask(
  authToken: string,
  taskId: string,
  reason?: string,
): Promise<void> {
  const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/pause`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({ ...(reason ? { reason } : {}) }),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || 'Failed pausing task.');
  }
}

export async function resumeAgentTask(
  authToken: string,
  taskId: string,
): Promise<void> {
  const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/resume`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${authToken}` },
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || 'Failed resuming task.');
  }
}

export async function switchAgentTaskProvider(
  authToken: string,
  taskId: string,
  model: AIModelId,
  provider?: AIProviderId,
): Promise<{
  provider: AIProviderId;
  model: AIModelId;
}> {
  const res = await fetch(
    `/api/tasks/${encodeURIComponent(taskId)}/switch-provider`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({ model, ...(provider ? { provider } : {}) }),
    },
  );
  const data = (await res.json().catch(() => ({}))) as {
    provider?: AIProviderId;
    model?: AIModelId;
    error?: string;
  };
  if (!res.ok || !data.provider || !data.model) {
    throw new Error(data.error || 'Failed switching provider at safe boundary.');
  }
  return { provider: data.provider, model: data.model };
}

export async function decideAgentTaskApproval(
  authToken: string,
  taskId: string,
  decision: 'approved' | 'rejected',
  binding?: { proposalId?: string; proposalHash?: string },
): Promise<void> {
  const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/approve`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({
      decision,
      ...(binding?.proposalId ? { proposalId: binding.proposalId } : {}),
      ...(binding?.proposalHash ? { proposalHash: binding.proposalHash } : {}),
    }),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed sending approval decision.');
  }
}

export async function cancelAgentTask(
  authToken: string,
  taskId: string,
): Promise<void> {
  const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${authToken}` },
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || 'Failed cancelling task.');
  }
}

// ----------------------------------------------------------------------------
// GitHub App Client Helpers
// ----------------------------------------------------------------------------
export interface GitHubTreeItem {
  path: string;
  type: 'blob' | 'tree';
  size?: number;
}

export async function fetchGitHubInstallations(
  authToken: string,
): Promise<GitHubInstallationRecord[]> {
  const res = await fetch('/api/github/app/installations', {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  if (!res.ok) return [];
  const data = (await res.json()) as {
    installations?: GitHubInstallationRecord[];
  };
  return data.installations ?? [];
}

export async function unlinkGitHubInstallation(
  authToken: string,
  installationId: number,
): Promise<void> {
  const res = await fetch(`/api/github/app/installations/${encodeURIComponent(String(installationId))}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${authToken}` },
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || 'Failed disconnecting GitHub account.');
  }
}

export async function fetchGitHubInstallRepos(
  authToken: string,
  installationId?: number,
): Promise<
  Array<{
    fullName: string;
    defaultBranch: string;
    private: boolean;
    description: string;
  }>
> {
  const qs = installationId
    ? `?installationId=${encodeURIComponent(String(installationId))}`
    : '';
  const res = await fetch(`/api/github/repos${qs}`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  const data = (await res.json()) as {
    repositories?: Array<{
      fullName: string;
      defaultBranch: string;
      private: boolean;
      description: string;
    }>;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || 'Failed loading installation repos.');
  }
  return data.repositories ?? [];
}

export async function fetchGitHubBranches(
  repo: string,
  authToken?: string | null,
  installationId?: number,
): Promise<string[]> {
  const qs = new URLSearchParams({
    repo,
    ...(installationId ? { installationId: String(installationId) } : {}),
  });
  const headers: Record<string, string> = {};
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  const res = await fetch(`/api/github/branches?${qs.toString()}`, { headers });
  const data = (await res.json()) as { branches?: string[]; error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed listing branches.');
  }
  return data.branches ?? [];
}

export async function fetchGitHubRepoTree(params: {
  repo: string;
  branch?: string;
  installationId?: number;
  authToken?: string | null;
}): Promise<{
  repo: string;
  branch: string;
  defaultBranch: string;
  files: GitHubTreeItem[];
}> {
  const qs = new URLSearchParams({
    repo: params.repo,
    ...(params.branch ? { branch: params.branch } : {}),
    ...(params.installationId
      ? { installationId: String(params.installationId) }
      : {}),
  });
  const headers: Record<string, string> = {};
  if (params.authToken) {
    headers.Authorization = `Bearer ${params.authToken}`;
  }
  const res = await fetch(`/api/github/tree?${qs.toString()}`, { headers });
  const data = (await res.json()) as {
    repo?: string;
    branch?: string;
    defaultBranch?: string;
    files?: GitHubTreeItem[];
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to read GitHub repository tree.');
  }
  return {
    repo: data.repo || params.repo,
    branch: data.branch || params.branch || 'main',
    defaultBranch: data.defaultBranch || 'main',
    files: data.files || [],
  };
}

export async function fetchGitHubFileContent(params: {
  repo: string;
  path: string;
  branch?: string;
  installationId?: number;
  authToken?: string | null;
}): Promise<{ path: string; content: string; size: number }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (params.authToken) {
    headers.Authorization = `Bearer ${params.authToken}`;
  }
  const res = await fetch('/api/github/file', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      repo: params.repo,
      path: params.path,
      branch: params.branch,
      installationId: params.installationId,
    }),
  });
  const data = (await res.json()) as {
    path?: string;
    content?: string;
    size?: number;
    error?: string;
  };
  if (!res.ok || typeof data.content !== 'string') {
    throw new Error(data.error || 'Failed to load GitHub file.');
  }
  return {
    path: data.path || params.path,
    content: data.content,
    size: data.size ?? data.content.length,
  };
}
