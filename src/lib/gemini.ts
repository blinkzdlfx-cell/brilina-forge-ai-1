import { parseSseChunkBuffer } from './chatUtils';
import type {
  AIModelId,
  AIProviderId,
  AuthUser,
  Conversation,
  GitHubConfig,
  GroundingSource,
  Message,
  ModelOption,
  ThinkingDepth,
  TokenUsage,
  ToolPart,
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
  },
  {
    id: 'gemini-3.1-flash-lite',
    provider: 'gemini',
    providerLabel: 'Google Gemini',
    label: 'gemini-3.1-flash-lite',
    description: 'Lightweight ultra-low-latency edge responses & tool calls',
    supportsThinking: false,
    supportsGrounding: true,
  },
  {
    id: 'llama-3.3-70b-versatile',
    provider: 'groq',
    providerLabel: 'Groq',
    label: 'llama-3.3-70b-versatile',
    description: 'High-speed 70B inference on Groq LPU free tier',
    supportsThinking: false,
    supportsGrounding: false,
  },
  {
    id: 'deepseek-r1-distill-llama-70b',
    provider: 'groq',
    providerLabel: 'Groq',
    label: 'deepseek-r1-distill-llama-70b',
    description: 'Deep step-by-step reasoning distilled onto Groq LPU',
    supportsThinking: true,
    supportsGrounding: false,
  },
  {
    id: 'qwen-qwq-32b',
    provider: 'groq',
    providerLabel: 'Groq',
    label: 'qwen-qwq-32b',
    description: 'Compact QwQ reasoning & coding model on Groq',
    supportsThinking: true,
    supportsGrounding: false,
  },
  {
    id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    provider: 'cloudflare',
    providerLabel: 'Cloudflare Workers AI',
    label: 'llama-3.3-70b-fp8-fast',
    description: 'Edge-native Llama 3.3 (10,000 Neurons/day free)',
    supportsThinking: false,
    supportsGrounding: false,
  },
  {
    id: '@cf/qwen/qwen2.5-coder-32b-instruct',
    provider: 'cloudflare',
    providerLabel: 'Cloudflare Workers AI',
    label: 'qwen2.5-coder-32b',
    description: 'Edge code generation & PR review on Cloudflare Workers AI',
    supportsThinking: false,
    supportsGrounding: false,
  },
  {
    id: 'meta-llama/Llama-3.3-70B-Instruct',
    provider: 'huggingface',
    providerLabel: 'Hugging Face',
    label: 'Llama-3.3-70B-Instruct',
    description: 'Serverless OpenAI-compatible router on Hugging Face',
    supportsThinking: false,
    supportsGrounding: false,
  },
  {
    id: 'Qwen/Qwen2.5-Coder-32B-Instruct',
    provider: 'huggingface',
    providerLabel: 'Hugging Face',
    label: 'Qwen2.5-Coder-32B-Instruct',
    description: 'Open-weights code & TypeScript specialist via Hugging Face',
    supportsThinking: false,
    supportsGrounding: false,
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
  githubOauthConfigured: boolean;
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

export async function indexKnowledgeDocument(params: {
  title: string;
  source: KnowledgeChunk['source'];
  content: string;
  authToken?: string | null;
}): Promise<{ provider: string; docId: string; chunks: KnowledgeChunk[] }> {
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
    }),
  });
  const data = (await res.json()) as {
    provider?: string;
    docId?: string;
    chunks?: KnowledgeChunk[];
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to index document.');
  }
  return {
    provider: data.provider || 'local',
    docId: data.docId || '',
    chunks: data.chunks || [],
  };
}

export async function embedSearchQuery(
  query: string,
  authToken?: string | null,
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
    body: JSON.stringify({ query }),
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
): Promise<{ audioBase64: string; mimeType: string }> {
  const res = await fetch('/api/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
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

export async function registerAccount(params: {
  email: string;
  password: string;
  displayName: string;
}): Promise<{ token: string; user: AuthUser }> {
  const res = await fetch('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = (await res.json()) as {
    token?: string;
    user?: AuthUser;
    error?: string;
  };
  if (!res.ok || !data.token || !data.user) {
    throw new Error(data.error || 'Registration failed.');
  }
  return { token: data.token, user: data.user };
}

export async function loginAccount(params: {
  email: string;
  password: string;
}): Promise<{ token: string; user: AuthUser }> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = (await res.json()) as {
    token?: string;
    user?: AuthUser;
    error?: string;
  };
  if (!res.ok || !data.token || !data.user) {
    throw new Error(data.error || 'Sign in failed.');
  }
  return { token: data.token, user: data.user };
}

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

export interface GitHubTreeItem {
  path: string;
  type: 'blob' | 'tree';
  size?: number;
}

export async function fetchGitHubOAuthUrl(
  authToken?: string | null,
): Promise<{ url: string }> {
  const headers: Record<string, string> = {};
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }
  const res = await fetch('/api/auth/github/url', { headers });
  const data = (await res.json()) as { url?: string; error?: string };
  if (!res.ok || !data.url) {
    throw new Error(data.error || 'GitHub OAuth is not configured.');
  }
  return { url: data.url };
}

export async function fetchGitHubRepoTree(params: {
  repo: string;
  branch?: string;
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
