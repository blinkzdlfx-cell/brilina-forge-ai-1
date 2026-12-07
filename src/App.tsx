import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  Bot,
  Check,
  ChevronDown,
  Copy,
  Download,
  FolderGit2,
  KeyRound,
  Menu,
  PanelLeftOpen,
  Server,
  Settings as SettingsIcon,
  Share,
  ShieldCheck,
  Trash2,
  UserRound,
} from 'lucide-react';
import { AgentTasksPanel } from './components/AgentTasksPanel';
import {
  ArtifactPreviewPane,
  type ActiveArtifact,
} from './components/ArtifactPreviewPane';
import { AuthModal } from './components/AuthModal';
import { Composer, type ComposerToolOptions } from './components/Composer';
import { EmptyState } from './components/EmptyState';
import { GitHubSettingsSection } from './components/GitHubSettingsSection';
import { KnowledgeModal } from './components/KnowledgeModal';
import { MessageList } from './components/MessageList';
import { ModelChartModal } from './components/ModelChartModal';
import { ProviderSettingsSection } from './components/ProviderSettingsSection';
import { Sidebar } from './components/Sidebar';
import { Button } from './components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from './components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './components/ui/dropdown-menu';
import {
  buildToolPartsFromAttachments,
  createConversation,
  DEFAULT_MODEL,
  DEFAULT_SETTINGS,
  DEFAULT_SYSTEM_INSTRUCTION,
  formatConversationAsMarkdown,
  generateTitleFromMessage,
  normalizeModelId,
  sanitizeMessagesForStorage,
  STORAGE_KEYS,
} from './lib/chatUtils';
import {
  embedSearchQuery,
  fetchHealthStatus,
  fetchSyncedConversations,
  fetchSyncedSettings,
  fetchUsageSummary,
  getProviderForModel,
  MODEL_OPTIONS,
  saveSyncedSettings,
  streamChatResponse,
  submitMessageFeedback,
  syncConversationToCloud,
  type HealthStatus,
} from './lib/gemini';
import {
  getSupabaseBrowserClient,
  isSupabaseBrowserConfigured,
  mapSupabaseSessionToUser,
  signOutSupabase,
} from './lib/supabase/client';
import type {
  AIModelId,
  AIProviderId,
  Attachment,
  AuthUser,
  ChatSettings,
  Conversation,
  Message,
  ThinkingDepth,
  ToolPart,
} from './lib/types';
import { cn } from './lib/utils';
import {
  formatRagContextBlock,
  searchKnowledgeChunks,
  type KnowledgeChunk,
} from './lib/vectorUtils';

function loadInitialConversations(): Conversation[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.CONVERSATIONS);
    if (raw) {
      const parsed = JSON.parse(raw) as Conversation[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((conv) => ({
          ...conv,
          model: normalizeModelId(conv.model),
        }));
      }
    }
  } catch {
    // Fallback to fresh conversation
  }
  return [createConversation(DEFAULT_MODEL)];
}

function loadInitialSettings(): ChatSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.SETTINGS);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ChatSettings>;
      return {
        systemInstruction:
          parsed.systemInstruction || DEFAULT_SYSTEM_INSTRUCTION,
        showReasoning:
          typeof parsed.showReasoning === 'boolean'
            ? parsed.showReasoning
            : true,
        thinkingLevel: parsed.thinkingLevel || DEFAULT_SETTINGS.thinkingLevel,
        userName: parsed.userName || DEFAULT_SETTINGS.userName,
        enableRagByDefault:
          typeof parsed.enableRagByDefault === 'boolean'
            ? parsed.enableRagByDefault
            : true,
        github: {
          ...DEFAULT_SETTINGS.github,
          ...(parsed.github ?? {}),
        },
      };
    }
  } catch {
    // Use defaults
  }
  return DEFAULT_SETTINGS;
}

function loadInitialKnowledgeChunks(): KnowledgeChunk[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.KNOWLEDGE_CHUNKS);
    if (raw) {
      const parsed = JSON.parse(raw) as KnowledgeChunk[];
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {
    // ignore
  }
  return [];
}

function makeMessageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

const PROVIDER_GROUPS: Array<{ id: AIProviderId; label: string }> = [
  { id: 'gemini', label: 'Google Gemini' },
  { id: 'groq', label: 'Groq LPU' },
  { id: 'cloudflare', label: 'Cloudflare Workers AI' },
  { id: 'huggingface', label: 'Hugging Face' },
];

