/**
 * ============================================================================
 * Brilina Forge AI — Unified Web-Fetch API Router (Node 24 / Neon Functions)
 * ============================================================================
 * Standard Request -> Response router shared by:
 *   1. `server.ts` (local dev/prod Node `http` server + Vite middleware, zero Express)
 *   2. `neon/functions/api.ts` (Neon Functions Node 24 Web Fetch runtime)
 *
 * Security invariants:
 *   - Identity & user data strictly verified via Supabase JWT (`verifySupabaseRequestUser`)
 *   - BYOK keys encrypted AES-256-GCM at rest in Supabase; raw keys never returned
 *   - No silent fallback across paid/external AI providers
 *   - GitHub App short-lived installation tokens minted & cached server-side only
 *   - Webhook HMAC verified over raw request body bytes before JSON parsing
 */
import crypto from 'crypto';
import {
  Type,
  type FunctionDeclaration,
  type GoogleGenAI,
} from '@google/genai';
import { serve as serveInngest } from 'inngest/edge';
import { inngest } from '../inngest/client';
import { runAgentTaskWorkflow } from '../inngest/functions/agentTask';
import { AGENT_PATTERNS, getPatternDefinition } from '../agent/patterns';
import { sha256Canonical, type TaskDossier } from '../agent/dossier';
import {
  ProviderSwitchError,
  validateAndApplyManualProviderSwitch,
} from '../agent/switching';
import {
  DEFAULT_EMBEDDING_SPACE,
  EmbeddingDimensionMismatchError,
  EmbeddingSpaceMismatchError,
  generateProviderEmbeddings,
  resolveEmbeddingSpace,
  SUPPORTED_EMBEDDING_SPACES,
} from '../lib/ai/embeddings';
import { createServerGeminiClient, buildGeminiContents, buildOpenAICompatibleUpstreamRequest, formatGeminiError, mapThinkingLevel, verifyProviderApiKey, type UnifiedChatMessage } from '../lib/ai/providers';
import {
  getSystemProviderReadiness,
  ProviderConfigurationError,
  resolveModelAndProvider,
  resolveProviderCredentials,
} from '../lib/ai/registry';
import {
  InMemoryReindexKnowledgeStore,
  RagReindexManager,
} from '../lib/rag/reindexer';
import { isEncryptionConfigured } from '../lib/crypto/keyVault';
import {
  getGitHubAppStatus,
  getRepositoryFile,
  getRepositoryMetadata,
  listRepositoryCommits,
  searchRepositoryCode,
  commitFilesAndOptionalPullRequest,
  getRepositoryTree,
  isGitHubAppConfigured,
  listInstallationMetadata,
  listInstallationRepositories,
  listRepositoryBranches,
  verifyGitHubWebhookSignature,
} from '../lib/github/app';
import {
  ApprovalBindingError,
  buildUnifiedDiff,
  createImmutableGitHubProposal,
  verifyApprovalBinding,
} from '../lib/github/receipts';
import {
  DurableStorageUnavailableError,
  isNeonDatabaseConfigured,
  requireDurableNeonExecutionStore,
} from '../lib/neon/executionStore';
import { SqlDurableRuntimeJournalStore } from '../lib/neon/journalStore';
import { redactSecrets } from '../lib/redaction';
import {
  evaluateSafeArithmetic,
  SlidingWindowRateLimiter,
  validateSafeBranch,
} from '../lib/security';
import { getCompactSkillCatalog } from '../lib/skills/registry';
import { createVectorStoreAdapter } from '../lib/storage/vectorAdapter';
import {
  createOrGetIdempotentUserTask,
  deleteUserByokProviderKey,
  deleteUserConversation,
  deleteUserGitHubInstallation,
  getUserDecryptedByokKey,
  getUserSettings,
  getUserTaskById,
  isSupabaseServerConfigured,
  listProviderConfigSummaries,
  listUserConversations,
  listUserEmbeddingSpaces,
  listUserGitHubInstallations,
  listUserMemories,
  listUserReindexJobs,
  saveUserMemory,
  deleteUserMemory,
  listUserTasks,
  listUserUsageSummary,
  queryUserKnowledgeChunks,
  recordUserUsage,
  resolveAndVerifyTaskProviderCredentials,
  saveUserByokProviderKey,
  saveUserMessageFeedback,
  saveUserSettings,
  updateUserTaskStatus,
  uploadUserAttachmentToStorage,
  upsertGitHubInstallation,
  upsertUserConversation,
  upsertUserKnowledgeChunks,
  verifySupabaseRequestUser,
} from '../lib/supabase/server';
import type {
  AIModelId,
  AIProviderId,
  ChatSettings,
  Conversation,
  FallbackPolicy,
  GitHubPermissionLevel,
  PatternId,
  TokenUsage,
  ToolPart,
} from '../lib/types';
import { chunkText, type KnowledgeChunk } from '../lib/vectorUtils';

const DEFAULT_SYSTEM_INSTRUCTION =
  'You are Brilina Forge AI, a helpful AI assistant. Always format tables using Markdown tables. Always format JSON using code blocks.';

const localFallbackVectorStore = createVectorStoreAdapter(process.env);
const localReindexStore = new InMemoryReindexKnowledgeStore();
const localReindexManager = new RagReindexManager(localReindexStore);
const chatRateLimiter = new SlidingWindowRateLimiter(30, 60_000);
const embedRateLimiter = new SlidingWindowRateLimiter(60, 60_000);

const inngestHandler = serveInngest({
  client: inngest,
  functions: [runAgentTaskWorkflow],
});

const AGENT_FUNCTION_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'get_utc_timestamp',
    description: 'Get the current UTC date and ISO timestamp.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: 'evaluate_math',
    description:
      'Safely evaluate a deterministic arithmetic expression (+, -, *, /, %, ^, parentheses).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        expression: {
          type: Type.STRING,
          description: 'Arithmetic expression such as (128 * 4.5) / 3',
        },
      },
      required: ['expression'],
    },
  },
  {
    name: 'search_knowledge_base',
    description:
      'Run semantic vector search across the user indexed Knowledge Base documents.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'Semantic search query to match indexed knowledge chunks.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'find_github_paths',
    description:
      'Find file and directory paths in the connected GitHub repository using a filename or path fragment. Use this before inspecting a file when the exact path is unknown.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        repo: { type: Type.STRING, description: 'GitHub repository in owner/repo format.' },
        branch: { type: Type.STRING, description: 'Branch to inspect; defaults to the connected branch.' },
        query: { type: Type.STRING, description: 'Filename or path fragment to find.' },
        limit: { type: Type.NUMBER, description: 'Maximum number of paths to return, up to 20.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'save_user_memory',
    description:
      'Save one durable, non-sensitive fact or preference that will materially improve future conversations. Use this sparingly: save explicit remember requests, stable preferences, ongoing project decisions, or recurring constraints. Do not save transient details, secrets, credentials, financial account identifiers, or sensitive personal information. If an existing memory already covers the same fact, do not create a duplicate.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        content: { type: Type.STRING, description: 'A concise, self-contained memory written in plain language.' },
        reason: { type: Type.STRING, description: 'Brief reason this information is useful to remember.' },
      },
      required: ['content', 'reason'],
    },
  },
  {
    name: 'search_github_code',
    description: 'Search code contents in the connected GitHub repository using GitHub code search. Use for symbol names, error messages, implementation patterns, or code fragments.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        repo: { type: Type.STRING, description: 'Repository in owner/repo format; defaults to connected repository.' },
        query: { type: Type.STRING, description: 'Code search terms or exact symbol.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'fetch_github_repository',
    description: 'Fetch repository metadata including description, visibility, default branch, language, stars, and last update.',
    parameters: {
      type: Type.OBJECT,
      properties: { repo: { type: Type.STRING, description: 'Repository in owner/repo format.' } },
      required: ['repo'],
    },
  },
  {
    name: 'list_github_directory',
    description: 'List files and folders in a repository directory. Use an empty path for the repository root.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        repo: { type: Type.STRING, description: 'Repository in owner/repo format.' },
        path: { type: Type.STRING, description: 'Directory path relative to repository root; empty for root.' },
        branch: { type: Type.STRING, description: 'Branch to inspect.' },
      },
      required: ['repo'],
    },
  },
  {
    name: 'list_github_commits',
    description: 'Read recent commit history for a repository branch.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        repo: { type: Type.STRING, description: 'Repository in owner/repo format.' },
        branch: { type: Type.STRING, description: 'Branch name.' },
        limit: { type: Type.NUMBER, description: 'Number of commits, maximum 20.' },
      },
      required: ['repo'],
    },
  },
  {
    name: 'write_github_files',
    description: 'Propose or apply reviewed file changes to a non-default working branch. If no confirmed proposalHash is provided by the user message (APPROVE_PROPOSAL:<hash>), returns the immutable proposalHash and unified diffs for user review instead of writing.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        repo: { type: Type.STRING, description: 'Repository in owner/repo format.' },
        targetBranch: { type: Type.STRING, description: 'Non-default working branch.' },
        commitMessage: { type: Type.STRING, description: 'Commit message.' },
        proposalHash: { type: Type.STRING, description: 'Optional confirmed SHA-256 proposalHash.' },
        files: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              path: { type: Type.STRING, description: 'Repository-relative file path.' },
              content: { type: Type.STRING, description: 'Complete UTF-8 file content.' },
            },
            required: ['path', 'content'],
          },
        },
        prTitle: { type: Type.STRING, description: 'Optional pull request title.' },
        prBody: { type: Type.STRING, description: 'Optional pull request description.' },
      },
      required: ['repo', 'targetBranch', 'commitMessage', 'files'],
    },
  },
  {
    name: 'inspect_github_file',
    description:
      'Read a source file from the connected GitHub repository (or a specified public owner/repo) to ground coding answers.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        repo: {
          type: Type.STRING,
          description: 'GitHub repository in owner/repo format.',
        },
        path: {
          type: Type.STRING,
          description: 'Relative path inside the repository.',
        },
        branch: {
          type: Type.STRING,
          description: 'Branch name (defaults to connected branch or main).',
        },
      },
      required: ['path'],
    },
  },
];

function corsHeaders(env: Record<string, string | undefined> = process.env): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN?.trim() || '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Hub-Signature-256, X-GitHub-Event',
  };
}

function jsonRes(
  data: unknown,
  status: number = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(redactSecrets(JSON.stringify(data)), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(),
      ...extraHeaders,
    },
  });
}

async function readJsonBody<T = Record<string, unknown>>(
  request: Request,
): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

