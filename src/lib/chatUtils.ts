import type {
  AIModelId,
  Attachment,
  ChatSettings,
  Conversation,
  GroupedConversations,
  HistoryGroupLabel,
  Message,
  TokenUsage,
  ToolPart,
} from './types';

export const DEFAULT_MODEL: AIModelId = 'gemini-4-hydrogen';

export const SUPPORTED_MODEL_IDS: ReadonlySet<AIModelId> = new Set<AIModelId>([
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
  'llama-3.3-70b-versatile',
  'deepseek-r1-distill-llama-70b',
  'qwen-qwq-32b',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/qwen/qwen2.5-coder-32b-instruct',
  'meta-llama/Llama-3.3-70B-Instruct',
  'Qwen/Qwen2.5-Coder-32B-Instruct',
]);

export function normalizeModelId(model?: string): AIModelId {
  if (model && SUPPORTED_MODEL_IDS.has(model as AIModelId)) {
    return model as AIModelId;
  }
  return DEFAULT_MODEL;
}

export const DEFAULT_SYSTEM_INSTRUCTION =
  'You are Brilina Forge AI, a helpful AI assistant. Always format tables using Markdown tables. Always format JSON using code blocks.';

export const DEFAULT_SETTINGS: ChatSettings = {
  systemInstruction: DEFAULT_SYSTEM_INSTRUCTION,
  showReasoning: true,
  thinkingLevel: 'HIGH',
  userName: 'Brilina Forge',
  enableRagByDefault: true,
  github: {
    repo: '',
    branch: 'main',
    accessMode: 'read-only',
    selectedPaths: [],
    oauthConnected: false,
  },
};

export const STORAGE_KEYS = {
  CONVERSATIONS: 'brilina_forge_conversations_v1',
  ACTIVE_ID: 'brilina_forge_active_id_v1',
  SETTINGS: 'brilina_forge_settings_v1',
  KNOWLEDGE_CHUNKS: 'brilina_forge_knowledge_chunks_v1',
} as const;

export function generateTitleFromMessage(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'New chat';
  if (cleaned.length <= 40) return cleaned;
  return `${cleaned.slice(0, 40).trimEnd()}...`;
}

export function createConversation(
  model: AIModelId = DEFAULT_MODEL,
  id?: string,
  now: number = Date.now(),
): Conversation {
  const generatedId =
    id ??
    (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `conv-${now}-${Math.random().toString(36).slice(2, 9)}`);

  return {
    id: generatedId,
    title: 'New chat',
    messages: [],
    model,
    createdAt: now,
    updatedAt: now,
  };
}

export function getHistoryGroup(
  timestamp: number,
  now: number = Date.now(),
): HistoryGroupLabel {
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const todayMs = startOfToday.getTime();
  const dayMs = 24 * 60 * 60 * 1000;

  if (timestamp >= todayMs) return 'Today';
  if (timestamp >= todayMs - 7 * dayMs) return 'Previous 7 days';
  if (timestamp >= todayMs - 30 * dayMs) return 'Previous 30 days';
  return 'Older';
}

export function groupConversations(
  conversations: Conversation[],
  searchQuery: string = '',
  now: number = Date.now(),
): GroupedConversations[] {
  const query = searchQuery.trim().toLowerCase();

  const filtered = conversations
    .filter((conv) => {
      if (!query) return true;
      if (conv.title.toLowerCase().includes(query)) return true;
      return conv.messages.some((m) =>
        m.content.toLowerCase().includes(query),
      );
    })
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt);

  const buckets: Record<HistoryGroupLabel, Conversation[]> = {
    Today: [],
    'Previous 7 days': [],
    'Previous 30 days': [],
    Older: [],
  };

  for (const conv of filtered) {
    const group = getHistoryGroup(conv.updatedAt, now);
    buckets[group].push(conv);
  }

  const order: HistoryGroupLabel[] = [
    'Today',
    'Previous 7 days',
    'Previous 30 days',
    'Older',
  ];

  return order
    .filter((label) => buckets[label].length > 0)
    .map((label) => ({
      label,
      items: buckets[label],
    }));
}

export function buildToolPartsFromAttachments(
  attachments: Attachment[],
): ToolPart[] {
  return attachments.map((att) => ({
    id: `tool-${att.id}`,
    title: att.name,
    kind:
      att.kind === 'drive'
        ? 'drive-doc'
        : att.kind === 'github'
          ? 'github-repo'
          : 'file-context',
    summary:
      att.kind === 'image'
        ? `Image attached (${att.mimeType}, ${formatFileSize(att.size)})`
        : att.kind === 'drive'
          ? `Drive document loaded (${formatFileSize(att.size)})`
          : att.kind === 'github'
            ? `GitHub repository file loaded (${formatFileSize(att.size)})`
            : `File context attached (${att.mimeType || 'text/plain'}, ${formatFileSize(att.size)})`,
    metadata: {
      Source:
        att.kind === 'drive'
          ? 'Google Drive'
          : att.kind === 'github'
            ? 'GitHub Repository'
            : att.kind === 'image'
              ? 'Image Upload'
              : 'Local File',
      Size: formatFileSize(att.size),
    },
  }));
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function tryParsePrettyJson(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    !(
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    )
  ) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return null;
  }
}

export function stripMarkdownForSpeech(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' Code snippet omitted. ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[.*?\]\(.*?\)/g, '')
    .replace(/\[([^\]]+)\]\(.*?\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ParsedSseEvent {
  type: 'token' | 'thought' | 'sources' | 'tool' | 'usage' | 'done' | 'error';
  text?: string;
  sources?: Array<{ uri: string; title?: string }>;
  tool?: ToolPart;
  usage?: TokenUsage;
  error?: string;
}

export function parseSseChunkBuffer(
  buffer: string,
): { events: ParsedSseEvent[]; remainder: string } {
  const events: ParsedSseEvent[] = [];
  const normalized = buffer.replace(/\r\n/g, '\n');
  const parts = normalized.split('\n\n');
  const remainder = parts.pop() ?? '';

  for (const frame of parts) {
    const lines = frame.split('\n');
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      try {
        const parsed = JSON.parse(payload) as ParsedSseEvent;
        if (parsed && typeof parsed.type === 'string') {
          events.push(parsed);
        }
      } catch {
        // Ignore malformed partial JSON frame
      }
    }
  }

  return { events, remainder };
}

export function formatConversationAsMarkdown(conv: Conversation): string {
  const lines: string[] = [`# ${conv.title}`, `Model: ${conv.model}`, ''];
  for (const msg of conv.messages) {
    const speaker = msg.role === 'user' ? 'User' : 'Assistant';
    lines.push(`## ${speaker}`);
    lines.push(msg.content || '(empty)');
    lines.push('');
  }
  return lines.join('\n');
}

export function sanitizeMessagesForStorage(
  conversations: Conversation[],
): Conversation[] {
  return conversations.map((conv) => ({
    ...conv,
    messages: conv.messages.map((msg: Message) => ({
      ...msg,
      attachments: msg.attachments?.map((att) => ({
        ...att,
        // Avoid blowing localStorage quota with huge base64 images
        dataUrl:
          att.dataUrl && att.dataUrl.length > 250_000
            ? undefined
            : att.dataUrl,
      })),
    })),
  }));
}
