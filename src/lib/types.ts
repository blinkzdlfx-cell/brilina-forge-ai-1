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

export interface ModelOption {
  id: AIModelId;
  provider: AIProviderId;
  providerLabel: string;
  label: string;
  description: string;
  supportsThinking: boolean;
  supportsGrounding: boolean;
}

export interface Attachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: 'file' | 'image' | 'drive' | 'github';
  dataUrl?: string;
  textContent?: string;
}

export interface GroundingSource {
  uri: string;
  title?: string;
}

export interface TokenUsage {
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
  cached?: boolean;
}

export interface ToolPart {
  id: string;
  title: string;
  kind: 'file-context' | 'drive-doc' | 'json-output' | 'vector-rag' | 'github-repo' | 'agent-tool';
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
  accessMode: 'read-only' | 'patch-pr';
  selectedPaths: string[];
  oauthConnected: boolean;
  username?: string;
}

export interface AuthUser {
  userId: string;
  email: string;
  displayName: string;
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