async function generateGeminiEmbeddings(
  ai: GoogleGenAI,
  texts: string[],
): Promise<number[][]> {
  const vectors: number[][] = [];
  for (const text of texts) {
    const result = await ai.models.embedContent({
      model: 'gemini-embedding-2',
      contents: text,
      config: { outputDimensionality: 768 },
    });
    vectors.push(result.embeddings?.[0]?.values ?? []);
  }
  return vectors;
}

async function resolveUserInstallationId(
  userId: string | undefined,
  requestedInstallationId?: number,
): Promise<number | undefined> {
  if (requestedInstallationId && requestedInstallationId > 0) {
    return requestedInstallationId;
  }
  if (!userId) return undefined;
  const installs = await listUserGitHubInstallations(userId);
  return installs[0]?.installationId;
}

export async function handleApiRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  // --------------------------------------------------------------------------
  // 1. Inngest Serve Endpoint (`/api/inngest`)
  // --------------------------------------------------------------------------
  if (pathname === '/api/inngest') {
    if (!request.headers.get('host')) {
      const adaptedReq = {
        url: request.url,
        method: request.method,
        text: () => request.text(),
        headers: {
          get: (key: string) =>
            request.headers.get(key) ??
            (key.toLowerCase() === 'host' ? url.host || 'localhost:3000' : null),
        },
      } as unknown as Request;
      return inngestHandler(adaptedReq);
    }
    return inngestHandler(request);
  }

  // --------------------------------------------------------------------------
  // 2. Honest System Health & Readiness (`/api/health`)
  // --------------------------------------------------------------------------
  if (pathname === '/api/health' && method === 'GET') {
    const supabaseConfigured = isSupabaseServerConfigured(process.env);
    const neonConfigured = isNeonDatabaseConfigured(process.env);
    const ghAppStatus = getGitHubAppStatus(process.env);
    const providers = getSystemProviderReadiness(process.env);

    return jsonRes({
      ok: true,
      app: 'Brilina Forge AI',
      dbProvider: supabaseConfigured ? 'supabase+neon' : neonConfigured ? 'neon' : 'local',
      supabaseConfigured,
      neonConfigured,
      inngestConfigured: Boolean(
        process.env.INNGEST_EVENT_KEY?.trim() ||
          process.env.INNGEST_SIGNING_KEY?.trim() ||
          process.env.INNGEST_BASE_URL?.trim(),
      ),
      encryptionConfigured: isEncryptionConfigured(process.env),
      githubApp: ghAppStatus,
      githubOauthConfigured: ghAppStatus.configured,
      providers,
    });
  }

  // --------------------------------------------------------------------------
  // 3. GitHub Webhook Endpoint (`/api/github/webhook`)
  // --------------------------------------------------------------------------
  if (pathname === '/api/github/webhook' && method === 'POST') {
    const rawBody = await request.text();
    const signature = request.headers.get('x-hub-signature-256');
    const webhookSecret = process.env.GITHUB_WEBHOOK_SECRET?.trim();

    if (!webhookSecret) {
      return jsonRes(
        { error: 'GITHUB_WEBHOOK_SECRET is not configured on the server.' },
        503,
      );
    }

    if (!verifyGitHubWebhookSignature(rawBody, signature, webhookSecret)) {
      return jsonRes({ error: 'Invalid GitHub webhook signature.' }, 401);
    }

    const eventType = request.headers.get('x-github-event') || 'unknown';
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return jsonRes({ error: 'Malformed JSON payload.' }, 400);
    }

    return jsonRes({
      ok: true,
      receivedEvent: eventType,
      action: typeof payload.action === 'string' ? payload.action : undefined,
      installationId:
        typeof (payload.installation as { id?: number } | undefined)?.id === 'number'
          ? (payload.installation as { id: number }).id
          : undefined,
    });
  }

  // --------------------------------------------------------------------------
  // 4. Conversations (Supabase Auth + PostgreSQL)
  // --------------------------------------------------------------------------
  if (pathname === '/api/conversations' && method === 'GET') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    try {
      const conversations = await listUserConversations(user.userId);
      return jsonRes({ conversations });
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed to load conversations.' },
        500,
      );
    }
  }

  if (pathname === '/api/conversations' && method === 'PUT') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    const body = await readJsonBody<{ conversation?: Conversation }>(request);
    if (!body?.conversation?.id) {
      return jsonRes({ error: 'Conversation payload with id is required.' }, 400);
    }
    try {
      await upsertUserConversation(user.userId, body.conversation);
      return jsonRes({ ok: true });
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed to sync conversation.' },
        500,
      );
    }
  }

  if (pathname.startsWith('/api/conversations/') && method === 'DELETE') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    const convId = decodeURIComponent(pathname.slice('/api/conversations/'.length));
    if (!convId) return jsonRes({ error: 'Conversation ID is required.' }, 400);
    try {
      await deleteUserConversation(user.userId, convId);
      return jsonRes({ ok: true });
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed to delete conversation.' },
        500,
      );
    }
  }

  // --------------------------------------------------------------------------
  // 5. User Settings (Supabase PostgreSQL)
  // --------------------------------------------------------------------------
  if (pathname === '/api/settings' && method === 'GET') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    try {
      const settings = await getUserSettings(user.userId);
      return jsonRes({ settings });
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed to load settings.' },
        500,
      );
    }
  }

  if (pathname === '/api/settings' && method === 'PUT') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    const body = await readJsonBody<{ settings?: ChatSettings }>(request);
    if (!body?.settings) {
      return jsonRes({ error: 'Settings payload is required.' }, 400);
    }
    try {
      await saveUserSettings(user.userId, body.settings);
      return jsonRes({ ok: true });
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed to save settings.' },
        500,
      );
    }
  }

  // --------------------------------------------------------------------------
  // 6. Encrypted BYOK AI Provider Keys (`/api/providers*`)
  // --------------------------------------------------------------------------
  if (pathname === '/api/providers' && method === 'GET') {
    const user = await verifySupabaseRequestUser(request);
    const systemReady = getSystemProviderReadiness(process.env);
    if (!user) {
      return jsonRes({
        authenticated: false,
        providers: (['gemini', 'groq', 'cloudflare', 'huggingface'] as AIProviderId[]).map(
          (provider) => ({
            provider,
            hasByokKey: false,
            isEnabled: true,
            systemConfigured: systemReady[provider],
            status: systemReady[provider] ? 'connected' : 'not_configured',
          }),
        ),
      });
    }
    try {
      const providers = await listProviderConfigSummaries(user.userId, systemReady);
      return jsonRes({ authenticated: true, providers });
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed to load providers.' },
        500,
      );
    }
  }

  if (pathname === '/api/providers' && method === 'PUT') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Sign in required to save BYOK keys.' }, 401);
    const body = await readJsonBody<{
      provider?: AIProviderId;
      apiKey?: string;
      accountId?: string;
      isEnabled?: boolean;
    }>(request);

    if (!body?.provider || !body?.apiKey?.trim()) {
      return jsonRes({ error: 'Provider and API key are required.' }, 400);
    }
    try {
      const summary = await saveUserByokProviderKey(user.userId, {
        provider: body.provider,
        apiKey: body.apiKey.trim(),
        accountId: body.accountId,
        isEnabled: body.isEnabled,
      });
      return jsonRes({ provider: summary });
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed to store BYOK key.' },
        400,
      );
    }
  }

  if (pathname.startsWith('/api/providers/') && method === 'DELETE') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    const provider = pathname.slice('/api/providers/'.length) as AIProviderId;
    if (!['gemini', 'groq', 'cloudflare', 'huggingface'].includes(provider)) {
      return jsonRes({ error: 'Unsupported provider.' }, 400);
    }
    try {
      await deleteUserByokProviderKey(user.userId, provider);
      return jsonRes({ ok: true });
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed to delete provider key.' },
        500,
      );
    }
  }

  if (pathname === '/api/providers/verify' && method === 'POST') {
    const body = await readJsonBody<{
      provider?: AIProviderId;
      apiKey?: string;
      accountId?: string;
    }>(request);
    if (!body?.provider) {
      return jsonRes({ error: 'Provider is required.' }, 400);
    }

    let keyToVerify = body.apiKey?.trim() || '';
    let accountIdToVerify = body.accountId?.trim();

    if (!keyToVerify) {
      const user = await verifySupabaseRequestUser(request);
      if (user) {
        const stored = await getUserDecryptedByokKey(user.userId, body.provider);
        if (stored) {
          keyToVerify = stored.apiKey;
          accountIdToVerify = accountIdToVerify || stored.accountId;
        }
      }
    }

    if (!keyToVerify) {
      return jsonRes(
        {
          valid: false,
          status: 'not_configured',
          message: 'Enter an API key or save a BYOK key first to verify.',
        },
        200,
      );
    }

    const result = await verifyProviderApiKey({
      provider: body.provider,
      apiKey: keyToVerify,
      accountId: accountIdToVerify,
    });
    return jsonRes({
      ...result,
      message: redactSecrets(result.message, [keyToVerify]),
    });
  }

  // --------------------------------------------------------------------------
  // 7. Usage Logs, Feedback & Private Supabase Storage Uploads
  // --------------------------------------------------------------------------
  if (pathname === '/api/usage' && method === 'GET') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    const summary = await listUserUsageSummary(user.userId);
    return jsonRes(summary);
  }

  if (pathname === '/api/feedback' && method === 'POST') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    const body = await readJsonBody<{
      conversationId?: string;
      messageId?: string;
      rating?: 'like' | 'dislike';
      comment?: string;
    }>(request);
    if (!body?.messageId || (body.rating !== 'like' && body.rating !== 'dislike')) {
      return jsonRes({ error: 'messageId and rating (like|dislike) are required.' }, 400);
    }
    try {
      await saveUserMessageFeedback(user.userId, {
        conversationId: body.conversationId,
        messageId: body.messageId,
        rating: body.rating,
        comment: body.comment,
      });
      return jsonRes({ ok: true });
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed to save feedback.' },
        500,
      );
    }
  }

  if (pathname === '/api/storage/upload' && method === 'POST') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) {
      return jsonRes({ error: 'Sign in required to upload files to private Storage.' }, 401);
    }
    const body = await readJsonBody<{
      fileName?: string;
      mimeType?: string;
      contentBase64?: string;
      textContent?: string;
      conversationId?: string;
    }>(request);

    if (!body?.fileName) {
      return jsonRes({ error: 'fileName is required.' }, 400);
    }

    let bytes: Uint8Array;
    if (body.contentBase64) {
      const rawB64 = body.contentBase64.replace(/^data:[^;]+;base64,/, '');
      bytes = new Uint8Array(Buffer.from(rawB64, 'base64'));
    } else if (typeof body.textContent === 'string') {
      bytes = new TextEncoder().encode(body.textContent);
    } else {
      return jsonRes({ error: 'contentBase64 or textContent is required.' }, 400);
    }

    if (bytes.byteLength > 10 * 1024 * 1024) {
      return jsonRes({ error: 'Attachment exceeds 10 MB limit.' }, 413);
    }

    try {
      const uploaded = await uploadUserAttachmentToStorage(user.userId, {
        fileName: body.fileName,
        mimeType: body.mimeType || 'application/octet-stream',
        bytes,
        conversationId: body.conversationId,
      });
      return jsonRes(uploaded, 201);
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Storage upload failed.' },
        500,
      );
    }
  }

  // --------------------------------------------------------------------------
  // 8. Durable Background Agent Tasks (Supabase + Neon + Inngest)
  // --------------------------------------------------------------------------
  if (pathname === '/api/patterns' && method === 'GET') {
    return jsonRes({ patterns: AGENT_PATTERNS });
  }

  if (pathname === '/api/skills' && method === 'GET') {
    return jsonRes({ skills: getCompactSkillCatalog() });
  }

  if (pathname === '/api/tasks' && method === 'GET') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    try {
      const neonStore = requireDurableNeonExecutionStore();
      const tasks = await listUserTasks(user.userId);
      const enriched = await Promise.all(
        tasks.map(async (task) => {
          const [subtasks, exec] = await Promise.all([
            neonStore.listSubtasks(task.id).catch(() => []),
            neonStore.getExecutionByTaskId(task.id, user.userId).catch(() => null),
          ]);
          const dossier = exec?.intermediateOutputs?.dossier as TaskDossier | undefined;
          return {
            ...task,
            subtasks,
            patternId: exec?.patternId ? getPatternDefinition(exec.patternId).id : task.patternId,
            pauseReason: exec?.pauseReason ?? task.pauseReason,
            budgetSummary: dossier
              ? {
                  maxModelCalls: dossier.budgetSummary.maxCalls,
                  usedModelCalls: dossier.budgetSummary.usedCalls,
                  maxTokens: dossier.budgetSummary.maxTokens,
                  usedTokens: dossier.budgetSummary.usedTokens,
                  estimatedTokens: dossier.budgetSummary.estimatedTokens,
                  maxParallelBranches: dossier.budgetSummary.maxParallelism,
                  maxDepth: dossier.budgetSummary.maxDepth,
                  maxAutoRetries: dossier.budgetSummary.maxAutoRetries,
                }
              : undefined,
            providerHistory: dossier
              ? dossier.providerHistory.map((h) => ({
                  fromProvider: h.fromProvider ?? h.provider,
                  fromModel: h.fromModel ?? h.model,
                  toProvider: h.provider,
                  toModel: h.model,
                  reason: h.reason,
                  mode: h.reason === 'approved_fallback' ? 'auto-fallback' : 'manual',
                  switchedAt: h.switchedAt,
                }))
              : undefined,
          };
        }),
      );
      return jsonRes({ tasks: enriched });
    } catch (err) {
      if (err instanceof DurableStorageUnavailableError) {
        return jsonRes({ error: err.message }, 503);
      }
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed to list tasks.' },
        500,
      );
    }
  }

  if (pathname === '/api/tasks' && method === 'POST') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Sign in required to launch background agent tasks.' }, 401);
    if (!isNeonDatabaseConfigured(process.env)) {
      return jsonRes(
        {
          error:
            'Durable Neon PostgreSQL storage is unavailable. Configure NEON_DATABASE_URL or DATABASE_URL before launching background agent tasks.',
        },
        503,
      );
    }
    if (!isSupabaseServerConfigured(process.env)) {
      return jsonRes({ error: 'Supabase is not configured on the server.' }, 503);
    }

    const body = await readJsonBody<{
      prompt?: string;
      title?: string;
      model?: string;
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
    }>(request);

    const prompt = body?.prompt?.trim() || '';
    if (!prompt) {
      return jsonRes({ error: 'Task prompt is required.' }, 400);
    }

    const { model, provider } = resolveModelAndProvider(body?.model);
    const patternDef = getPatternDefinition(body?.patternId);
    const skillNames = Array.isArray(body?.skillNames)
      ? body.skillNames.map((s) => String(s).trim()).filter(Boolean)
      : [];
    const idempotencyKey =
      body?.idempotencyKey?.trim() ||
      `task-${user.userId.slice(0, 8)}-${crypto.randomUUID()}`;
    const title = body?.title?.trim() || prompt.slice(0, 60);
    const permissionLevel: GitHubPermissionLevel = body?.permissionLevel || 'read-only';

    try {
      const { task, deduplicated } = await createOrGetIdempotentUserTask({
        userId: user.userId,
        conversationId: body?.conversationId,
        title,
        prompt,
        provider,
        model,
        idempotencyKey,
        githubRepo: body?.githubRepo?.trim() || undefined,
        githubBranch: body?.githubBranch?.trim() || undefined,
      });

      if (!deduplicated) {
        const installationId = await resolveUserInstallationId(
          user.userId,
          body?.installationId,
        );
        const threadId = `thread-${task.id}`;

        try {
          await inngest.send({
            name: 'brilina/task.requested',
            data: {
              taskId: task.id,
              userId: user.userId,
              threadId,
              idempotencyKey,
              prompt,
              provider,
              model,
              patternId: patternDef.id,
              skillNames,
              allowMultiModelDebate: Boolean(body?.allowMultiModelDebate),
              fallbackPolicy: body?.fallbackPolicy,
              repoSkillsOptIn: Boolean(body?.repoSkillsOptIn),
              githubRepo: body?.githubRepo?.trim() || undefined,
              githubBranch: body?.githubBranch?.trim() || undefined,
              installationId,
              permissionLevel,
            },
          });
        } catch (sendErr) {
          const msg =
            sendErr instanceof Error
              ? sendErr.message
              : 'Failed dispatching workflow to Inngest.';
          await updateUserTaskStatus({
            taskId: task.id,
            userId: user.userId,
            status: 'failed',
            currentStage: 'Inngest dispatch failed',
            progressPercent: 100,
            errorMessage: `Inngest workflow server is not connected (${msg}). Configure INNGEST_EVENT_KEY or run Inngest Dev Server.`,
          });
          const updated = await getUserTaskById(user.userId, task.id);
          return jsonRes(
            {
              error:
                'Inngest dispatcher unavailable. Configure INNGEST_EVENT_KEY or start `npx inngest-cli@latest dev` pointing to /api/inngest.',
              task: updated ?? task,
            },
            503,
          );
        }
      }

      return jsonRes({ task: { ...task, patternId: patternDef.id, skillNames }, deduplicated }, deduplicated ? 200 : 201);
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed creating agent task.' },
        500,
      );
    }
  }

  if (pathname.match(/^\/api\/tasks\/[^/]+\/pause$/) && method === 'POST') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    if (!isNeonDatabaseConfigured(process.env)) {
      return jsonRes({ error: 'Durable Neon PostgreSQL storage is unavailable.' }, 503);
    }
    const taskId = pathname.split('/')[3];
    const body = await readJsonBody<{ reason?: string }>(request);
    const task = await getUserTaskById(user.userId, taskId);
    if (!task) return jsonRes({ error: 'Task not found.' }, 404);
    if (!['task_created', 'planning', 'subtask_started', 'subtask_completed'].includes(task.status)) {
      return jsonRes(
        { error: `Task cannot be paused while status is "${task.status}".` },
        409,
      );
    }

    const reason = body?.reason?.trim() || 'Paused by user at safe boundary';
    const neonStore = requireDurableNeonExecutionStore();
    const exec = await neonStore.getExecutionByTaskId(taskId, user.userId);
    if (exec) {
      await neonStore.upsertExecution({
        taskId,
        userId: user.userId,
        threadId: exec.threadId,
        status: 'paused',
        currentNode: exec.currentNode,
        pausedAt: new Date().toISOString(),
        pauseReason: reason,
        plan: exec.plan,
        intermediateOutputs: exec.intermediateOutputs,
      });
    }
    await updateUserTaskStatus({
      taskId,
      userId: user.userId,
      status: 'paused',
      currentStage: reason,
      progressPercent: Math.max(task.progressPercent, 35),
      eventMessage: reason,
    });
    return jsonRes({ ok: true, status: 'paused', pauseReason: reason });
  }

  if (pathname.match(/^\/api\/tasks\/[^/]+\/resume$/) && method === 'POST') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    if (!isNeonDatabaseConfigured(process.env)) {
      return jsonRes({ error: 'Durable Neon PostgreSQL storage is unavailable.' }, 503);
    }
    const taskId = pathname.split('/')[3];
    const task = await getUserTaskById(user.userId, taskId);
    if (!task) return jsonRes({ error: 'Task not found.' }, 404);
    if (task.status !== 'paused') {
      return jsonRes({ error: `Task is "${task.status}" and is not paused.` }, 409);
    }

    const neonStore = requireDurableNeonExecutionStore();
    const exec = await neonStore.getExecutionByTaskId(taskId, user.userId);
    if (exec) {
      await neonStore.upsertExecution({
        taskId,
        userId: user.userId,
        threadId: exec.threadId,
        status: 'subtask_started',
        currentNode: exec.currentNode,
        pausedAt: null,
        pauseReason: null,
        plan: exec.plan,
        intermediateOutputs: exec.intermediateOutputs,
      });
    }

    try {
      await inngest.send({
        name: 'brilina/task.resumed',
        data: {
          taskId,
          userId: user.userId,
          provider: task.provider,
          model: task.model,
          resumedAt: new Date().toISOString(),
        },
      });
    } catch {
      // Checkpoint updated in Neon even if Inngest dev server is offline
    }

    await updateUserTaskStatus({
      taskId,
      userId: user.userId,
      status: 'subtask_started',
      currentStage: `Resumed on ${task.provider} (${task.model})`,
      progressPercent: Math.max(task.progressPercent, 50),
      eventMessage: `Resumed paused workflow on ${task.model}`,
    });

    return jsonRes({ ok: true, status: 'subtask_started' });
  }

  if (pathname.match(/^\/api\/tasks\/[^/]+\/switch-provider$/) && method === 'POST') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    if (!isNeonDatabaseConfigured(process.env)) {
      return jsonRes({ error: 'Durable Neon PostgreSQL storage is unavailable.' }, 503);
    }
    const taskId = pathname.split('/')[3];
    const body = await readJsonBody<{
      model?: string;
      provider?: AIProviderId;
    }>(request);
    if (!body?.model) {
      return jsonRes({ error: 'Target model is required.' }, 400);
    }

    const task = await getUserTaskById(user.userId, taskId);
    if (!task) return jsonRes({ error: 'Task not found.' }, 404);

    const neonStore = requireDurableNeonExecutionStore();
    const exec = await neonStore.getExecutionByTaskId(taskId, user.userId);
    const dossier = exec?.intermediateOutputs?.dossier as TaskDossier | undefined;
    if (!exec || !dossier) {
      return jsonRes({ error: 'Execution dossier not found for task.' }, 409);
    }

    const dbUrl = process.env.NEON_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim() || '';
    const journal = new SqlDurableRuntimeJournalStore(dbUrl);

    try {
      const switched = await validateAndApplyManualProviderSwitch({
        taskId,
        userId: user.userId,
        currentStatus: task.status,
        dossier,
        requestedModel: body.model,
        requestedProvider: body.provider,
        journal,
        resolveCredentials: async ({ taskId: tId, userId: uId, provider: p }) =>
          resolveAndVerifyTaskProviderCredentials({
            taskId: tId,
            userId: uId,
            provider: p,
            verifyTaskOwnership: async () => exec,
          }),
      });

      await neonStore.upsertExecution({
        taskId,
        userId: user.userId,
        threadId: exec.threadId,
        status: exec.status,
        currentNode: exec.currentNode,
        plan: exec.plan,
        intermediateOutputs: {
          ...exec.intermediateOutputs,
          dossier: switched.dossier,
        },
      });

      await updateUserTaskStatus({
        taskId,
        userId: user.userId,
        status: task.status,
        provider: switched.provider,
        model: switched.model,
        currentStage: `Switched provider to ${switched.provider} (${switched.model}) at safe boundary`,
        progressPercent: task.progressPercent,
        eventMessage: `Manually switched model to ${switched.model}`,
      });

      return jsonRes({
        ok: true,
        provider: switched.provider,
        model: switched.model,
        providerHistory: switched.dossier.providerHistory,
      });
    } catch (err) {
      if (err instanceof ProviderSwitchError) {
        return jsonRes({ error: err.message }, err.statusCode);
      }
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed switching provider.' },
        400,
      );
    }
  }

  if (pathname.startsWith('/api/tasks/') && method === 'GET') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    try {
      const neonStore = requireDurableNeonExecutionStore();
      const taskId = pathname.slice('/api/tasks/'.length);
      const task = await getUserTaskById(user.userId, taskId);
      if (!task) return jsonRes({ error: 'Task not found.' }, 404);
      const [subtasks, exec] = await Promise.all([
        neonStore.listSubtasks(task.id).catch(() => []),
        neonStore.getExecutionByTaskId(task.id, user.userId).catch(() => null),
      ]);
      const dossier = exec?.intermediateOutputs?.dossier as TaskDossier | undefined;
      return jsonRes({
        task: {
          ...task,
          subtasks,
          patternId: exec?.patternId ? getPatternDefinition(exec.patternId).id : task.patternId,
          pauseReason: exec?.pauseReason ?? task.pauseReason,
          budgetSummary: dossier
            ? {
                maxModelCalls: dossier.budgetSummary.maxCalls,
                usedModelCalls: dossier.budgetSummary.usedCalls,
                maxTokens: dossier.budgetSummary.maxTokens,
                usedTokens: dossier.budgetSummary.usedTokens,
                estimatedTokens: dossier.budgetSummary.estimatedTokens,
                maxParallelBranches: dossier.budgetSummary.maxParallelism,
                maxDepth: dossier.budgetSummary.maxDepth,
                maxAutoRetries: dossier.budgetSummary.maxAutoRetries,
              }
            : undefined,
        },
      });
    } catch (err) {
      if (err instanceof DurableStorageUnavailableError) {
        return jsonRes({ error: err.message }, 503);
      }
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed to fetch task.' },
        500,
      );
    }
  }

  if (pathname.match(/^\/api\/tasks\/[^/]+\/approve$/) && method === 'POST') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    if (!isNeonDatabaseConfigured(process.env)) {
      return jsonRes(
        {
          error:
            'Durable Neon PostgreSQL storage is unavailable. Configure NEON_DATABASE_URL or DATABASE_URL before approving agent tasks.',
        },
        503,
      );
    }
    const taskId = pathname.split('/')[3];
    const body = await readJsonBody<{
      decision?: 'approved' | 'rejected';
      proposalId?: string;
      proposalHash?: string;
    }>(request);
    const decision = body?.decision === 'approved' ? 'approved' : 'rejected';

    const task = await getUserTaskById(user.userId, taskId);
    if (!task) return jsonRes({ error: 'Task not found.' }, 404);
    if (task.status !== 'waiting_for_approval') {
      return jsonRes(
        { error: `Task is currently "${task.status}" and is not awaiting approval.` },
        409,
      );
    }

    // Verify immutable proposal binding before triggering GitHub write
    if (decision === 'approved' && task.approvalPayload?.proposalId) {
      if (
        (body?.proposalId && body.proposalId !== task.approvalPayload.proposalId) ||
        (body?.proposalHash &&
          task.approvalPayload.proposalHash &&
          body.proposalHash !== task.approvalPayload.proposalHash)
      ) {
        return jsonRes(
          { error: 'Approval binding rejected: submitted proposalId or proposalHash does not match current proposal.' },
          409,
        );
      }

      const dbUrl = process.env.NEON_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim() || '';
      const journal = new SqlDurableRuntimeJournalStore(dbUrl);
      const storedProposal = await journal
        .getGitHubProposal(task.approvalPayload.proposalId, taskId, user.userId)
        .catch(() => null);
      if (storedProposal) {
        try {
          verifyApprovalBinding({
            proposal: storedProposal,
            userId: user.userId,
            taskId,
            expectedProposalId: body?.proposalId ?? task.approvalPayload.proposalId,
            expectedProposalHash: body?.proposalHash ?? task.approvalPayload.proposalHash,
          });
        } catch (bindErr) {
          if (bindErr instanceof ApprovalBindingError) {
            return jsonRes({ error: bindErr.message }, 409);
          }
          throw bindErr;
        }
      }
    }

    try {
      await inngest.send({
        name: 'brilina/task.approval',
        data: {
          taskId,
          userId: user.userId,
          decision,
          proposalId: body?.proposalId ?? task.approvalPayload?.proposalId,
          proposalHash: body?.proposalHash ?? task.approvalPayload?.proposalHash,
          decidedAt: new Date().toISOString(),
        },
      });
      await updateUserTaskStatus({
        taskId,
        userId: user.userId,
        status: decision === 'approved' ? 'verifying' : 'cancelled',
        currentStage:
          decision === 'approved'
            ? 'Approval granted — resuming LangGraph write'
            : 'Rejected by user',
        progressPercent: decision === 'approved' ? 85 : 100,
        approvalRequired: false,
        approvalDecision: decision,
      });
      return jsonRes({ ok: true, decision });
    } catch (err) {
      return jsonRes(
        {
          error:
            err instanceof Error
              ? err.message
              : 'Failed dispatching approval signal to Inngest.',
        },
        503,
      );
    }
  }

  if (pathname.match(/^\/api\/tasks\/[^/]+\/cancel$/) && method === 'POST') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    const taskId = pathname.split('/')[3];
    const task = await getUserTaskById(user.userId, taskId);
    if (!task) return jsonRes({ error: 'Task not found.' }, 404);

    try {
      await inngest.send({
        name: 'brilina/task.cancelled',
        data: {
          taskId,
          userId: user.userId,
          cancelledAt: new Date().toISOString(),
        },
      });
    } catch {
      // Still mark local Supabase task cancelled cleanly if dispatcher unreachable
    }
    await updateUserTaskStatus({
      taskId,
      userId: user.userId,
      status: 'cancelled',
      currentStage: 'Cancelled by user',
      progressPercent: 100,
      approvalRequired: false,
    });
    return jsonRes({ ok: true });
  }

  // --------------------------------------------------------------------------
  // Account-backed memory documents (one private Markdown file per memory)
  // --------------------------------------------------------------------------
  if (pathname === '/api/memories' && method === 'GET') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    try {
      return jsonRes({ memories: await listUserMemories(user.userId) });
    } catch (err) {
      return jsonRes({ error: err instanceof Error ? err.message : 'Failed loading memories.' }, 500);
    }
  }

  if (pathname === '/api/memories' && method === 'POST') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    const body = await readJsonBody<{ content?: string }>(request);
    try {
      const memory = await saveUserMemory(user.userId, { content: String(body?.content || '') });
      return jsonRes({ memory }, 201);
    } catch (err) {
      return jsonRes({ error: err instanceof Error ? err.message : 'Failed saving memory.' }, 400);
    }
  }

  if (pathname.startsWith('/api/memories/') && (method === 'PUT' || method === 'DELETE')) {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    const id = decodeURIComponent(pathname.slice('/api/memories/'.length));
    try {
      if (method === 'DELETE') {
        await deleteUserMemory(user.userId, id);
        return jsonRes({ ok: true });
      }
      const body = await readJsonBody<{ content?: string }>(request);
      const memory = await saveUserMemory(user.userId, { id, content: String(body?.content || '') });
      return jsonRes({ memory });
    } catch (err) {
      return jsonRes({ error: err instanceof Error ? err.message : 'Memory operation failed.' }, 400);
    }
  }

  // --------------------------------------------------------------------------
  // GitHub App OAuth-backed installation flow
  // --------------------------------------------------------------------------
  if (pathname === '/api/github/app/install-state' && method === 'POST') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    const clientSecret = process.env.GITHUB_APP_CLIENT_SECRET?.trim();
    if (!process.env.GITHUB_APP_CLIENT_ID?.trim() || !clientSecret) {
      return jsonRes({ error: 'GitHub App user authorization is not configured.' }, 503);
    }
    const payload = Buffer.from(JSON.stringify({
      userId: user.userId,
      expiresAt: Date.now() + 10 * 60 * 1000,
      nonce: crypto.randomBytes(18).toString('base64url'),
    })).toString('base64url');
    const signature = crypto.createHmac('sha256', clientSecret).update(payload).digest('base64url');
    return jsonRes({ state: `${payload}.${signature}` });
  }

  if (pathname === '/api/github/app/callback' && method === 'GET') {
    const code = url.searchParams.get('code') || '';
    const state = url.searchParams.get('state') || '';
    const installationId = Number(url.searchParams.get('installation_id'));
    const clientId = process.env.GITHUB_APP_CLIENT_ID?.trim() || '';
    const clientSecret = process.env.GITHUB_APP_CLIENT_SECRET?.trim() || '';
    const redirectTo = (status: 'connected' | 'error', message?: string) => {
      const destination = new URL('/', url.origin);
      destination.searchParams.set('github_connected', status);
      if (message) destination.searchParams.set('github_message', message.slice(0, 180));
      return Response.redirect(destination.toString(), 302);
    };
    try {
      if (!code || !state || !clientId || !clientSecret || !Number.isSafeInteger(installationId) || installationId <= 0) {
        return redirectTo('error', 'GitHub did not return a complete installation authorization.');
      }
      const [payload, signature] = state.split('.');
      if (!payload || !signature) return redirectTo('error', 'Invalid GitHub authorization state.');
      const expected = crypto.createHmac('sha256', clientSecret).update(payload).digest();
      const supplied = Buffer.from(signature, 'base64url');
      if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) {
        return redirectTo('error', 'GitHub authorization state could not be verified.');
      }
      const stateData = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        userId?: string; expiresAt?: number;
      };
      if (!stateData.userId || !stateData.expiresAt || stateData.expiresAt < Date.now()) {
        return redirectTo('error', 'GitHub authorization expired. Please try again.');
      }

      const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
      });
      const tokenData = await tokenResponse.json() as { access_token?: string; error_description?: string };
      if (!tokenResponse.ok || !tokenData.access_token) {
        throw new Error(tokenData.error_description || 'GitHub user authorization failed.');
      }

      const userInstallationsResponse = await fetch('https://api.github.com/user/installations?per_page=100', {
        headers: {
          Authorization: `Bearer ${tokenData.access_token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'Brilina-Forge',
        },
      });
      if (!userInstallationsResponse.ok) {
        throw new Error('Could not verify which GitHub App installations belong to this GitHub user.');
      }
      const userInstallations = await userInstallationsResponse.json() as {
        installations?: Array<{ id?: number; account?: { login?: string; type?: string } }>;
      };
      const ownedInstallation = (userInstallations.installations || []).find((item) => item.id === installationId);
      if (!ownedInstallation) {
        throw new Error('This GitHub installation is not associated with the GitHub account that authorized Brilina Forge.');
      }
      const meta = await listInstallationMetadata(installationId);
      await upsertGitHubInstallation(stateData.userId, {
        installationId,
        accountLogin: meta.accountLogin || ownedInstallation.account?.login || 'GitHub account',
        accountType: meta.accountType || ownedInstallation.account?.type || 'User',
        permissionLevel: 'read-only',
      });
      return redirectTo('connected');
    } catch (err) {
      return redirectTo('error', err instanceof Error ? err.message : 'GitHub connection failed.');
    }
  }

  // --------------------------------------------------------------------------
  // 9. GitHub App Routes (Installations, Repos, Branches, Tree, File)
  // --------------------------------------------------------------------------
  if (pathname === '/api/github/app/status' && method === 'GET') {
    return jsonRes(getGitHubAppStatus(process.env));
  }

  if (pathname === '/api/github/app/installations' && method === 'GET') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    const installations = await listUserGitHubInstallations(user.userId);
    return jsonRes({ installations });
  }

  if (pathname.startsWith('/api/github/app/installations/') && method === 'DELETE') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    const rawId = pathname.slice('/api/github/app/installations/'.length);
    const installationId = Number(rawId);
    if (!/^\d+$/.test(rawId) || !Number.isSafeInteger(installationId) || installationId <= 0) {
      return jsonRes({ error: 'Valid GitHub installation ID is required.' }, 400);
    }
    try {
      await deleteUserGitHubInstallation(user.userId, installationId);
      return jsonRes({ ok: true });
    } catch (err) {
      return jsonRes({ error: err instanceof Error ? err.message : 'Failed disconnecting GitHub installation.' }, 500);
    }
  }

  if (pathname === '/api/github/repos' && method === 'GET') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) return jsonRes({ error: 'Authentication required.' }, 401);
    const reqInstall = Number(url.searchParams.get('installationId'));
    const installationId = await resolveUserInstallationId(
      user.userId,
      Number.isInteger(reqInstall) && reqInstall > 0 ? reqInstall : undefined,
    );
    if (!installationId) {
      return jsonRes(
        { error: 'Link a GitHub App installation ID first.', repositories: [] },
        400,
      );
    }
    try {
      const repositories = await listInstallationRepositories(installationId);
      return jsonRes({ installationId, repositories });
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed fetching repositories.' },
        400,
      );
    }
  }

  if (pathname === '/api/github/branches' && method === 'GET') {
    const repo = url.searchParams.get('repo') || '';
    const user = await verifySupabaseRequestUser(request);
    const reqInstall = Number(url.searchParams.get('installationId'));
    const installationId = await resolveUserInstallationId(
      user?.userId,
      Number.isInteger(reqInstall) && reqInstall > 0 ? reqInstall : undefined,
    );
    try {
      const branches = await listRepositoryBranches({ repo, installationId });
      return jsonRes({ repo, branches });
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed listing branches.' },
        400,
      );
    }
  }

  if (pathname === '/api/github/tree' && method === 'GET') {
    const repo = url.searchParams.get('repo') || '';
    const branch = url.searchParams.get('branch') || undefined;
    const user = await verifySupabaseRequestUser(request);
    const reqInstall = Number(url.searchParams.get('installationId'));
    const installationId = await resolveUserInstallationId(
      user?.userId,
      Number.isInteger(reqInstall) && reqInstall > 0 ? reqInstall : undefined,
    );
    try {
      const result = await getRepositoryTree({ repo, branch, installationId });
      return jsonRes(result);
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'GitHub tree request failed.' },
        400,
      );
    }
  }

  if (pathname === '/api/github/file' && method === 'POST') {
    const body = await readJsonBody<{
      repo?: string;
      path?: string;
      branch?: string;
      installationId?: number;
    }>(request);
    const user = await verifySupabaseRequestUser(request);
    const installationId = await resolveUserInstallationId(
      user?.userId,
      body?.installationId,
    );
    try {
      const file = await getRepositoryFile({
        repo: body?.repo || '',
        path: body?.path || '',
        branch: body?.branch,
        installationId,
      });
      return jsonRes(file);
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Failed loading GitHub file.' },
        400,
      );
    }
  }

  // --------------------------------------------------------------------------
  // 10. Neural TTS & Embeddings & Knowledge Vector RAG
  // --------------------------------------------------------------------------
  if (pathname === '/api/tts' && method === 'POST') {
    const user = await verifySupabaseRequestUser(request);
    const byok = user ? await getUserDecryptedByokKey(user.userId, 'gemini') : null;
    let creds;
    try {
      creds = resolveProviderCredentials({ provider: 'gemini', byok });
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : 'GEMINI_API_KEY missing.' },
        503,
      );
    }

    const body = await readJsonBody<{ text?: string; voiceName?: string }>(request);
    const cleanText = body?.text?.trim().slice(0, 2500) || '';
    if (!cleanText) return jsonRes({ error: 'Text is required.' }, 400);

    const allowedVoices = new Set(['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr']);
    const voiceName =
      body?.voiceName && allowedVoices.has(body.voiceName) ? body.voiceName : 'Kore';

    try {
      const ttsAi = createServerGeminiClient(creds.apiKey, 'v1beta');
      const response = await ttsAi.models.generateContent({
        model: 'gemini-3.8-flash-lite-tts',
        contents: [{ role: 'user', parts: [{ text: cleanText }] }],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName } },
          },
        },
      });
      const part = response.candidates?.[0]?.content?.parts?.[0];
      const base64Audio = part?.inlineData?.data;
      const mimeType = part?.inlineData?.mimeType || 'audio/wav';
      if (!base64Audio) {
        return jsonRes({ error: 'Gemini TTS returned no audio data.' }, 502);
      }
      return jsonRes({ audioBase64: base64Audio, mimeType });
    } catch (err) {
      return jsonRes({ error: formatGeminiError(err) }, 500);
    }
  }

  if (pathname === '/api/rag/spaces' && method === 'GET') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) {
      return jsonRes({
        supportedSpaces: SUPPORTED_EMBEDDING_SPACES,
        activeSpace: DEFAULT_EMBEDDING_SPACE,
        spaces: [],
        jobs: [],
      });
    }
    const [spaces, jobs] = await Promise.all([
      isSupabaseServerConfigured(process.env)
        ? listUserEmbeddingSpaces(user.userId)
        : Promise.resolve([]),
      isSupabaseServerConfigured(process.env)
        ? listUserReindexJobs(user.userId)
        : localReindexStore.listJobs(user.userId),
    ]);
    const activeLocal = await localReindexStore.getActiveSpace(user.userId);
    return jsonRes({
      supportedSpaces: SUPPORTED_EMBEDDING_SPACES,
      activeSpace: activeLocal.space,
      spaces,
      jobs,
    });
  }

  if (pathname === '/api/rag/reindex' && method === 'POST') {
    const user = await verifySupabaseRequestUser(request);
    if (!user) {
      return jsonRes({ error: 'Authentication required for RAG re-indexing.' }, 401);
    }
    const body = await readJsonBody<{
      action?: 'start' | 'step' | 'cutover' | 'rollback';
      targetSpaceId?: string;
      jobId?: string;
      batchSize?: number;
    }>(request);

    try {
      const action = body?.action ?? 'start';
      if (action === 'start') {
        const targetSpace = resolveEmbeddingSpace(body?.targetSpaceId);
        const job = await localReindexManager.startReindexJob({
          userId: user.userId,
          targetSpace,
        });
        return jsonRes({ job }, 201);
      }
      if (!body?.jobId) {
        return jsonRes({ error: 'jobId is required.' }, 400);
      }
      if (action === 'step') {
        const currentJob = await localReindexStore.getJob(user.userId, body.jobId);
        if (!currentJob) return jsonRes({ error: 'Reindex job not found.' }, 404);
        const byok = await getUserDecryptedByokKey(user.userId, currentJob.targetSpace.provider).catch(() => null);
        const creds = resolveProviderCredentials({
          provider: currentJob.targetSpace.provider,
          byok,
        });
        const job = await localReindexManager.processBatch({
          userId: user.userId,
          jobId: body.jobId,
          batchSize: body.batchSize ?? 10,
          credentials: creds,
        });
        return jsonRes({ job });
      }
      if (action === 'cutover') {
        const job = await localReindexManager.commitCutover({
          userId: user.userId,
          jobId: body.jobId,
        });
        return jsonRes({ job });
      }
      if (action === 'rollback') {
        const job = await localReindexManager.rollback({
          userId: user.userId,
          jobId: body.jobId,
        });
        return jsonRes({ job });
      }
      return jsonRes({ error: 'Unsupported reindex action.' }, 400);
    } catch (err) {
      if (
        err instanceof EmbeddingDimensionMismatchError ||
        err instanceof EmbeddingSpaceMismatchError
      ) {
        return jsonRes({ error: err.message, code: err.code }, 409);
      }
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Reindex operation failed.' },
        400,
      );
    }
  }

  if (pathname === '/api/embeddings' && method === 'POST') {
    const user = await verifySupabaseRequestUser(request);
    const rate = embedRateLimiter.check(user?.userId || 'anon');
    if (!rate.allowed) {
      return jsonRes(
        { error: `Rate limit exceeded. Retry in ${rate.retryAfterSeconds}s.` },
        429,
        { 'Retry-After': String(rate.retryAfterSeconds) },
      );
    }

    const body = await readJsonBody<{
      text?: string;
      texts?: string[];
      spaceId?: string;
      model?: string;
    }>(request);

    let space = DEFAULT_EMBEDDING_SPACE;
    try {
      space = resolveEmbeddingSpace(body?.spaceId || body?.model);
    } catch (err) {
      return jsonRes({ error: err instanceof Error ? err.message : 'Invalid embedding space.' }, 400);
    }

    const byok = user ? await getUserDecryptedByokKey(user.userId, space.provider) : null;
    let creds;
    try {
      creds = resolveProviderCredentials({ provider: space.provider, byok });
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : `${space.provider} credentials missing.` },
        503,
      );
    }

    const inputs = Array.isArray(body?.texts)
      ? body.texts
      : body?.text
        ? [body.text]
        : [];
    if (inputs.length === 0) {
      return jsonRes({ error: 'Provide text or texts array.' }, 400);
    }

    try {
      const embedded = await generateProviderEmbeddings({
        space,
        texts: inputs,
        credentials: creds,
      });
      return jsonRes({
        provider: embedded.provider,
        model: embedded.model,
        modelVersion: embedded.modelVersion,
        dimensions: embedded.dimensions,
        spaceId: embedded.spaceId,
        embeddings: embedded.vectors,
      });
    } catch (err) {
      return jsonRes({ error: formatGeminiError(err) }, 500);
    }
  }

  if (pathname === '/api/knowledge/index' && method === 'POST') {
    const user = await verifySupabaseRequestUser(request);
    const rate = embedRateLimiter.check(user?.userId || 'anon');
    if (!rate.allowed) {
      return jsonRes(
        { error: `Rate limit exceeded. Retry in ${rate.retryAfterSeconds}s.` },
        429,
        { 'Retry-After': String(rate.retryAfterSeconds) },
      );
    }

    const body = await readJsonBody<{
      docId?: string;
      title?: string;
      source?: KnowledgeChunk['source'];
      content?: string;
      spaceId?: string;
    }>(request);
    if (!body?.content?.trim()) {
      return jsonRes({ error: 'Document content is required.' }, 400);
    }

    let space = DEFAULT_EMBEDDING_SPACE;
    try {
      space = resolveEmbeddingSpace(body?.spaceId);
    } catch (err) {
      return jsonRes({ error: err instanceof Error ? err.message : 'Invalid embedding space.' }, 400);
    }

    const byok = user ? await getUserDecryptedByokKey(user.userId, space.provider) : null;
    let creds;
    try {
      creds = resolveProviderCredentials({ provider: space.provider, byok });
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : `${space.provider} credentials missing.` },
        503,
      );
    }

    try {
      const pieces = chunkText(body.content);
      const docId = body.docId || crypto.randomUUID();
      const title = body.title?.trim() || 'Untitled Document';
      const source = body.source || 'note';
      const embedded = await generateProviderEmbeddings({
        space,
        texts: pieces,
        credentials: creds,
      });

      const chunks: KnowledgeChunk[] = pieces.map((piece, idx) => ({
        id: crypto.randomUUID(),
        userId: user?.userId || 'anonymous',
        docId,
        title,
        source,
        chunkIndex: idx,
        content: piece,
        embedding: embedded.vectors[idx] ?? [],
        spaceId: space.spaceId,
        embeddingProvider: space.provider,
        embeddingModel: space.model,
        embeddingVersion: space.modelVersion,
        embeddingDimensions: space.dimensions,
        indexVersion: space.indexVersion,
        isActive: true,
        createdAt: Date.now(),
      }));

      let providerLabel = 'local';
      if (user && isSupabaseServerConfigured(process.env)) {
        await upsertUserKnowledgeChunks(user.userId, chunks);
        providerLabel = 'supabase';
      } else {
        await localFallbackVectorStore.upsertChunks(chunks, user?.userId || 'anonymous');
        await localReindexStore.insertTargetChunks(user?.userId || 'anonymous', chunks);
        providerLabel = localFallbackVectorStore.provider;
      }

      return jsonRes({
        provider: providerLabel,
        docId,
        spaceId: space.spaceId,
        embeddingProvider: space.provider,
        embeddingModel: space.model,
        dimensions: space.dimensions,
        chunks,
      });
    } catch (err) {
      return jsonRes({ error: formatGeminiError(err) }, 500);
    }
  }

  if (pathname === '/api/knowledge/search' && method === 'POST') {
    const user = await verifySupabaseRequestUser(request);
    const body = await readJsonBody<{
      query?: string;
      topK?: number;
      minScore?: number;
      spaceId?: string;
    }>(request);
    if (!body?.query?.trim()) {
      return jsonRes({ error: 'Search query is required.' }, 400);
    }

    let space = DEFAULT_EMBEDDING_SPACE;
    try {
      space = resolveEmbeddingSpace(body?.spaceId);
    } catch (err) {
      return jsonRes({ error: err instanceof Error ? err.message : 'Invalid embedding space.' }, 400);
    }

    const byok = user ? await getUserDecryptedByokKey(user.userId, space.provider) : null;
    let creds;
    try {
      creds = resolveProviderCredentials({ provider: space.provider, byok });
    } catch (err) {
      return jsonRes(
        { error: err instanceof Error ? err.message : `${space.provider} credentials missing.` },
        503,
      );
    }

    try {
      const embedded = await generateProviderEmbeddings({
        space,
        texts: [body.query.trim()],
        credentials: creds,
      });
      const queryEmbedding = embedded.vectors[0] ?? [];

      let matches;
      let providerLabel = 'local';
      if (user && isSupabaseServerConfigured(process.env)) {
        matches = await queryUserKnowledgeChunks(
          user.userId,
          queryEmbedding,
          body.topK ?? 4,
          body.minScore ?? 0.25,
          process.env,
          {
            provider: space.provider,
            model: space.model,
            dimensions: space.dimensions,
            spaceId: space.spaceId,
          },
        );
        providerLabel = 'supabase';
      } else {
        matches = await localFallbackVectorStore.querySimilar(
          queryEmbedding,
          body.topK ?? 4,
          body.minScore ?? 0.25,
          user?.userId || 'anonymous',
          space,
        );
        providerLabel = localFallbackVectorStore.provider;
      }

      return jsonRes({
        provider: providerLabel,
        spaceId: space.spaceId,
        embeddingModel: space.model,
        dimensions: space.dimensions,
        queryEmbedding,
        matches,
      });
    } catch (err) {
      if (
        err instanceof EmbeddingDimensionMismatchError ||
        err instanceof EmbeddingSpaceMismatchError
      ) {
        return jsonRes({ error: err.message, code: err.code }, 409);
      }
      return jsonRes({ error: formatGeminiError(err) }, 500);
    }
  }

  // --------------------------------------------------------------------------
  // 11. Multi-Provider Streaming Chat Endpoint (`/api/chat/stream`)
  // --------------------------------------------------------------------------
  if (pathname === '/api/chat/stream' && method === 'POST') {
    const user = await verifySupabaseRequestUser(request);
    const rate = chatRateLimiter.check(user?.userId || 'anon');
    if (!rate.allowed) {
      return jsonRes(
        { error: `Rate limit reached. Please retry in ${rate.retryAfterSeconds}s.` },
        429,
        { 'Retry-After': String(rate.retryAfterSeconds) },
      );
    }

    const body = await readJsonBody<{
      model?: string;
      systemInstruction?: string;
      showReasoning?: boolean;
      thinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH';
      useGoogleSearch?: boolean;
      useUrlContext?: boolean;
      useTools?: boolean;
      jsonMode?: boolean;
      ragContextBlock?: string;
      githubConfig?: {
        repo?: string;
        branch?: string;
        accessMode?: GitHubPermissionLevel;
        installationId?: number;
      };
      messages?: UnifiedChatMessage[];
    }>(request);

    const messages = Array.isArray(body?.messages) ? body.messages : [];
    if (messages.length === 0) {
      return jsonRes({ error: 'Messages array is required.' }, 400);
    }

    const { model, provider } = resolveModelAndProvider(body?.model);
    const byok = user ? await getUserDecryptedByokKey(user.userId, provider) : null;

    let credentials;
    try {
      credentials = resolveProviderCredentials({ provider, byok });
    } catch (err) {
      if (err instanceof ProviderConfigurationError) {
        return jsonRes({ error: err.message, provider: err.provider }, 503);
      }
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Provider not configured.' },
        503,
      );
    }

    const githubSummaryBlock = body?.githubConfig?.repo
      ? `[Connected GitHub Repository Context]\nRepository: ${body.githubConfig.repo} (branch: ${body.githubConfig.branch || 'main'})\nPermission Mode: ${body.githubConfig.accessMode || 'read-only'}`
      : undefined;
    const systemInstruction =
      body?.systemInstruction?.trim() || DEFAULT_SYSTEM_INSTRUCTION;

    const persistUsage = (usage: TokenUsage) => {
      if (user && isSupabaseServerConfigured(process.env)) {
        void recordUserUsage(user.userId, {
          provider,
          model,
          promptTokens: usage.promptTokens,
          outputTokens: usage.outputTokens,
        }).catch(() => {});
      }
    };

    const encoder = new TextEncoder();
    const encodeSse = (payload: Record<string, unknown>) =>
      encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);

    // OpenAI-compatible providers (Groq, Cloudflare Workers AI REST, Hugging Face)
    if (provider !== 'gemini') {
      const { endpoint, headers, payload } = buildOpenAICompatibleUpstreamRequest(
        {
          model,
          provider,
          credentials,
          systemInstruction,
          messages,
          jsonMode: body?.jsonMode,
          ragContextBlock: body?.ragContextBlock,
          githubSummaryBlock,
        },
        true,
      );

      let upstream: Response;
      try {
        upstream = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: request.signal,
        });
      } catch (err) {
        return jsonRes(
          {
            error: redactSecrets(
              err instanceof Error ? err.message : `${provider} network failure.`,
              [credentials.apiKey],
            ),
          },
          502,
        );
      }

      if (!upstream.ok || !upstream.body) {
        const errText = await upstream.text().catch(() => '');
        return jsonRes(
          {
            error: redactSecrets(
              `${provider} upstream error (${upstream.status}): ${errText.slice(0, 200)}`,
              [credentials.apiKey],
            ),
          },
          upstream.status || 502,
        );
      }

      const upstreamReader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let lineBuf = '';
      let inThink = false;

      const sseStream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { value, done } = await upstreamReader.read();
            if (done) {
              controller.enqueue(encodeSse({ type: 'done' }));
              controller.close();
              return;
            }
            lineBuf += decoder.decode(value, { stream: true });
            const lines = lineBuf.split('\n');
            lineBuf = lines.pop() ?? '';

            for (const line of lines) {
              if (!line.startsWith('data:')) continue;
              const raw = line.slice(5).trim();
              if (!raw || raw === '[DONE]') continue;
              try {
                const parsed = JSON.parse(raw) as {
                  response?: string;
                  choices?: Array<{
                    delta?: { content?: string; reasoning_content?: string };
                  }>;
                  usage?: {
                    prompt_tokens?: number;
                    completion_tokens?: number;
                    total_tokens?: number;
                  };
                };

                if (parsed.usage) {
                  const pt = parsed.usage.prompt_tokens ?? 0;
                  const ot = parsed.usage.completion_tokens ?? 0;
                  const usage: TokenUsage = {
                    promptTokens: pt,
                    outputTokens: ot,
                    totalTokens: parsed.usage.total_tokens ?? pt + ot,
                  };
                  controller.enqueue(encodeSse({ type: 'usage', usage }));
                  persistUsage(usage);
                }

                const delta = parsed.choices?.[0]?.delta;
                if (delta?.reasoning_content && body?.showReasoning !== false) {
                  controller.enqueue(
                    encodeSse({ type: 'thought', text: delta.reasoning_content }),
                  );
                }

                const chunkText = delta?.content ?? parsed.response ?? '';
                if (!chunkText) continue;

                if (chunkText.includes('<think>')) {
                  inThink = true;
                  const cleaned = chunkText.replace(/<think>/g, '');
                  if (cleaned && body?.showReasoning !== false) {
                    controller.enqueue(encodeSse({ type: 'thought', text: cleaned }));
                  }
                } else if (chunkText.includes('</think>')) {
                  inThink = false;
                  const cleaned = chunkText.replace(/<\/think>/g, '');
                  if (cleaned) {
                    controller.enqueue(encodeSse({ type: 'token', text: cleaned }));
                  }
                } else if (inThink) {
                  if (body?.showReasoning !== false) {
                    controller.enqueue(encodeSse({ type: 'thought', text: chunkText }));
                  }
                } else {
                  controller.enqueue(encodeSse({ type: 'token', text: chunkText }));
                }
              } catch {
                // Skip partial SSE frame
              }
            }
          } catch (err) {
            controller.enqueue(
              encodeSse({
                type: 'error',
                error: redactSecrets(
                  err instanceof Error ? err.message : `${provider} stream error.`,
                  [credentials.apiKey],
                ),
              }),
            );
            controller.close();
          }
        },
        cancel() {
          void upstreamReader.cancel();
        },
      });

      return new Response(sseStream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          ...corsHeaders(),
        },
      });
    }

    // Google Gemini streaming via official @google/genai SDK
    const ai = createServerGeminiClient(credentials.apiKey);
    const contents = buildGeminiContents(
      messages,
      body?.ragContextBlock,
      githubSummaryBlock,
    );
    const tools: Array<Record<string, unknown>> = [];
    if (body?.useGoogleSearch) tools.push({ googleSearch: {} });
    if (body?.useUrlContext) tools.push({ urlContext: {} });
    if (body?.useTools && !body?.useGoogleSearch && !body?.useUrlContext) {
      tools.push({ functionDeclarations: AGENT_FUNCTION_DECLARATIONS });
    }

    const sseStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (payload: Record<string, unknown>) =>
          controller.enqueue(encodeSse(payload));

        try {
          const thinkingLevel = mapThinkingLevel(body?.thinkingLevel);
          const sendThinkingConfig = model !== 'gemini-3.1-flash-lite';
          const collectedSources = new Map<string, string | undefined>();
          const currentContents = [...contents];
          let rounds = 0;

          while (rounds < 3) {
            rounds += 1;
            const stream = await ai.models.generateContentStream({
              model: model as AIModelId,
              contents: currentContents,
              config: {
                systemInstruction,
                ...(sendThinkingConfig
                  ? {
                      thinkingConfig: {
                        thinkingLevel,
                        includeThoughts: body?.showReasoning !== false,
                      },
                    }
                  : {}),
                ...(tools.length > 0 ? { tools } : {}),
                ...(body?.jsonMode
                  ? { responseMimeType: 'application/json' }
                  : {}),
              },
            });

            const pendingCalls: Array<{
              name: string;
              args?: Record<string, unknown>;
            }> = [];
            let lastUsage: TokenUsage | null = null;

            for await (const chunk of stream) {
              if (request.signal.aborted) {
                controller.close();
                return;
              }

              const usageMeta = chunk.usageMetadata;
              if (usageMeta) {
                lastUsage = {
                  promptTokens: usageMeta.promptTokenCount ?? 0,
                  outputTokens: usageMeta.candidatesTokenCount ?? 0,
                  totalTokens: usageMeta.totalTokenCount ?? 0,
                };
              }

              if (Array.isArray(chunk.functionCalls) && chunk.functionCalls.length > 0) {
                for (const fc of chunk.functionCalls) {
                  if (fc.name) {
                    pendingCalls.push({
                      name: fc.name,
                      args: fc.args as Record<string, unknown> | undefined,
                    });
                  }
                }
              }

              const candidates = chunk.candidates;
              if (candidates && candidates.length > 0) {
                const candidate = candidates[0];
                const gChunks = candidate.groundingMetadata?.groundingChunks;
                if (Array.isArray(gChunks)) {
                  for (const gc of gChunks) {
                    if (gc.web?.uri && !collectedSources.has(gc.web.uri)) {
                      collectedSources.set(gc.web.uri, gc.web.title);
                    }
                  }
                }

                const parts = candidate.content?.parts ?? [];
                for (const part of parts) {
                  if (part.thought && part.text && body?.showReasoning !== false) {
                    send({ type: 'thought', text: part.text });
                  } else if (part.text && !part.thought) {
                    send({ type: 'token', text: part.text });
                  }
                }
              }
            }

            if (pendingCalls.length === 0) {
              if (lastUsage) {
                send({ type: 'usage', usage: lastUsage });
                persistUsage(lastUsage);
              }
              break;
            }

            const modelParts = pendingCalls.map((fc) => ({
              functionCall: { name: fc.name, args: fc.args ?? {} },
            }));
            const responseParts = [];

            for (const fc of pendingCalls) {
              let resultPayload: Record<string, unknown> = {};
              let summary = '';

              if (fc.name === 'get_utc_timestamp') {
                const iso = new Date().toISOString();
                resultPayload = { iso };
                summary = `UTC Timestamp: ${iso}`;
              } else if (fc.name === 'evaluate_math') {
                const expr = String(fc.args?.expression || '');
                try {
                  const value = evaluateSafeArithmetic(expr);
                  resultPayload = { expression: expr, value };
                  summary = `${expr} = ${value}`;
                } catch (mathErr) {
                  const errMsg =
                    mathErr instanceof Error ? mathErr.message : 'Invalid math';
                  resultPayload = { error: errMsg };
                  summary = `Error: ${errMsg}`;
                }
              } else if (fc.name === 'search_knowledge_base') {
                const q = String(fc.args?.query || '').trim();
                try {
                  const [qEmb] = await generateGeminiEmbeddings(ai, [q]);
                  const hits =
                    user && isSupabaseServerConfigured(process.env)
                      ? await queryUserKnowledgeChunks(user.userId, qEmb, 3, 0.2)
                      : await localFallbackVectorStore.querySimilar(
                          qEmb,
                          3,
                          0.2,
                          user?.userId || 'anonymous',
                        );
                  resultPayload = {
                    matches: hits.map((m) => ({
                      title: m.title,
                      snippet: m.content.slice(0, 500),
                      score: m.similarity,
                    })),
                  };
                  summary = `Vector search returned ${hits.length} chunk(s) for "${q}"`;
                } catch (ragErr) {
                  resultPayload = {
                    error:
                      ragErr instanceof Error ? ragErr.message : 'Search failed',
                  };
                  summary = `Knowledge search failed`;
                }
              } else if (fc.name === 'save_user_memory') {
                const memoryText = String(fc.args?.content || '').trim();
                const reason = String(fc.args?.reason || '').trim();
                try {
                  if (!user) throw new Error('Sign in to save account memories.');
                  if (!memoryText || !reason) throw new Error('Memory content and reason are required.');
                  const existing = await listUserMemories(user.userId);
                  const duplicate = existing.find((item) =>
                    item.content.toLowerCase().trim() === memoryText.toLowerCase(),
                  );
                  if (duplicate) {
                    resultPayload = { saved: false, duplicate: true, memory: duplicate };
                    summary = 'This information is already saved in memory; no duplicate was created.';
                  } else {
                    const memory = await saveUserMemory(user.userId, { content: memoryText });
                    resultPayload = { saved: true, memory: { id: memory.id, content: memory.content } };
                    summary = 'Saved a memory to the user’s account. The user can review or delete it in Settings → Memory.';
                  }
                } catch (memoryErr) {
                  const msg = memoryErr instanceof Error ? memoryErr.message : 'Memory save failed.';
                  resultPayload = { error: msg };
                  summary = `Memory was not saved: ${msg}`;
                }
              } else if (fc.name === 'fetch_github_repository') {
                const targetRepo = String(fc.args?.repo || body?.githubConfig?.repo || '');
                try {
                  const installationId = await resolveUserInstallationId(user?.userId, body?.githubConfig?.installationId);
                  const repository = await getRepositoryMetadata({ repo: targetRepo, installationId });
                  resultPayload = repository;
                  summary = `Fetched repository details for ${repository.fullName}.`;
                } catch (err) {
                  const msg = err instanceof Error ? err.message : 'Repository lookup failed.';
                  resultPayload = { error: msg };
                  summary = `Repository lookup failed: ${msg}`;
                }
              } else if (fc.name === 'search_github_code') {
                const targetRepo = String(fc.args?.repo || body?.githubConfig?.repo || '');
                const query = String(fc.args?.query || '').trim();
                try {
                  const installationId = await resolveUserInstallationId(user?.userId, body?.githubConfig?.installationId);
                  const matches = await searchRepositoryCode({ repo: targetRepo, query, installationId });
                  resultPayload = { repo: targetRepo, query, matches };
                  summary = `GitHub code search found ${matches.length} matching file(s) for "${query}".`;
                } catch (err) {
                  const msg = err instanceof Error ? err.message : 'Code search failed.';
                  resultPayload = { error: msg };
                  summary = `GitHub code search failed: ${msg}`;
                }
              } else if (fc.name === 'list_github_directory') {
                const targetRepo = String(fc.args?.repo || body?.githubConfig?.repo || '');
                const directory = String(fc.args?.path || '').replace(/^\/+|\/+$/g, '');
                const targetBranch = String(fc.args?.branch || body?.githubConfig?.branch || 'main');
                try {
                  const installationId = await resolveUserInstallationId(user?.userId, body?.githubConfig?.installationId);
                  const tree = await getRepositoryTree({ repo: targetRepo, branch: targetBranch, installationId });
                  const prefix = directory ? `${directory}/` : '';
                  const entries = tree.files.filter((item) => item.path.startsWith(prefix)).map((item) => {
                    const rest = item.path.slice(prefix.length);
                    const first = rest.split('/')[0];
                    return rest.includes('/') ? { path: prefix + first, type: 'tree' } : item;
                  });
                  const unique = Array.from(new Map(entries.map((entry) => [entry.path, entry])).values()).slice(0, 80);
                  resultPayload = { repo: targetRepo, branch: tree.branch, path: directory || '/', entries: unique };
                  summary = `Listed ${unique.length} entries in ${directory || 'repository root'}.`;
                } catch (err) {
                  const msg = err instanceof Error ? err.message : 'Directory listing failed.';
                  resultPayload = { error: msg };
                  summary = `Directory listing failed: ${msg}`;
                }
              } else if (fc.name === 'list_github_commits') {
                const targetRepo = String(fc.args?.repo || body?.githubConfig?.repo || '');
                const branch = String(fc.args?.branch || body?.githubConfig?.branch || 'main');
                try {
                  const installationId = await resolveUserInstallationId(user?.userId, body?.githubConfig?.installationId);
                  const commits = await listRepositoryCommits({ repo: targetRepo, branch, limit: Number(fc.args?.limit) || 10, installationId });
                  resultPayload = { repo: targetRepo, branch, commits };
                  summary = `Fetched ${commits.length} recent commits from ${targetRepo}@${branch}.`;
                } catch (err) {
                  const msg = err instanceof Error ? err.message : 'Commit history failed.';
                  resultPayload = { error: msg };
                  summary = `Commit history failed: ${msg}`;
                }
              } else if (fc.name === 'write_github_files') {
                try {
                  if (!user) throw new Error('Sign in before writing to GitHub.');
                  const permissionLevel = body?.githubConfig?.accessMode || 'read-only';
                  if (permissionLevel !== 'branch-commit' && permissionLevel !== 'pull-request') {
                    throw new Error('GitHub write access is not enabled. Select Branch Commit or Pull Request in Connected apps.');
                  }
                  const targetRepo = String(fc.args?.repo || body?.githubConfig?.repo || '');
                  const baseBranch = body?.githubConfig?.branch || 'main';
                  const targetBranch = String(fc.args?.targetBranch || '');
                  const commitMessage = String(fc.args?.commitMessage || 'Update files with Brilina Forge');
                  const prTitle = String(fc.args?.prTitle || commitMessage);
                  const prBody = String(fc.args?.prBody || '');
                  const files = Array.isArray(fc.args?.files) ? fc.args.files.map((file) => ({
                    path: String((file as Record<string, unknown>).path || ''),
                    operation: 'update' as const,
                    content: String((file as Record<string, unknown>).content || ''),
                  })) : [];

                  // Construct immutable deterministic proposal hash binding user/repo/branches/files
                  const proposal = createImmutableGitHubProposal({
                    taskId: `chat-${user.userId.slice(0, 8)}`,
                    userId: user.userId,
                    repo: targetRepo,
                    baseBranch,
                    targetBranch,
                    permissionLevel,
                    commitMessage,
                    prTitle,
                    prBody,
                    files,
                  });

                  const latestUserMessage = [...messages].reverse().find((message) => message.role === 'user')?.content || '';
                  const suppliedArgHash = typeof fc.args?.proposalHash === 'string' ? fc.args.proposalHash.trim() : '';
                  const approvedByHashInMessage = latestUserMessage.includes(`APPROVE_PROPOSAL:${proposal.proposalHash}`);
                  const approvedByHash = Boolean(
                    approvedByHashInMessage || (suppliedArgHash && suppliedArgHash === proposal.proposalHash && latestUserMessage.includes(proposal.proposalHash)),
                  );

                  if (!approvedByHash) {
                    const unifiedDiffs = proposal.files.map((f) => ({
                      path: f.path,
                      sha256: f.sha256,
                      unifiedDiff: f.unifiedDiff,
                    }));
                    resultPayload = {
                      approvalRequired: true,
                      proposalId: proposal.proposalId,
                      proposalHash: proposal.proposalHash,
                      repo: proposal.repo,
                      baseBranch: proposal.baseBranch,
                      targetBranch: proposal.targetBranch,
                      commitMessage: proposal.commitMessage,
                      unifiedDiffs,
                      instruction: `Show all unified diffs verbatim and ask the user to confirm by replying with: APPROVE_PROPOSAL:${proposal.proposalHash}`,
                    };
                    summary = `Prepared immutable change proposal ${proposal.proposalHash.slice(0, 12)} on ${proposal.targetBranch} awaiting user confirmation.`;
                  } else {
                    const installationId = await resolveUserInstallationId(user.userId, body?.githubConfig?.installationId);
                    if (!installationId) throw new Error('No connected GitHub App installation is available.');
                    const result = await commitFilesAndOptionalPullRequest({
                      installationId,
                      repo: proposal.repo,
                      baseBranch: proposal.baseBranch,
                      targetBranch: proposal.targetBranch,
                      commitMessage: `${proposal.commitMessage}\n\nBrilina-Proposal: ${proposal.proposalHash}`,
                      permissionLevel,
                      files: proposal.files.map((f) => ({ path: f.path, content: f.content })),
                      prTitle: proposal.prTitle,
                      prBody: proposal.prBody,
                    });
                    resultPayload = { ...result, proposalHash: proposal.proposalHash };
                    summary = result.prUrl
                      ? `Committed approved proposal (${proposal.proposalHash.slice(0, 10)}) to ${result.branch} and opened ${result.prUrl}.`
                      : `Committed approved proposal (${proposal.proposalHash.slice(0, 10)}) to ${result.branch} (${result.commitSha.slice(0, 7)}).`;
                  }
                } catch (err) {
                  const msg = err instanceof Error ? err.message : 'GitHub write failed.';
                  resultPayload = { error: msg };
                  summary = `GitHub write blocked or failed: ${msg}`;
                }
              } else if (fc.name === 'find_github_paths') {
                const targetRepo = String(fc.args?.repo || body?.githubConfig?.repo || '');
                const targetBranch = String(fc.args?.branch || body?.githubConfig?.branch || 'main');
                const query = String(fc.args?.query || '').trim().toLowerCase();
                const limit = Math.min(20, Math.max(1, Number(fc.args?.limit) || 12));
                try {
                  if (!targetRepo || !query) throw new Error('Connected repository and path query are required.');
                  const installationId = await resolveUserInstallationId(user?.userId, body?.githubConfig?.installationId);
                  const tree = await getRepositoryTree({
                    repo: targetRepo,
                    branch: targetBranch,
                    installationId,
                  });
                  const matches = tree.files
                    .filter((item) => item.type === 'blob' && item.path.toLowerCase().includes(query))
                    .slice(0, limit)
                    .map((item) => ({ path: item.path, size: item.size }));
                  resultPayload = { repo: targetRepo, branch: tree.branch, matches };
                  summary = `Found ${matches.length} matching file path(s) for "${query}" in ${targetRepo}`;
                } catch (searchErr) {
                  const msg = searchErr instanceof Error ? searchErr.message : 'GitHub path search failed';
                  resultPayload = { error: msg };
                  summary = `GitHub path search failed: ${msg}`;
                }
              } else if (fc.name === 'inspect_github_file') {
                const targetRepo = String(
                  fc.args?.repo || body?.githubConfig?.repo || '',
                );
                const targetPath = String(fc.args?.path || '');
                const targetBranch = String(
                  fc.args?.branch || body?.githubConfig?.branch || 'main',
                );
                try {
                  const installationId = await resolveUserInstallationId(
                    user?.userId,
                    body?.githubConfig?.installationId,
                  );
                  const file = await getRepositoryFile({
                    repo: targetRepo,
                    path: targetPath,
                    branch: targetBranch,
                    installationId,
                  });
                  resultPayload = {
                    repo: targetRepo,
                    path: file.path,
                    content: file.content.slice(0, 20000),
                  };
                  summary = `Read ${file.path} from ${targetRepo}@${targetBranch}`;
                } catch (ghErr) {
                  const msg = ghErr instanceof Error ? ghErr.message : 'GitHub error';
                  resultPayload = { error: msg };
                  summary = `GitHub read failed: ${msg}`;
                }
              }

              const toolPart: ToolPart = {
                id: `tool-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                title: `Tool: ${fc.name}`,
                kind:
                  fc.name === 'search_knowledge_base'
                    ? 'vector-rag'
                    : [
                        'inspect_github_file',
                        'find_github_paths',
                        'search_github_code',
                        'fetch_github_repository',
                        'list_github_directory',
                        'list_github_commits',
                        'write_github_files',
                      ].includes(fc.name)
                      ? 'github-repo'
                      : 'agent-tool',
                summary,
              };
              send({ type: 'tool', tool: toolPart });

              responseParts.push({
                functionResponse: {
                  name: fc.name,
                  response: resultPayload,
                },
              });
            }

            currentContents.push(
              { role: 'model', parts: modelParts },
              { role: 'user', parts: responseParts },
            );
          }

          if (collectedSources.size > 0) {
            const sources = Array.from(collectedSources.entries()).map(
              ([uri, title]) => ({ uri, title }),
            );
            send({ type: 'sources', sources });
          }

          send({ type: 'done' });
          controller.close();
        } catch (err) {
          send({ type: 'error', error: formatGeminiError(err) });
          controller.close();
        }
      },
    });

    return new Response(sseStream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        ...corsHeaders(),
      },
    });
  }

  return jsonRes({ error: 'Not found' }, 404);
}