export default function App() {
  const [conversations, setConversations] = useState<Conversation[]>(
    loadInitialConversations,
  );
  const [activeId, setActiveId] = useState<string>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.ACTIVE_ID);
      if (saved) return saved;
    } catch {
      // ignore
    }
    return '';
  });
  const [settings, setSettings] = useState<ChatSettings>(loadInitialSettings);
  const [knowledgeChunks, setKnowledgeChunks] = useState<KnowledgeChunk[]>(
    loadInitialKnowledgeChunks,
  );
  const [composerAttachments, setComposerAttachments] = useState<Attachment[]>(
    [],
  );
  const [health, setHealth] = useState<HealthStatus>({
    ok: true,
    app: 'Brilina Forge AI',
    dbProvider: 'local',
    supabaseConfigured: false,
    neonConfigured: false,
    inngestConfigured: false,
    encryptionConfigured: false,
    githubOauthConfigured: false,
    githubApp: {
      configured: false,
      webhookConfigured: false,
    },
    providers: {
      gemini: true,
      groq: false,
      cloudflare: false,
      huggingface: false,
    },
  });

  // Security rule: auth session token stays strictly in React state memory
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [authRecoveryMode, setAuthRecoveryMode] = useState(false);

  const [toolOptions, setToolOptions] = useState<ComposerToolOptions>({
    useGoogleSearch: false,
    useUrlContext: false,
    useTools: false,
    useVectorRag: true,
    jsonMode: false,
  });

  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      return window.innerWidth >= 1024;
    }
    return true;
  });
  const [isStreaming, setIsStreaming] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<
    'general' | 'providers' | 'github' | 'stack' | 'account'
  >('general');
  const [shareOpen, setShareOpen] = useState(false);
  const [knowledgeOpen, setKnowledgeOpen] = useState(false);
  const [modelChartOpen, setModelChartOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [shareCopied, setShareCopied] = useState(false);
  const [activeArtifact, setActiveArtifact] = useState<ActiveArtifact | null>(
    null,
  );
  const [usageSummary, setUsageSummary] = useState<{
    totalRequests: number;
    totalPromptTokens: number;
    totalOutputTokens: number;
    byProvider: Record<string, { requests: number; tokens: number }>;
  } | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const activeConversation = useMemo(() => {
    return (
      conversations.find((c) => c.id === activeId) ??
      conversations[0] ??
      createConversation(DEFAULT_MODEL)
    );
  }, [conversations, activeId]);

  const activeProvider = useMemo(
    () => getProviderForModel(activeConversation.model),
    [activeConversation.model],
  );

  const knowledgeDocCount = useMemo(() => {
    return new Set(knowledgeChunks.map((c) => c.docId)).size;
  }, [knowledgeChunks]);

  useEffect(() => {
    fetchHealthStatus()
      .then((data) => setHealth(data))
      .catch(() => {
        // Keep defaults if offline
      });
  }, []);

  useEffect(() => {
    if (!activeId || !conversations.some((c) => c.id === activeId)) {
      if (conversations[0]) {
        setActiveId(conversations[0].id);
      }
    }
  }, [activeId, conversations]);

  useEffect(() => {
    try {
      const sanitized = sanitizeMessagesForStorage(conversations);
      localStorage.setItem(
        STORAGE_KEYS.CONVERSATIONS,
        JSON.stringify(sanitized),
      );
    } catch {
      // Ignore storage quota errors
    }
  }, [conversations]);

  useEffect(() => {
    if (!activeId) return;
    try {
      localStorage.setItem(STORAGE_KEYS.ACTIVE_ID, activeId);
    } catch {
      // Ignore
    }
  }, [activeId]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(settings));
    } catch {
      // Ignore
    }
  }, [settings]);

  useEffect(() => {
    try {
      localStorage.setItem(
        STORAGE_KEYS.KNOWLEDGE_CHUNKS,
        JSON.stringify(knowledgeChunks),
      );
    } catch {
      // Ignore quota exceeded
    }
  }, [knowledgeChunks]);

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const handleChange = (e: MediaQueryListEvent) => {
      setSidebarOpen(e.matches);
    };
    mq.addEventListener('change', handleChange);
    return () => mq.removeEventListener('change', handleChange);
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [activeConversation.messages.length, isStreaming]);

  const hydrateAuthenticatedUser = async (token: string, user: AuthUser) => {
    setAuthToken(token);
    setAuthUser(user);
    setSettings((prev) => ({
      ...prev,
      userName: user.displayName || prev.userName,
    }));
    try {
      const [remote, remoteSettings] = await Promise.all([
        fetchSyncedConversations(token).catch(() => []),
        fetchSyncedSettings(token).catch(() => null),
      ]);
      if (remote.length > 0) {
        setConversations((prev) => {
          const map = new Map<string, Conversation>();
          for (const c of prev) map.set(c.id, c);
          for (const r of remote) {
            map.set(r.id, { ...r, model: normalizeModelId(r.model) });
          }
          return Array.from(map.values()).sort(
            (a, b) => b.updatedAt - a.updatedAt,
          );
        });
      }
      if (remoteSettings) {
        setSettings((prev) => ({
          ...prev,
          ...remoteSettings,
          github: {
            ...prev.github,
            ...(remoteSettings.github ?? {}),
          },
        }));
      }
    } catch {
      // Non-fatal: continue with local conversations
    }
  };

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const search = new URLSearchParams(window.location.search);
      if (
        search.get('auth_recovery') === '1' ||
        window.location.hash.includes('type=recovery')
      ) {
        setAuthRecoveryMode(true);
        setAuthOpen(true);
      }
    }

    const client = getSupabaseBrowserClient();
    if (!client) return;

    void client.auth.getSession().then(({ data }) => {
      const mapped = mapSupabaseSessionToUser(data.session);
      if (mapped.token && mapped.user) {
        void hydrateAuthenticatedUser(mapped.token, mapped.user);
      }
    });

    const { data: listener } = client.auth.onAuthStateChange((event, session) => {
      if (event === 'PASSWORD_RECOVERY') {
        setAuthRecoveryMode(true);
        setAuthOpen(true);
      }
      const mapped = mapSupabaseSessionToUser(session);
      if (mapped.token && mapped.user) {
        setAuthToken(mapped.token);
        setAuthUser(mapped.user);
      } else if (event === 'SIGNED_OUT') {
        setAuthToken(null);
        setAuthUser(null);
        setUsageSummary(null);
      }
    });

    return () => {
      listener.subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!authToken) return;
    const timer = setTimeout(() => {
      void saveSyncedSettings(authToken, settings).catch(() => {});
    }, 800);
    return () => clearTimeout(timer);
  }, [settings, authToken]);

  useEffect(() => {
    if (!settingsOpen || settingsTab !== 'stack' || !authToken) return;
    void fetchUsageSummary(authToken)
      .then(setUsageSummary)
      .catch(() => {});
  }, [settingsOpen, settingsTab, authToken]);

  const handleOpenSettingsTab = (
    tab: 'general' | 'providers' | 'github' | 'stack' | 'account' = 'general',
  ) => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  };

  const handleAuthenticated = async (token: string, user: AuthUser) => {
    await hydrateAuthenticatedUser(token, user);
  };

  const handleSignOut = () => {
    void signOutSupabase();
    setAuthToken(null);
    setAuthUser(null);
    setUsageSummary(null);
  };

  const handleNewChat = () => {
    if (isStreaming) {
      abortControllerRef.current?.abort();
      setIsStreaming(false);
    }
    const fresh = createConversation(activeConversation.model || DEFAULT_MODEL);
    setConversations((prev) => [fresh, ...prev]);
    setActiveId(fresh.id);
    if (window.innerWidth < 1024) {
      setSidebarOpen(false);
    }
  };

  const handleSelectChat = (id: string) => {
    if (isStreaming && id !== activeConversation.id) {
      abortControllerRef.current?.abort();
      setIsStreaming(false);
    }
    setActiveId(id);
    if (window.innerWidth < 1024) {
      setSidebarOpen(false);
    }
  };

  const handleRenameChat = (id: string, newTitle: string) => {
    setConversations((prev) =>
      prev.map((c) => {
        if (c.id !== id) return c;
        const updated = { ...c, title: newTitle, updatedAt: Date.now() };
        if (authToken) {
          void syncConversationToCloud(authToken, updated).catch(() => {});
        }
        return updated;
      }),
    );
  };

  const handleDeleteChat = (id: string) => {
    if (isStreaming && id === activeConversation.id) {
      abortControllerRef.current?.abort();
      setIsStreaming(false);
    }
    if (authToken) {
      void fetch(`/api/conversations/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${authToken}` },
      }).catch(() => {});
    }
    setConversations((prev) => {
      const remaining = prev.filter((c) => c.id !== id);
      if (remaining.length === 0) {
        const fresh = createConversation(DEFAULT_MODEL);
        setActiveId(fresh.id);
        return [fresh];
      }
      if (id === activeConversation.id) {
        setActiveId(remaining[0].id);
      }
      return remaining;
    });
  };

  const handleChangeModel = (model: AIModelId) => {
    setConversations((prev) =>
      prev.map((c) =>
        c.id === activeConversation.id ? { ...c, model } : c,
      ),
    );
  };

  const handleToggleTool = (key: keyof ComposerToolOptions) => {
    setToolOptions((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      if (key === 'jsonMode' && next.jsonMode) {
        next.useGoogleSearch = false;
        next.useUrlContext = false;
        next.useTools = false;
      } else if (
        (key === 'useGoogleSearch' ||
          key === 'useUrlContext' ||
          key === 'useTools') &&
        next[key]
      ) {
        next.jsonMode = false;
      }
      return next;
    });
  };

  const runAssistantStream = async (
    targetConvId: string,
    historyForRequest: Message[],
    assistantMessageId: string,
    model: AIModelId,
    ragContextBlock?: string,
  ) => {
    const controller = new AbortController();
    abortControllerRef.current = controller;
    setIsStreaming(true);

    const lastUserText =
      historyForRequest.filter((m) => m.role === 'user').pop()?.content ?? '';
    const autoDetectedUrls =
      getProviderForModel(model) === 'gemini' &&
      /https?:\/\/\S+/i.test(lastUserText);

    await streamChatResponse({
      model,
      messages: historyForRequest,
      systemInstruction: settings.systemInstruction,
      showReasoning: settings.showReasoning,
      thinkingLevel: settings.thinkingLevel,
      useGoogleSearch: toolOptions.useGoogleSearch,
      useUrlContext: toolOptions.useUrlContext || autoDetectedUrls,
      useTools: toolOptions.useTools,
      jsonMode: toolOptions.jsonMode,
      ragContextBlock,
      githubConfig: settings.github,
      authToken,
      signal: controller.signal,
      onToken: (token) => {
        setConversations((prev) =>
          prev.map((conv) => {
            if (conv.id !== targetConvId) return conv;
            return {
              ...conv,
              updatedAt: Date.now(),
              messages: conv.messages.map((m) =>
                m.id === assistantMessageId
                  ? { ...m, content: m.content + token }
                  : m,
              ),
            };
          }),
        );
      },
      onThought: (thought) => {
        setConversations((prev) =>
          prev.map((conv) => {
            if (conv.id !== targetConvId) return conv;
            return {
              ...conv,
              messages: conv.messages.map((m) =>
                m.id === assistantMessageId
                  ? { ...m, reasoning: (m.reasoning || '') + thought }
                  : m,
              ),
            };
          }),
        );
      },
      onToolPart: (tool) => {
        setConversations((prev) =>
          prev.map((conv) => {
            if (conv.id !== targetConvId) return conv;
            return {
              ...conv,
              messages: conv.messages.map((m) =>
                m.id === assistantMessageId
                  ? { ...m, toolParts: [...(m.toolParts ?? []), tool] }
                  : m,
              ),
            };
          }),
        );
      },
      onSources: (sources) => {
        setConversations((prev) =>
          prev.map((conv) => {
            if (conv.id !== targetConvId) return conv;
            return {
              ...conv,
              messages: conv.messages.map((m) =>
                m.id === assistantMessageId
                  ? { ...m, groundingSources: sources }
                  : m,
              ),
            };
          }),
        );
      },
      onUsage: (usage) => {
        setConversations((prev) =>
          prev.map((conv) => {
            if (conv.id !== targetConvId) return conv;
            return {
              ...conv,
              messages: conv.messages.map((m) =>
                m.id === assistantMessageId ? { ...m, usage } : m,
              ),
            };
          }),
        );
      },
      onFinish: () => {
        setIsStreaming(false);
        abortControllerRef.current = null;
        if (authToken) {
          setConversations((prev) => {
            const target = prev.find((c) => c.id === targetConvId);
            if (target) {
              void syncConversationToCloud(authToken, target).catch(() => {});
            }
            return prev;
          });
        }
      },
      onError: (errorMsg) => {
        setIsStreaming(false);
        abortControllerRef.current = null;
        setConversations((prev) =>
          prev.map((conv) => {
            if (conv.id !== targetConvId) return conv;
            return {
              ...conv,
              updatedAt: Date.now(),
              messages: conv.messages.map((m) =>
                m.id === assistantMessageId ? { ...m, error: errorMsg } : m,
              ),
            };
          }),
        );
      },
    });
  };

  const handleSend = async (text: string, attachments: Attachment[] = []) => {
    const convId = activeConversation.id;
    const now = Date.now();
    const userMessage: Message = {
      id: makeMessageId(),
      role: 'user',
      content: text,
      attachments: attachments.length > 0 ? attachments : undefined,
      createdAt: now,
    };

    const assistantMessageId = makeMessageId();
    const toolParts: ToolPart[] =
      attachments.length > 0
        ? buildToolPartsFromAttachments(attachments)
        : [];

    const assistantPlaceholder: Message = {
      id: assistantMessageId,
      role: 'assistant',
      content: '',
      toolParts: toolParts.length > 0 ? toolParts : undefined,
      model: activeConversation.model,
      provider: activeProvider,
      createdAt: now + 1,
    };

    const isFirstUserMessage =
      activeConversation.messages.filter((m) => m.role === 'user').length === 0;
    const nextTitle = isFirstUserMessage
      ? generateTitleFromMessage(text || attachments[0]?.name || 'New chat')
      : activeConversation.title;

    const historyForRequest = [...activeConversation.messages, userMessage];

    setConversations((prev) =>
      prev.map((conv) => {
        if (conv.id !== convId) return conv;
        return {
          ...conv,
          title: nextTitle,
          updatedAt: now,
          messages: [...conv.messages, userMessage, assistantPlaceholder],
        };
      }),
    );

    let ragContextBlock: string | undefined;
    if (
      toolOptions.useVectorRag &&
      settings.enableRagByDefault &&
      text.trim() &&
      (knowledgeChunks.length > 0 || health.dbProvider !== 'local')
    ) {
      try {
        const { queryEmbedding, remoteMatches } = await embedSearchQuery(
          text,
          authToken,
        );
        const hits =
          remoteMatches.length > 0
            ? remoteMatches.map((m) => ({
                score: m.similarity,
                chunk: {
                  id: m.id,
                  docId: m.docId,
                  title: m.title,
                  source: m.source,
                  chunkIndex: m.chunkIndex,
                  content: m.content,
                  embedding: [],
                  createdAt: Date.now(),
                },
              }))
            : searchKnowledgeChunks(queryEmbedding, knowledgeChunks, 4, 0.25);

        if (hits.length > 0) {
          ragContextBlock = formatRagContextBlock(hits);
          const ragToolPart: ToolPart = {
            id: `rag-${assistantMessageId}`,
            title: `Vector Search (${hits.length} ${hits.length === 1 ? 'source' : 'sources'})`,
            kind: 'vector-rag',
            summary: hits
              .map(
                (h) => `${h.chunk.title} (${(h.score * 100).toFixed(0)}%)`,
              )
              .join(' · '),
            metadata: {
              Model: 'gemini-embedding-2',
              Adapter: health.dbProvider,
            },
          };

          setConversations((prev) =>
            prev.map((conv) => {
              if (conv.id !== convId) return conv;
              return {
                ...conv,
                messages: conv.messages.map((m) =>
                  m.id === assistantMessageId
                    ? {
                        ...m,
                        toolParts: [...(m.toolParts ?? []), ragToolPart],
                      }
                    : m,
                ),
              };
            }),
          );
        }
      } catch {
        // Non-fatal: continue chat without RAG if embedding check fails
      }
    }

    await runAssistantStream(
      convId,
      historyForRequest,
      assistantMessageId,
      activeConversation.model,
      ragContextBlock,
    );
  };

  const handleStopStreaming = () => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setIsStreaming(false);
  };

  const handleFeedback = (
    messageId: string,
    feedback: 'like' | 'dislike',
  ) => {
    const current = activeConversation.messages.find((m) => m.id === messageId);
    const nextRating = current?.feedback === feedback ? null : feedback;
    if (authToken && nextRating) {
      void submitMessageFeedback(authToken, {
        conversationId: activeConversation.id,
        messageId,
        rating: nextRating,
      }).catch(() => {});
    }
    setConversations((prev) =>
      prev.map((conv) => {
        if (conv.id !== activeConversation.id) return conv;
        return {
          ...conv,
          messages: conv.messages.map((m) =>
            m.id === messageId
              ? { ...m, feedback: nextRating }
              : m,
          ),
        };
      }),
    );
  };

  const handleRegenerate = (assistantMessageId: string) => {
    if (isStreaming) return;
    const conv = activeConversation;
    const idx = conv.messages.findIndex((m) => m.id === assistantMessageId);
    if (idx === -1) return;

    const historyUpToUser = conv.messages.slice(0, idx);
    const hasUser = historyUpToUser.some((m) => m.role === 'user');
    if (!hasUser) return;

    const newAssistantId = makeMessageId();
    const existingToolParts = conv.messages[idx]?.toolParts;
    const replacement: Message = {
      id: newAssistantId,
      role: 'assistant',
      content: '',
      toolParts: existingToolParts,
      model: conv.model,
      provider: getProviderForModel(conv.model),
      createdAt: Date.now(),
    };

    setConversations((prev) =>
      prev.map((c) => {
        if (c.id !== conv.id) return c;
        return {
          ...c,
          updatedAt: Date.now(),
          messages: [...historyUpToUser, replacement],
        };
      }),
    );

    void runAssistantStream(
      conv.id,
      historyUpToUser,
      newAssistantId,
      conv.model,
    );
  };

  const handleClearAllChats = () => {
    if (isStreaming) {
      abortControllerRef.current?.abort();
      setIsStreaming(false);
    }
    const fresh = createConversation(DEFAULT_MODEL);
    setConversations([fresh]);
    setActiveId(fresh.id);
    setSettingsOpen(false);
  };

  const shareMarkdown = useMemo(
    () => formatConversationAsMarkdown(activeConversation),
    [activeConversation],
  );

  const handleCopyShare = async () => {
    try {
      await navigator.clipboard.writeText(shareMarkdown);
      setShareCopied(true);
      setTimeout(() => setShareCopied(false), 1800);
    } catch {
      // Ignore
    }
  };

  const handleDownloadShare = () => {
    const blob = new Blob([shareMarkdown], {
      type: 'text/markdown;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeConversation.title.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'chat'}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const currentModelOption =
    MODEL_OPTIONS.find((m) => m.id === activeConversation.model) ??
    MODEL_OPTIONS[0];

  return (
    <div className="flex h-screen w-full overflow-hidden bg-black text-white">
      <Sidebar
        conversations={conversations}
        activeId={activeConversation.id}
        isOpen={sidebarOpen}
        userName={settings.userName}
        authUser={authUser}
        connectedRepo={settings.github.repo}
        knowledgeDocCount={knowledgeDocCount}
        onCloseMobile={() => setSidebarOpen(false)}
        onToggleCollapse={() => setSidebarOpen((prev) => !prev)}
        onNewChat={handleNewChat}
        onSelectChat={handleSelectChat}
        onRenameChat={handleRenameChat}
        onDeleteChat={handleDeleteChat}
        onOpenTasks={() => setTasksOpen(true)}
        onOpenKnowledge={() => setKnowledgeOpen(true)}
        onOpenModelChart={() => setModelChartOpen(true)}
        onOpenSettings={(tab) => handleOpenSettingsTab(tab)}
        onOpenAuth={() => setAuthOpen(true)}
      />

      <main className="flex min-w-0 flex-1 flex-col bg-black">
        {/* Header */}
        <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-zinc-900/90 px-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => setSidebarOpen((prev) => !prev)}
              aria-label="Toggle sidebar"
              className={
                sidebarOpen
                  ? 'h-9 w-9 text-zinc-400 hover:bg-zinc-900 hover:text-white lg:hidden'
                  : 'h-9 w-9 text-zinc-400 hover:bg-zinc-900 hover:text-white'
              }
            >
              <Menu className="h-4 w-4 lg:hidden" />
              <PanelLeftOpen className="hidden h-4 w-4 lg:block" />
            </Button>

            <span className="truncate max-w-[100px] sm:max-w-xs text-sm font-medium text-zinc-200 whitespace-nowrap">
              {activeConversation.title}
            </span>

            {/* Multi-provider Model selector dropdown */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="Select AI model"
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#0d0d0d] px-2.5 text-xs font-medium text-zinc-200 transition-colors hover:border-zinc-700 hover:bg-zinc-900 cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
                >
                  <span className="max-w-[125px] truncate sm:max-w-none">
                    {currentModelOption.label}
                  </span>
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="w-80 max-h-[75vh] overflow-y-auto"
              >
                {PROVIDER_GROUPS.map((group, gIdx) => {
                  const items = MODEL_OPTIONS.filter(
                    (m) => m.provider === group.id,
                  );
                  const ready = health.providers[group.id];
                  return (
                    <React.Fragment key={group.id}>
                      {gIdx > 0 && <DropdownMenuSeparator />}
                      <DropdownMenuLabel className="flex items-center justify-between text-[11px] font-medium text-zinc-400">
                        <span>{group.label}</span>
                        <span
                          className={cn(
                            'text-[10px]',
                            ready ? 'text-emerald-400' : 'text-zinc-500',
                          )}
                        >
                          {ready ? 'Ready' : 'Needs Secret'}
                        </span>
                      </DropdownMenuLabel>
                      {items.map((option) => (
                        <DropdownMenuItem
                          key={option.id}
                          onSelect={() => handleChangeModel(option.id)}
                          className="flex items-start justify-between gap-2 py-1.5"
                        >
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-white truncate">
                              {option.label}
                            </p>
                            <p className="text-xs text-zinc-400">
                              {option.description}
                            </p>
                          </div>
                          {option.id === activeConversation.model && (
                            <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#2f7bff]" />
                          )}
                        </DropdownMenuItem>
                      ))}
                    </React.Fragment>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setTasksOpen(true)}
              aria-label="Open Durable Agent Tasks"
              className="hidden sm:inline-flex h-8 gap-1.5 rounded-lg px-2.5 text-xs text-zinc-300 hover:bg-zinc-900 hover:text-white whitespace-nowrap shrink-0"
            >
              <Bot className="h-3.5 w-3.5 text-[#2f7bff]" />
              <span>Tasks</span>
            </Button>

            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setModelChartOpen(true)}
              aria-label="Open 2026-2028 AI Model Chart"
              className="hidden md:inline-flex h-8 gap-1.5 rounded-lg px-2.5 text-xs text-zinc-300 hover:bg-zinc-900 hover:text-white whitespace-nowrap shrink-0"
            >
              <BarChart3 className="h-3.5 w-3.5" />
              <span>Model Chart</span>
            </Button>

            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setAuthOpen(true)}
              aria-label="Account sign in"
              className="h-8 gap-1.5 rounded-lg px-2 sm:px-2.5 text-xs text-zinc-300 hover:bg-zinc-900 hover:text-white whitespace-nowrap shrink-0"
            >
              <UserRound className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">
                {authUser ? authUser.displayName : 'Sign In'}
              </span>
            </Button>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setShareOpen(true)}
              aria-label="Share conversation"
              className="h-8 gap-1.5 rounded-lg border-zinc-800 bg-transparent px-2.5 sm:px-3 text-xs text-zinc-200 hover:bg-zinc-900 whitespace-nowrap shrink-0"
            >
              <Share className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Share</span>
            </Button>
          </div>
        </header>

        {/* Split-screen Chat + Live Artifact Preview */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="flex min-w-0 flex-1 flex-col">
            {activeConversation.messages.length === 0 ? (
              <EmptyState
                userName={authUser?.displayName || settings.userName}
                onSelectPrompt={(prompt) => void handleSend(prompt)}
              />
            ) : (
              <MessageList
                messages={activeConversation.messages}
                isStreaming={isStreaming}
                onFeedback={handleFeedback}
                onRegenerate={handleRegenerate}
                onPreviewArtifact={setActiveArtifact}
                bottomRef={bottomRef}
              />
            )}

            <Composer
              isStreaming={isStreaming}
              activeProvider={activeProvider}
              githubRepo={settings.github.repo}
              authToken={authToken}
              conversationId={activeConversation.id}
              attachments={composerAttachments}
              onAttachmentsChange={setComposerAttachments}
              toolOptions={toolOptions}
              knowledgeCount={knowledgeDocCount}
              onToggleTool={handleToggleTool}
              onOpenKnowledge={() => setKnowledgeOpen(true)}
              onOpenGitHubSettings={() => handleOpenSettingsTab('github')}
              onSend={(text, attachments) => void handleSend(text, attachments)}
              onStop={handleStopStreaming}
            />
          </div>

          <ArtifactPreviewPane
            artifact={activeArtifact}
            onClose={() => setActiveArtifact(null)}
          />
        </div>
      </main>

      {/* Durable Background Agent Workflows Panel */}
      <AgentTasksPanel
        open={tasksOpen}
        onOpenChange={setTasksOpen}
        authUser={authUser}
        authToken={authToken}
        activeModel={activeConversation.model}
        conversationId={activeConversation.id}
        githubConfig={settings.github}
        inngestConfigured={health.inngestConfigured}
        onOpenAuth={() => setAuthOpen(true)}
      />

      {/* Supabase Account Sign In / Registration / Recovery Modal */}
      <AuthModal
        open={authOpen}
        onOpenChange={setAuthOpen}
        user={authUser}
        dbProvider={health.dbProvider}
        recoveryMode={authRecoveryMode}
        onRecoveryComplete={() => setAuthRecoveryMode(false)}
        onAuthenticated={handleAuthenticated}
        onSignOut={handleSignOut}
      />

      {/* Knowledge Base & Vector Search Modal */}
      <KnowledgeModal
        open={knowledgeOpen}
        onOpenChange={setKnowledgeOpen}
        chunks={knowledgeChunks}
        dbProvider={health.dbProvider}
        authToken={authToken}
        onAddChunks={(newChunks) =>
          setKnowledgeChunks((prev) => [...prev, ...newChunks])
        }
        onDeleteDoc={(docId) =>
          setKnowledgeChunks((prev) => prev.filter((c) => c.docId !== docId))
        }
        onClearAll={() => setKnowledgeChunks([])}
      />

      {/* 2026-2028 AI Model Matrix & Edge Free-Tier Guide */}
      <ModelChartModal
        open={modelChartOpen}
        onOpenChange={setModelChartOpen}
        activeModel={activeConversation.model}
        dbProvider={health.dbProvider}
      />

      {/* Tabbed Settings Modal: General | AI Providers | GitHub App | Usage & Stack | Account */}
      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent className="max-w-2xl max-h-[88vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Brilina Forge AI Settings</DialogTitle>
            <DialogDescription>
              Manage workspace defaults, encrypted BYOK AI provider keys, GitHub
              App installations, and Neon / Supabase / Inngest readiness.
            </DialogDescription>
          </DialogHeader>

          {/* Settings Tabs */}
          <div className="mt-4 flex flex-wrap items-center gap-1 rounded-xl border border-zinc-800 bg-[#0b0b0b] p-1">
            {[
              { id: 'general' as const, label: 'General', icon: SettingsIcon },
              { id: 'providers' as const, label: 'AI Providers', icon: KeyRound },
              { id: 'github' as const, label: 'GitHub App', icon: FolderGit2 },
              { id: 'stack' as const, label: 'Usage & Stack', icon: Server },
              { id: 'account' as const, label: 'Account', icon: UserRound },
            ].map((tab) => {
              const Icon = tab.icon;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setSettingsTab(tab.id)}
                  className={cn(
                    'flex flex-1 min-w-[100px] items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap',
                    settingsTab === tab.id
                      ? 'bg-zinc-800 text-white'
                      : 'text-zinc-400 hover:text-zinc-200',
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>

          <div className="mt-4">
            {settingsTab === 'general' && (
              <div className="space-y-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="settings-username"
                      className="block text-xs font-medium text-zinc-300"
                    >
                      Display Name
                    </label>
                    <input
                      id="settings-username"
                      type="text"
                      value={settings.userName}
                      onChange={(e) =>
                        setSettings((prev) => ({
                          ...prev,
                          userName: e.target.value,
                        }))
                      }
                      placeholder="Brilina Forge"
                      className="h-9 w-full rounded-xl border border-zinc-800 bg-[#0a0a0a] px-3 text-sm text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="settings-thinking-level"
                      className="block text-xs font-medium text-zinc-300"
                    >
                      Thinking Depth (Gemini 4)
                    </label>
                    <select
                      id="settings-thinking-level"
                      value={settings.thinkingLevel}
                      onChange={(e) =>
                        setSettings((prev) => ({
                          ...prev,
                          thinkingLevel: e.target.value as ThinkingDepth,
                        }))
                      }
                      className="h-9 w-full rounded-xl border border-zinc-800 bg-[#0a0a0a] px-3 text-sm text-white focus:border-zinc-700 focus:outline-none"
                    >
                      <option value="LOW">LOW (Fastest)</option>
                      <option value="MEDIUM">MEDIUM (Balanced)</option>
                      <option value="HIGH">HIGH (Default)</option>
                      <option value="XHIGH">XHIGH (Maximum depth)</option>
                    </select>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="settings-system-instruction"
                      className="block text-xs font-medium text-zinc-300"
                    >
                      System Instruction
                    </label>
                    <button
                      type="button"
                      onClick={() =>
                        setSettings((prev) => ({
                          ...prev,
                          systemInstruction: DEFAULT_SYSTEM_INSTRUCTION,
                        }))
                      }
                      className="text-xs text-[#5b9bff] hover:underline cursor-pointer"
                    >
                      Reset default
                    </button>
                  </div>
                  <textarea
                    id="settings-system-instruction"
                    rows={3}
                    value={settings.systemInstruction}
                    onChange={(e) =>
                      setSettings((prev) => ({
                        ...prev,
                        systemInstruction: e.target.value,
                      }))
                    }
                    className="w-full rounded-xl border border-zinc-800 bg-[#0a0a0a] p-3 text-sm text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
                  />
                </div>

                <div className="flex items-center justify-between rounded-xl border border-zinc-800 bg-[#0d0d0d] px-3.5 py-2.5">
                  <div>
                    <p className="text-sm font-medium text-zinc-100">
                      Show collapsible reasoning
                    </p>
                    <p className="text-xs text-zinc-400">
                      Display model thought process when available
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    aria-label="Show collapsible reasoning"
                    checked={settings.showReasoning}
                    onChange={(e) =>
                      setSettings((prev) => ({
                        ...prev,
                        showReasoning: e.target.checked,
                      }))
                    }
                    className="h-4 w-4 accent-[#2f7bff] cursor-pointer"
                  />
                </div>

                <div className="flex items-center justify-between border-t border-zinc-800 pt-4">
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    onClick={handleClearAllChats}
                    className="gap-1.5"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Clear all chats</span>
                  </Button>

                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setSettingsOpen(false)}
                  >
                    Done
                  </Button>
                </div>
              </div>
            )}

            {settingsTab === 'providers' && (
              <ProviderSettingsSection
                authToken={authToken}
                encryptionConfigured={health.encryptionConfigured}
                onProvidersChanged={() =>
                  void fetchHealthStatus().then(setHealth).catch(() => {})
                }
              />
            )}

            {settingsTab === 'github' && (
              <GitHubSettingsSection
                config={settings.github}
                githubAppStatus={health.githubApp}
                authToken={authToken}
                onUpdateConfig={(next) =>
                  setSettings((prev) => ({ ...prev, github: next }))
                }
                onAttachFile={(att) =>
                  setComposerAttachments((prev) => [...prev, att])
                }
                onIndexChunks={(newChunks) =>
                  setKnowledgeChunks((prev) => [...prev, ...newChunks])
                }
              />
            )}

            {settingsTab === 'stack' && (
              <div className="space-y-3">
                <div className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-4 space-y-2.5">
                  <p className="text-sm font-medium text-white">
                    System Infrastructure &amp; Orchestration Readiness
                  </p>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 text-xs">
                    {[
                      {
                        label: 'Supabase Auth, DB & Realtime',
                        env: 'SUPABASE_URL + SERVICE_ROLE_KEY',
                        ready: Boolean(health.supabaseConfigured),
                      },
                      {
                        label: 'Neon Execution & Checkpointer',
                        env: 'DATABASE_URL / NEON_DATABASE_URL',
                        ready: Boolean(health.neonConfigured),
                      },
                      {
                        label: 'Inngest Durable Orchestrator',
                        env: 'INNGEST_EVENT_KEY + SIGNING_KEY',
                        ready: Boolean(health.inngestConfigured),
                      },
                      {
                        label: 'BYOK AES-256-GCM Vault',
                        env: 'ENCRYPTION_KEY',
                        ready: Boolean(health.encryptionConfigured),
                      },
                      {
                        label: 'GitHub App Installation Flow',
                        env: 'GITHUB_APP_ID + PRIVATE_KEY',
                        ready: Boolean(health.githubApp?.configured),
                      },
                      {
                        label: 'GitHub Webhook HMAC',
                        env: 'GITHUB_WEBHOOK_SECRET',
                        ready: Boolean(health.githubApp?.webhookConfigured),
                      },
                    ].map((item) => (
                      <div
                        key={item.label}
                        className="flex items-center justify-between rounded-lg border border-zinc-800 bg-black px-3 py-2"
                      >
                        <div className="min-w-0 pr-2">
                          <p className="font-medium text-zinc-200 truncate">
                            {item.label}
                          </p>
                          <p className="font-mono text-[11px] text-zinc-500 truncate">
                            {item.env}
                          </p>
                        </div>
                        <span
                          className={cn(
                            'text-[11px] font-medium shrink-0',
                            item.ready ? 'text-emerald-400' : 'text-zinc-500',
                          )}
                        >
                          {item.ready ? 'Ready' : 'Not set'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-4 space-y-2.5">
                  <p className="text-sm font-medium text-white">
                    Server AI Provider Fallback Secrets
                  </p>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 text-xs">
                    {[
                      {
                        label: 'Google Gemini',
                        env: 'GEMINI_API_KEY',
                        ready: health.providers.gemini,
                      },
                      {
                        label: 'Groq LPU',
                        env: 'GROQ_API_KEY',
                        ready: health.providers.groq,
                      },
                      {
                        label: 'Cloudflare Workers AI',
                        env: 'CLOUDFLARE_ACCOUNT_ID / API_TOKEN',
                        ready: health.providers.cloudflare,
                      },
                      {
                        label: 'Hugging Face Router',
                        env: 'HF_TOKEN',
                        ready: health.providers.huggingface,
                      },
                    ].map((item) => (
                      <div
                        key={item.label}
                        className="flex items-center justify-between rounded-lg border border-zinc-800 bg-black px-3 py-2"
                      >
                        <div className="min-w-0 pr-2">
                          <p className="font-medium text-zinc-200 truncate">
                            {item.label}
                          </p>
                          <p className="font-mono text-[11px] text-zinc-500 truncate">
                            {item.env}
                          </p>
                        </div>
                        <span
                          className={cn(
                            'text-[11px] font-medium shrink-0',
                            item.ready ? 'text-emerald-400' : 'text-zinc-500',
                          )}
                        >
                          {item.ready ? 'Ready' : 'Not set'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-4 text-xs space-y-2">
                  <p className="font-medium text-white">Account Token Usage</p>
                  {!authToken ? (
                    <p className="text-zinc-400">
                      Sign in with Supabase Auth to view persisted token and
                      provider usage metrics.
                    </p>
                  ) : usageSummary ? (
                    <div className="space-y-1.5 text-zinc-300 tabular-nums">
                      <p>
                        Total Requests:{' '}
                        <strong className="text-white">
                          {usageSummary.totalRequests}
                        </strong>{' '}
                        · Prompt Tokens:{' '}
                        <strong className="text-white">
                          {usageSummary.totalPromptTokens}
                        </strong>{' '}
                        · Output Tokens:{' '}
                        <strong className="text-white">
                          {usageSummary.totalOutputTokens}
                        </strong>
                      </p>
                      {Object.keys(usageSummary.byProvider).length > 0 && (
                        <div className="flex flex-wrap gap-2 pt-1">
                          {Object.entries(usageSummary.byProvider).map(
                            ([prov, stats]) => (
                              <span
                                key={prov}
                                className="rounded-md border border-zinc-800 bg-black px-2 py-1 font-mono text-[11px]"
                              >
                                {prov}: {stats.requests} req · {stats.tokens} tok
                              </span>
                            ),
                          )}
                        </div>
                      )}
                    </div>
                  ) : (
                    <p className="text-zinc-400">
                      No usage records logged yet for this account.
                    </p>
                  )}
                </div>
              </div>
            )}

            {settingsTab === 'account' && (
              <div className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-4 space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-sm font-medium text-white flex items-center gap-1.5">
                      <ShieldCheck className="h-4 w-4 text-emerald-400" />
                      <span>Supabase Cloud Account</span>
                    </p>
                    <p className="mt-1 text-xs text-zinc-400">
                      {authUser
                        ? `Signed in as ${authUser.displayName} (${authUser.email}).`
                        : 'Sign in with Supabase Auth to unlock encrypted BYOK keys, synced conversations, private storage uploads, GitHub App installations, and durable background agent tasks.'}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800 pt-3 text-xs text-zinc-500">
                  <span>
                    Supabase client configured:{' '}
                    <code className="font-mono text-zinc-300">
                      {isSupabaseBrowserConfigured() ? 'Yes' : 'No'}
                    </code>
                  </span>
                  <div className="flex gap-2">
                    {authUser && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={handleSignOut}
                      >
                        Sign Out
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => {
                        setSettingsOpen(false);
                        setAuthOpen(true);
                      }}
                    >
                      {authUser ? 'Manage Account' : 'Sign In / Create Account'}
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Share Modal */}
      <Dialog open={shareOpen} onOpenChange={setShareOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Share Conversation</DialogTitle>
            <DialogDescription>
              Copy or download this conversation as clean Markdown.
            </DialogDescription>
          </DialogHeader>

          <div className="mt-4 space-y-3">
            <pre className="max-h-64 overflow-auto rounded-xl border border-zinc-800 bg-[#0a0a0a] p-3.5 font-mono text-xs leading-relaxed text-zinc-300 whitespace-pre-wrap">
              {shareMarkdown}
            </pre>

            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleDownloadShare}
                className="gap-1.5"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Download .md</span>
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={handleCopyShare}
                className="gap-1.5"
              >
                {shareCopied ? (
                  <>
                    <Check className="h-3.5 w-3.5" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    <span>Copy Markdown</span>
                  </>
                )}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
