/**
 * ============================================================================
 * Brilina Forge AI — Full-Stack Express + Multi-Provider AI Server
 * ============================================================================
 * Supports:
 *   - Multi-provider AI routing: Google Gemini, Groq, Cloudflare Workers AI, Hugging Face
 *   - Native Gemini Neural TTS (`gemini-3.8-flash-lite-tts` via `v1beta`)
 *   - Gemini Agentic Tool Calling (`FunctionDeclaration` + hybrid `includeServerSideToolInvocations`)
 *   - User Auth (scrypt password hashing + HMAC-SHA256 Bearer session tokens)
 *   - Cloud Conversation Sync & Usage Logs (Neon HTTP / Supabase PostgREST / local fallback)
 *   - GitHub OAuth + Safe Repository Tree & File Inspection (Codex-style coding context)
 *   - Sliding-window rate limiting protecting free-tier API quotas
 *
 * Security rule: API keys, DB credentials, and GitHub tokens stay strictly
 * on the server (`process.env` / server-side session map).
 */
import 'dotenv/config';
import crypto from 'crypto';
import express, { type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  GoogleGenAI,
  ThinkingLevel,
  Type,
  type Content,
  type FunctionDeclaration,
  type Part,
} from '@google/genai';
import {
  createSessionToken,
  evaluateSafeArithmetic,
  hashPassword,
  parseSafeGitHubRepo,
  SlidingWindowRateLimiter,
  verifyPassword,
  verifySessionToken,
  type SessionPayload,
} from './src/lib/security';
import {
  createVectorStoreAdapter,
  resolveDbProvider,
} from './src/lib/storage/vectorAdapter';
import type {
  AIModelId,
  AIProviderId,
  Conversation,
  TokenUsage,
  ToolPart,
} from './src/lib/types';
import { chunkText, type KnowledgeChunk } from './src/lib/vectorUtils';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const DEFAULT_SYSTEM_INSTRUCTION =
  'You are Brilina Forge AI, a helpful AI assistant. Always format tables using Markdown tables. Always format JSON using code blocks.';

const MODEL_PROVIDER_MAP: Record<AIModelId, AIProviderId> = {
  'gemini-4-hydrogen': 'gemini',
  'gemini-3.1-flash-lite': 'gemini',
  'llama-3.3-70b-versatile': 'groq',
  'deepseek-r1-distill-llama-70b': 'groq',
  'qwen-qwq-32b': 'groq',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast': 'cloudflare',
  '@cf/qwen/qwen2.5-coder-32b-instruct': 'cloudflare',
  'meta-llama/Llama-3.3-70B-Instruct': 'huggingface',
  'Qwen/Qwen2.5-Coder-32B-Instruct': 'huggingface',
};

interface ClientAttachment {
  name: string;
  mimeType: string;
  kind: 'file' | 'image' | 'drive' | 'github';
  dataUrl?: string;
  textContent?: string;
}

interface ClientMessage {
  role: 'user' | 'assistant';
  content: string;
  attachments?: ClientAttachment[];
}

interface ChatStreamBody {
  model?: string;
  provider?: AIProviderId;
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
    accessMode?: 'read-only' | 'patch-pr';
  };
  messages?: ClientMessage[];
}

// Module-scope adapter singleton (critical so InMemoryVectorAdapter retains data in preview)
const storeAdapter = createVectorStoreAdapter(process.env);

// Rate limiters protecting free-tier API quotas
const chatRateLimiter = new SlidingWindowRateLimiter(30, 60_000);
const embedRateLimiter = new SlidingWindowRateLimiter(60, 60_000);

// Server-side GitHub OAuth session map (never exposed to browser JS)
const githubTokensByKey = new Map<
  string,
  { accessToken: string; username: string; updatedAt: number }
>();
const pendingOAuthStates = new Map<
  string,
  { sessionKey: string; createdAt: number }
>();

// Module-scope Gemini TTS client configured for v1beta per gemini-api guidelines
let cachedTtsKey: string | null = null;
let cachedTtsClient: GoogleGenAI | null = null;

function getGeminiApiKey(): string | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (
    !apiKey ||
    apiKey === 'MY_GEMINI_API_KEY' ||
    apiKey === 'YOUR_GEMINI_API_KEY'
  ) {
    return null;
  }
  return apiKey;
}

function getGenAIClient(): GoogleGenAI | null {
  const apiKey = getGeminiApiKey();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function getTtsClient(): GoogleGenAI | null {
  const apiKey = getGeminiApiKey();
  if (!apiKey) return null;
  if (cachedTtsClient && cachedTtsKey === apiKey) {
    return cachedTtsClient;
  }
  cachedTtsKey = apiKey;
  cachedTtsClient = new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  return cachedTtsClient;
}

function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function getAuthSession(req: Request): SessionPayload | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  return verifySessionToken(token);
}

function resolveGitHubSessionKey(req: Request): string {
  const user = getAuthSession(req);
  if (user) return `user:${user.userId}`;
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.bf_gh_sid) return `sid:${cookies.bf_gh_sid}`;
  return '';
}

function getGitHubTokenForReq(req: Request): string | undefined {
  const user = getAuthSession(req);
  if (user) {
    const byUser = githubTokensByKey.get(`user:${user.userId}`);
    if (byUser) return byUser.accessToken;
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.bf_gh_sid) {
    const bySid = githubTokensByKey.get(`sid:${cookies.bf_gh_sid}`);
    if (bySid) return bySid.accessToken;
  }
  return undefined;
}

function getProviderReadiness(): Record<AIProviderId, boolean> {
  return {
    gemini: Boolean(getGeminiApiKey()),
    groq: Boolean(process.env.GROQ_API_KEY?.trim()),
    huggingface: Boolean(process.env.HF_TOKEN?.trim()),
    cloudflare: Boolean(
      process.env.CLOUDFLARE_ACCOUNT_ID?.trim() &&
        process.env.CLOUDFLARE_API_TOKEN?.trim(),
    ),
  };
}

function mapThinkingLevel(level?: string): ThinkingLevel {
  switch (level) {
    case 'LOW':
      return ThinkingLevel.LOW;
    case 'MEDIUM':
      return ThinkingLevel.MEDIUM;
    case 'XHIGH':
      return ThinkingLevel.XHIGH;
    case 'HIGH':
    default:
      return ThinkingLevel.HIGH;
  }
}

function formatMessageWithAttachments(msg: ClientMessage): string {
  const parts: string[] = [];
  if (msg.attachments && msg.attachments.length > 0) {
    for (const att of msg.attachments) {
      if (att.textContent) {
        const label =
          att.kind === 'drive'
            ? 'Drive Document'
            : att.kind === 'github'
              ? 'GitHub File'
              : 'File';
        parts.push(
          `[Attached ${label}: ${att.name}]\n\`\`\`\n${att.textContent.slice(0, 40000)}\n\`\`\``,
        );
      } else {
        parts.push(`[Attached ${att.kind}: ${att.name} (${att.mimeType})]`);
      }
    }
  }
  if (msg.content?.trim()) {
    parts.push(msg.content);
  }
  return parts.join('\n\n');
}

function buildGeminiContents(
  messages: ClientMessage[],
  ragContextBlock?: string,
  githubSummaryBlock?: string,
): Content[] {
  const contents: Content[] = [];

  messages.forEach((msg, idx) => {
    const parts: Part[] = [];
    const textChunks: string[] = [];
    const isLastUser =
      msg.role === 'user' && idx === messages.length - 1;

    if (isLastUser && githubSummaryBlock && githubSummaryBlock.trim()) {
      textChunks.push(githubSummaryBlock.trim());
    }
    if (isLastUser && ragContextBlock && ragContextBlock.trim()) {
      textChunks.push(ragContextBlock.trim());
    }

    if (msg.attachments && msg.attachments.length > 0) {
      for (const att of msg.attachments) {
        if (att.kind === 'image' && att.dataUrl) {
          const match = /^data:([^;]+);base64,(.+)$/.exec(att.dataUrl);
          if (match) {
            parts.push({
              inlineData: {
                mimeType: match[1] || att.mimeType || 'image/png',
                data: match[2],
              },
            });
          }
        } else if (att.textContent) {
          const label =
            att.kind === 'drive'
              ? 'Drive Document'
              : att.kind === 'github'
                ? 'GitHub File'
                : 'File';
          textChunks.push(
            `[Attached ${label}: ${att.name}]\n\`\`\`\n${att.textContent.slice(0, 40000)}\n\`\`\``,
          );
        } else if (att.dataUrl && att.mimeType === 'application/pdf') {
          const match = /^data:([^;]+);base64,(.+)$/.exec(att.dataUrl);
          if (match) {
            parts.push({
              inlineData: {
                mimeType: 'application/pdf',
                data: match[2],
              },
            });
          }
        } else {
          textChunks.push(`[Attached file: ${att.name} (${att.mimeType})]`);
        }
      }
    }

    if (msg.content && msg.content.trim()) {
      textChunks.push(msg.content);
    }

    if (textChunks.length > 0) {
      parts.push({ text: textChunks.join('\n\n') });
    }

    if (parts.length > 0) {
      contents.push({
        role: msg.role === 'assistant' ? 'model' : 'user',
        parts,
      });
    }
  });

  return contents;
}

function buildOpenAIMessages(
  messages: ClientMessage[],
  systemInstruction: string,
  ragContextBlock?: string,
  githubSummaryBlock?: string,
): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  const out: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: systemInstruction },
  ];

  messages.forEach((msg, idx) => {
    const isLastUser = msg.role === 'user' && idx === messages.length - 1;
    const segments: string[] = [];
    if (isLastUser && githubSummaryBlock?.trim()) {
      segments.push(githubSummaryBlock.trim());
    }
    if (isLastUser && ragContextBlock?.trim()) {
      segments.push(ragContextBlock.trim());
    }
    const bodyText = formatMessageWithAttachments(msg);
    if (bodyText) segments.push(bodyText);
    if (segments.length > 0) {
      out.push({
        role: msg.role,
        content: segments.join('\n\n'),
      });
    }
  });

  return out;
}

function formatGeminiError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('API_KEY_INVALID') || raw.includes('400')) {
    return 'Invalid request or API key. Check GEMINI_API_KEY in Settings > Secrets.';
  }
  if (raw.includes('PERMISSION_DENIED') || raw.includes('403')) {
    return 'Permission denied by Gemini API. Check your GEMINI_API_KEY in Settings > Secrets.';
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
    return 'Rate limit or quota reached for this Gemini model. Wait a moment or switch to gemini-3.1-flash-lite.';
  }
  if (raw.includes('NOT_FOUND') || raw.includes('404')) {
    return 'Selected model was not found. Switch to gemini-4-hydrogen.';
  }
  return raw || 'An error occurred while streaming from Gemini.';
}

function validateSafeGitHubFilePath(filePath: string): string | null {
  const trimmed = filePath.trim().replace(/^\/+/, '');
  if (!trimmed || trimmed.length > 300) return null;
  if (trimmed.includes('..') || trimmed.includes('\0') || trimmed.includes('\\')) {
    return null;
  }
  if (!/^[A-Za-z0-9_.\-/+@]+$/.test(trimmed)) return null;
  return trimmed;
}

function validateSafeBranch(branch?: string): string {
  const b = (branch || 'main').trim();
  if (!b || b.length > 100 || !/^[A-Za-z0-9_.\-/]+$/.test(b) || b.includes('..')) {
    return 'main';
  }
  return b;
}

async function fetchGitHubFileFromApi(
  repoInput: string,
  pathInput: string,
  branchInput?: string,
  githubToken?: string,
): Promise<{ path: string; content: string; size: number }> {
  const parsedRepo = parseSafeGitHubRepo(repoInput);
  if (!parsedRepo) {
    throw new Error('Invalid GitHub repository format. Use owner/repo.');
  }
  const safePath = validateSafeGitHubFilePath(pathInput);
  if (!safePath) {
    throw new Error('Invalid repository file path.');
  }
  const safeBranch = validateSafeBranch(branchInput);

  const encodedPath = safePath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');

  const url = `https://api.github.com/repos/${encodeURIComponent(parsedRepo.owner)}/${encodeURIComponent(parsedRepo.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(safeBranch)}`;

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'Brilina-Forge-AI',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }

  const ghRes = await fetch(url, { headers });
  if (!ghRes.ok) {
    const errText = await ghRes.text().catch(() => '');
    throw new Error(`GitHub API error (${ghRes.status}): ${errText.slice(0, 180)}`);
  }

  const data = (await ghRes.json()) as {
    type?: string;
    size?: number;
    encoding?: string;
    content?: string;
    path?: string;
  };

  if (data.type !== 'file' || !data.content) {
    throw new Error('Requested GitHub path is not a readable text file.');
  }

  const decoded =
    data.encoding === 'base64'
      ? Buffer.from(data.content.replace(/\n/g, ''), 'base64').toString('utf8')
      : data.content;

  return {
    path: data.path || safePath,
    content: decoded.slice(0, 120_000),
    size: data.size ?? decoded.length,
  };
}

async function generateVectorEmbeddings(
  ai: GoogleGenAI,
  texts: string[],
): Promise<number[][]> {
  const vectors: number[][] = [];
  for (const text of texts) {
    const result = await ai.models.embedContent({
      model: 'gemini-embedding-2',
      contents: text,
      config: {
        outputDimensionality: 768,
      },
    });
    vectors.push(result.embeddings?.[0]?.values ?? []);
  }
  return vectors;
}

const AGENT_FUNCTION_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'get_utc_timestamp',
    description: 'Get the current UTC date and ISO timestamp.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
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
    name: 'inspect_github_file',
    description:
      'Read a source file from the connected GitHub repository (or a specified public owner/repo) to ground coding answers.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        repo: {
          type: Type.STRING,
          description: 'GitHub repository in owner/repo format. Optional if already connected.',
        },
        path: {
          type: Type.STRING,
          description: 'Relative path inside the repository, e.g. src/App.tsx or package.json.',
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

async function startServer() {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '25mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      app: 'Brilina Forge AI',
      dbProvider: resolveDbProvider(process.env),
      githubOauthConfigured: Boolean(
        process.env.GITHUB_CLIENT_ID?.trim() &&
          process.env.GITHUB_CLIENT_SECRET?.trim(),
      ),
      providers: getProviderReadiness(),
    });
  });

  // --------------------------------------------------------------------------
  // Authentication & User Session Routes
  // --------------------------------------------------------------------------
  app.post('/api/auth/register', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as {
        email?: string;
        password?: string;
        displayName?: string;
      };
      const email = body.email?.trim().toLowerCase() || '';
      const password = body.password || '';
      const displayName = body.displayName?.trim() || email.split('@')[0] || 'Builder';

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        res.status(400).json({ error: 'Enter a valid email address.' });
        return;
      }
      if (password.length < 8) {
        res.status(400).json({ error: 'Password must be at least 8 characters.' });
        return;
      }

      const existing = await storeAdapter.findUserByEmail(email);
      if (existing) {
        res.status(409).json({ error: 'An account with this email already exists.' });
        return;
      }

      const userRecord = await storeAdapter.createUser({
        id: crypto.randomUUID(),
        email,
        displayName,
        passwordHash: hashPassword(password),
        createdAt: Date.now(),
      });

      const user = {
        userId: userRecord.id,
        email: userRecord.email,
        displayName: userRecord.displayName,
      };
      const token = createSessionToken(user);
      res.status(201).json({ token, user });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to register user.',
      });
    }
  });

  app.post('/api/auth/login', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as { email?: string; password?: string };
      const email = body.email?.trim().toLowerCase() || '';
      const password = body.password || '';

      if (!email || !password) {
        res.status(400).json({ error: 'Email and password are required.' });
        return;
      }

      const existing = await storeAdapter.findUserByEmail(email);
      if (!existing || !verifyPassword(password, existing.passwordHash)) {
        res.status(401).json({ error: 'Invalid email or password.' });
        return;
      }

      const user = {
        userId: existing.id,
        email: existing.email,
        displayName: existing.displayName,
      };
      const token = createSessionToken(user);
      res.json({ token, user });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Login failed.',
      });
    }
  });

  app.get('/api/auth/me', (req: Request, res: Response) => {
    const session = getAuthSession(req);
    if (!session) {
      res.status(401).json({ error: 'Not authenticated.' });
      return;
    }
    res.json({
      user: {
        userId: session.userId,
        email: session.email,
        displayName: session.displayName,
      },
    });
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    const key = resolveGitHubSessionKey(req);
    if (key) {
      githubTokensByKey.delete(key);
    }
    res.clearCookie('bf_gh_sid', { path: '/' });
    res.json({ ok: true });
  });

  // --------------------------------------------------------------------------
  // Cloud Conversation Sync Routes (Protected by Bearer Auth)
  // --------------------------------------------------------------------------
  app.get('/api/conversations', async (req: Request, res: Response) => {
    const session = getAuthSession(req);
    if (!session) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    try {
      const conversations = await storeAdapter.listConversations(session.userId);
      res.json({ conversations });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load conversations.',
      });
    }
  });

  app.put('/api/conversations', async (req: Request, res: Response) => {
    const session = getAuthSession(req);
    if (!session) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const body = (req.body || {}) as { conversation?: Conversation };
    if (!body.conversation?.id) {
      res.status(400).json({ error: 'Conversation payload with id is required.' });
      return;
    }
    try {
      await storeAdapter.upsertConversation(session.userId, body.conversation);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to sync conversation.',
      });
    }
  });

  app.delete('/api/conversations/:id', async (req: Request, res: Response) => {
    const session = getAuthSession(req);
    if (!session) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    try {
      await storeAdapter.deleteConversation(session.userId, String(req.params.id));
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to delete conversation.',
      });
    }
  });

  // --------------------------------------------------------------------------
  // GitHub OAuth & Repository Context Routes
  // --------------------------------------------------------------------------
  app.get('/api/auth/github/url', (req: Request, res: Response) => {
    const clientId = process.env.GITHUB_CLIENT_ID?.trim();
    if (!clientId) {
      res.status(400).json({
        error:
          'GITHUB_CLIENT_ID is not configured in server secrets. You can connect any public repository directly below with owner/repo.',
      });
      return;
    }

    const appOrigin = (
      process.env.APP_URL?.trim() || `${req.protocol}://${req.get('host')}`
    ).replace(/\/+$/, '');
    const redirectUri = `${appOrigin}/auth/github/callback`;
    const user = getAuthSession(req);
    const sid = crypto.randomBytes(16).toString('hex');
    const sessionKey = user ? `user:${user.userId}` : `sid:${sid}`;
    const state = crypto.randomBytes(24).toString('hex');

    pendingOAuthStates.set(state, { sessionKey, createdAt: Date.now() });

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: 'repo read:user',
      state,
    });

    res.json({
      url: `https://github.com/login/oauth/authorize?${params.toString()}`,
    });
  });

  app.get(
    ['/auth/github/callback', '/auth/github/callback/'],
    async (req: Request, res: Response) => {
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const state = typeof req.query.state === 'string' ? req.query.state : '';

      const pending = pendingOAuthStates.get(state);
      pendingOAuthStates.delete(state);

      if (!code || !pending || Date.now() - pending.createdAt > 10 * 60_000) {
        res
          .status(400)
          .send('<html><body><p>Invalid or expired GitHub OAuth state.</p></body></html>');
        return;
      }

      const clientId = process.env.GITHUB_CLIENT_ID?.trim();
      const clientSecret = process.env.GITHUB_CLIENT_SECRET?.trim();
      if (!clientId || !clientSecret) {
        res
          .status(500)
          .send('<html><body><p>GitHub OAuth server secrets are missing.</p></body></html>');
        return;
      }

      try {
        const tokenRes = await fetch(
          'https://github.com/login/oauth/access_token',
          {
            method: 'POST',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              client_id: clientId,
              client_secret: clientSecret,
              code,
            }),
          },
        );
        const tokenData = (await tokenRes.json()) as {
          access_token?: string;
          error_description?: string;
        };
        if (!tokenData.access_token) {
          throw new Error(
            tokenData.error_description || 'GitHub did not return an access token.',
          );
        }

        const userRes = await fetch('https://api.github.com/user', {
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${tokenData.access_token}`,
            'User-Agent': 'Brilina-Forge-AI',
          },
        });
        const ghUser = (await userRes.json()) as { login?: string };
        const username = ghUser.login || 'github-user';

        githubTokensByKey.set(pending.sessionKey, {
          accessToken: tokenData.access_token,
          username,
          updatedAt: Date.now(),
        });

        if (pending.sessionKey.startsWith('sid:')) {
          const sidValue = pending.sessionKey.slice(4);
          const isHttps =
            req.secure || req.headers['x-forwarded-proto'] === 'https';
          res.cookie('bf_gh_sid', sidValue, {
            httpOnly: true,
            path: '/',
            maxAge: 7 * 24 * 60 * 60 * 1000,
            sameSite: isHttps ? 'none' : 'lax',
            secure: isHttps,
          });
        }

        const safePayload = JSON.stringify({
          type: 'GITHUB_OAUTH_SUCCESS',
          username,
        });
        res.send(`<!doctype html>
<html>
  <body style="background:#000;color:#fff;font-family:sans-serif;padding:24px;">
    <p>GitHub connected. Returning to Brilina Forge AI...</p>
    <script>
      if (window.opener) {
        window.opener.postMessage(${safePayload}, '*');
      }
      window.close();
    </script>
  </body>
</html>`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'OAuth exchange failed.';
        res
          .status(500)
          .send(`<html><body><p>GitHub OAuth failed: ${msg.replace(/[<>&]/g, '')}</p></body></html>`);
      }
    },
  );

  app.get('/api/github/tree', async (req: Request, res: Response) => {
    const repoInput = typeof req.query.repo === 'string' ? req.query.repo : '';
    const parsedRepo = parseSafeGitHubRepo(repoInput);
    if (!parsedRepo) {
      res.status(400).json({ error: 'Invalid repo format. Use owner/repo.' });
      return;
    }

    const token = getGitHubTokenForReq(req);
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Brilina-Forge-AI',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    try {
      const repoRes = await fetch(
        `https://api.github.com/repos/${encodeURIComponent(parsedRepo.owner)}/${encodeURIComponent(parsedRepo.repo)}`,
        { headers },
      );
      if (!repoRes.ok) {
        const errText = await repoRes.text().catch(() => '');
        res.status(repoRes.status).json({
          error:
            repoRes.status === 404
              ? `Repository ${parsedRepo.owner}/${parsedRepo.repo} not found or private (connect GitHub OAuth for private repos).`
              : `GitHub API error (${repoRes.status}): ${errText.slice(0, 140)}`,
        });
        return;
      }

      const repoMeta = (await repoRes.json()) as { default_branch?: string };
      const defaultBranch = repoMeta.default_branch || 'main';
      const targetBranch =
        typeof req.query.branch === 'string' && req.query.branch.trim()
          ? validateSafeBranch(req.query.branch)
          : defaultBranch;

      let activeBranch = targetBranch;
      let treeRes = await fetch(
        `https://api.github.com/repos/${encodeURIComponent(parsedRepo.owner)}/${encodeURIComponent(parsedRepo.repo)}/git/trees/${encodeURIComponent(activeBranch)}?recursive=1`,
        { headers },
      );
      if (treeRes.status === 404 && activeBranch !== defaultBranch) {
        activeBranch = defaultBranch;
        treeRes = await fetch(
          `https://api.github.com/repos/${encodeURIComponent(parsedRepo.owner)}/${encodeURIComponent(parsedRepo.repo)}/git/trees/${encodeURIComponent(activeBranch)}?recursive=1`,
          { headers },
        );
      }
      if (!treeRes.ok) {
        res.status(treeRes.status).json({
          error: `Could not read branch "${activeBranch}" tree (${treeRes.status}).`,
        });
        return;
      }

      const treeData = (await treeRes.json()) as {
        tree?: Array<{ path?: string; type?: string; size?: number }>;
      };

      const files = (treeData.tree ?? [])
        .filter(
          (item): item is { path: string; type: 'blob' | 'tree'; size?: number } =>
            Boolean(item.path) &&
            item.type === 'blob' &&
            !item.path!.startsWith('.git/') &&
            !item.path!.includes('node_modules/'),
        )
        .slice(0, 250);

      res.json({
        repo: `${parsedRepo.owner}/${parsedRepo.repo}`,
        branch: activeBranch,
        defaultBranch,
        files,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'GitHub request failed.',
      });
    }
  });

  app.post('/api/github/file', async (req: Request, res: Response) => {
    const body = (req.body || {}) as {
      repo?: string;
      path?: string;
      branch?: string;
    };
    try {
      const fileData = await fetchGitHubFileFromApi(
        body.repo || '',
        body.path || '',
        body.branch,
        getGitHubTokenForReq(req),
      );
      res.json(fileData);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to load GitHub file.',
      });
    }
  });

  // --------------------------------------------------------------------------
  // Gemini Native Neural TTS Endpoint (v1beta `gemini-3.8-flash-lite-tts`)
  // --------------------------------------------------------------------------
  app.post('/api/tts', async (req: Request, res: Response) => {
    const ttsAi = getTtsClient();
    if (!ttsAi) {
      res.status(500).json({
        error: 'GEMINI_API_KEY is not configured in Settings > Secrets.',
      });
      return;
    }

    const body = (req.body || {}) as { text?: string; voiceName?: string };
    const cleanText = body.text?.trim().slice(0, 2500) || '';
    if (!cleanText) {
      res.status(400).json({ error: 'Text is required for speech synthesis.' });
      return;
    }

    const allowedVoices = new Set(['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr']);
    const voiceName =
      body.voiceName && allowedVoices.has(body.voiceName)
        ? body.voiceName
        : 'Kore';

    try {
      const response = await ttsAi.models.generateContent({
        model: 'gemini-3.8-flash-lite-tts',
        contents: [
          {
            role: 'user',
            parts: [{ text: cleanText }],
          },
        ],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName },
            },
          },
        },
      });

      const part = response.candidates?.[0]?.content?.parts?.[0];
      const base64Audio = part?.inlineData?.data;
      const mimeType = part?.inlineData?.mimeType || 'audio/wav';

      if (!base64Audio) {
        res.status(502).json({ error: 'Gemini TTS returned no audio data.' });
        return;
      }

      res.json({ audioBase64: base64Audio, mimeType });
    } catch (err) {
      console.error('Gemini TTS error:', err);
      res.status(500).json({ error: formatGeminiError(err) });
    }
  });

  // --------------------------------------------------------------------------
  // Embeddings & Vector Knowledge Search
  // --------------------------------------------------------------------------
  app.post('/api/embeddings', async (req: Request, res: Response) => {
    const session = getAuthSession(req);
    const rateCheck = embedRateLimiter.check(session?.userId || req.ip || 'anon');
    if (!rateCheck.allowed) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterSeconds));
      res.status(429).json({
        error: `Rate limit exceeded. Retry in ${rateCheck.retryAfterSeconds}s.`,
      });
      return;
    }

    const ai = getGenAIClient();
    if (!ai) {
      res.status(500).json({
        error: 'GEMINI_API_KEY is not configured in Settings > Secrets.',
      });
      return;
    }

    const body = (req.body || {}) as { text?: string; texts?: string[] };
    const inputs = Array.isArray(body.texts)
      ? body.texts
      : body.text
        ? [body.text]
        : [];

    if (inputs.length === 0) {
      res.status(400).json({ error: 'Provide text or texts array.' });
      return;
    }

    try {
      const embeddings = await generateVectorEmbeddings(ai, inputs);
      res.json({
        model: 'gemini-embedding-2',
        dimensions: 768,
        embeddings,
      });
    } catch (err) {
      console.error('Embedding error:', err);
      res.status(500).json({ error: formatGeminiError(err) });
    }
  });

  app.post('/api/knowledge/index', async (req: Request, res: Response) => {
    const session = getAuthSession(req);
    const rateCheck = embedRateLimiter.check(session?.userId || req.ip || 'anon');
    if (!rateCheck.allowed) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterSeconds));
      res.status(429).json({
        error: `Rate limit exceeded. Retry in ${rateCheck.retryAfterSeconds}s.`,
      });
      return;
    }

    const ai = getGenAIClient();
    if (!ai) {
      res.status(500).json({
        error: 'GEMINI_API_KEY is not configured in Settings > Secrets.',
      });
      return;
    }

    const body = (req.body || {}) as {
      docId?: string;
      title?: string;
      source?: KnowledgeChunk['source'];
      content?: string;
    };

    if (!body.content?.trim()) {
      res.status(400).json({ error: 'Document content is required.' });
      return;
    }

    try {
      const pieces = chunkText(body.content);
      const docId = body.docId || crypto.randomUUID();
      const title = body.title?.trim() || 'Untitled Document';
      const source = body.source || 'note';
      const embeddings = await generateVectorEmbeddings(ai, pieces);

      const chunks: KnowledgeChunk[] = pieces.map((piece, idx) => ({
        id: crypto.randomUUID(),
        docId,
        title,
        source,
        chunkIndex: idx,
        content: piece,
        embedding: embeddings[idx] ?? [],
        createdAt: Date.now(),
      }));

      await storeAdapter.upsertChunks(chunks, session?.userId || 'anonymous');

      res.json({
        provider: storeAdapter.provider,
        docId,
        chunks,
      });
    } catch (err) {
      console.error('Knowledge indexing error:', err);
      res.status(500).json({ error: formatGeminiError(err) });
    }
  });

  app.post('/api/knowledge/search', async (req: Request, res: Response) => {
    const session = getAuthSession(req);
    const ai = getGenAIClient();
    if (!ai) {
      res.status(500).json({
        error: 'GEMINI_API_KEY is not configured in Settings > Secrets.',
      });
      return;
    }

    const body = (req.body || {}) as {
      query?: string;
      topK?: number;
      minScore?: number;
    };

    if (!body.query?.trim()) {
      res.status(400).json({ error: 'Search query is required.' });
      return;
    }

    try {
      const [queryEmbedding] = await generateVectorEmbeddings(ai, [
        body.query.trim(),
      ]);
      const matches = await storeAdapter.querySimilar(
        queryEmbedding,
        body.topK ?? 4,
        body.minScore ?? 0.25,
        session?.userId || 'anonymous',
      );

      res.json({
        provider: storeAdapter.provider,
        queryEmbedding,
        matches,
      });
    } catch (err) {
      console.error('Vector search error:', err);
      res.status(500).json({ error: formatGeminiError(err) });
    }
  });

  // --------------------------------------------------------------------------
  // Multi-Provider Streaming Chat Endpoint (Gemini / Groq / Cloudflare / HF)
  // --------------------------------------------------------------------------
  app.post('/api/chat/stream', async (req: Request, res: Response) => {
    const session = getAuthSession(req);
    const rateCheck = chatRateLimiter.check(session?.userId || req.ip || 'anon');
    if (!rateCheck.allowed) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterSeconds));
      res.status(429).json({
        error: `Rate limit reached. Please retry in ${rateCheck.retryAfterSeconds}s.`,
      });
      return;
    }

    const body = (req.body || {}) as ChatStreamBody;
    const requestedModel = (body.model || 'gemini-4-hydrogen') as AIModelId;
    const model: AIModelId = MODEL_PROVIDER_MAP[requestedModel]
      ? requestedModel
      : 'gemini-4-hydrogen';
    const provider: AIProviderId = MODEL_PROVIDER_MAP[model];

    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (messages.length === 0) {
      res.status(400).json({ error: 'Messages array is required.' });
      return;
    }

    const githubSummaryBlock = body.githubConfig?.repo
      ? `[Connected GitHub Repository Context]\nRepository: ${body.githubConfig.repo} (branch: ${body.githubConfig.branch || 'main'})\nCoding Mode: ${body.githubConfig.accessMode === 'patch-pr' ? 'Patch / Unified Diff & PR Review Mode (output minimal diffs & clear file paths)' : 'Read-Only Context & Explanation Mode'}`
      : undefined;

    const systemInstruction =
      body.systemInstruction?.trim() || DEFAULT_SYSTEM_INSTRUCTION;

    // Pre-flight provider secret checks before switching to SSE headers
    let openAiEndpoint = '';
    let openAiHeaders: Record<string, string> = {};
    let openAiPayload: Record<string, unknown> = {};

    if (provider === 'gemini') {
      if (!getGenAIClient()) {
        res.status(500).json({
          error:
            'GEMINI_API_KEY is not configured. Open Settings > Secrets in AI Studio and add your GEMINI_API_KEY.',
        });
        return;
      }
    } else if (provider === 'groq') {
      const groqKey = process.env.GROQ_API_KEY?.trim();
      if (!groqKey) {
        res.status(503).json({
          error:
            'GROQ_API_KEY is not configured in Settings > Secrets. Add GROQ_API_KEY or switch to a Google Gemini model.',
        });
        return;
      }
      openAiEndpoint = 'https://api.groq.com/openai/v1/chat/completions';
      openAiHeaders = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${groqKey}`,
      };
      openAiPayload = {
        model,
        stream: true,
        stream_options: { include_usage: true },
        messages: buildOpenAIMessages(
          messages,
          systemInstruction,
          body.ragContextBlock,
          githubSummaryBlock,
        ),
      };
    } else if (provider === 'huggingface') {
      const hfToken = process.env.HF_TOKEN?.trim();
      if (!hfToken) {
        res.status(503).json({
          error:
            'HF_TOKEN is not configured in Settings > Secrets. Add HF_TOKEN or switch to a Google Gemini model.',
        });
        return;
      }
      openAiEndpoint = 'https://router.huggingface.co/v1/chat/completions';
      openAiHeaders = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hfToken}`,
      };
      openAiPayload = {
        model,
        stream: true,
        stream_options: { include_usage: true },
        messages: buildOpenAIMessages(
          messages,
          systemInstruction,
          body.ragContextBlock,
          githubSummaryBlock,
        ),
      };
    } else if (provider === 'cloudflare') {
      const cfAccount = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
      const cfToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
      if (!cfAccount || !cfToken) {
        res.status(503).json({
          error:
            'CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are not configured in Settings > Secrets (or deploy via Cloudflare Workers [ai] binding).',
        });
        return;
      }
      openAiEndpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfAccount)}/ai/run/${model}`;
      openAiHeaders = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfToken}`,
      };
      openAiPayload = {
        stream: true,
        messages: buildOpenAIMessages(
          messages,
          systemInstruction,
          body.ragContextBlock,
          githubSummaryBlock,
        ),
      };
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let clientClosed = false;
    res.on('close', () => {
      if (!res.writableFinished) {
        clientClosed = true;
      }
    });

    const sendEvent = (payload: Record<string, unknown>) => {
      if (clientClosed || res.writableEnded) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    const recordUsage = (usage: TokenUsage) => {
      sendEvent({ type: 'usage', usage });
      void storeAdapter
        .logUsage({
          userId: session?.userId || 'anonymous',
          provider,
          model,
          promptTokens: usage.promptTokens,
          outputTokens: usage.outputTokens,
        })
        .catch(() => {
          // Non-fatal usage logging error
        });
    };

    // ------------------------------------------------------------------------
    // Route 1: OpenAI-Compatible SSE Proxy (Groq / Hugging Face / Cloudflare)
    // ------------------------------------------------------------------------
    if (provider !== 'gemini') {
      try {
        const upstream = await fetch(openAiEndpoint, {
          method: 'POST',
          headers: openAiHeaders,
          body: JSON.stringify(openAiPayload),
        });

        if (!upstream.ok || !upstream.body) {
          const errText = await upstream.text().catch(() => '');
          sendEvent({
            type: 'error',
            error: `${provider} upstream error (${upstream.status}): ${errText.slice(0, 200)}`,
          });
          if (!res.writableEnded) res.end();
          return;
        }

        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let inThinkBlock = false;
        let lastUsage: TokenUsage | null = null;

        while (true) {
          const { value, done } = await reader.read();
          if (done || clientClosed) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;

            try {
              const parsed = JSON.parse(payload) as {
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
                lastUsage = {
                  promptTokens: pt,
                  outputTokens: ot,
                  totalTokens: parsed.usage.total_tokens ?? pt + ot,
                };
              }

              const delta = parsed.choices?.[0]?.delta;
              if (delta?.reasoning_content && body.showReasoning !== false) {
                sendEvent({ type: 'thought', text: delta.reasoning_content });
              }

              const chunkText = delta?.content ?? parsed.response ?? '';
              if (chunkText) {
                if (chunkText.includes('<think>')) {
                  inThinkBlock = true;
                  const cleaned = chunkText.replace(/<think>/g, '');
                  if (cleaned && body.showReasoning !== false) {
                    sendEvent({ type: 'thought', text: cleaned });
                  }
                } else if (chunkText.includes('</think>')) {
                  inThinkBlock = false;
                  const cleaned = chunkText.replace(/<\/think>/g, '');
                  if (cleaned) sendEvent({ type: 'token', text: cleaned });
                } else if (inThinkBlock) {
                  if (body.showReasoning !== false) {
                    sendEvent({ type: 'thought', text: chunkText });
                  }
                } else {
                  sendEvent({ type: 'token', text: chunkText });
                }
              }
            } catch {
              // Skip incomplete SSE line
            }
          }
        }

        if (!clientClosed) {
          if (lastUsage) recordUsage(lastUsage);
          sendEvent({ type: 'done' });
          res.end();
        }
      } catch (err) {
        sendEvent({
          type: 'error',
          error:
            err instanceof Error ? err.message : `${provider} stream failed.`,
        });
        if (!res.writableEnded) res.end();
      }
      return;
    }

    // ------------------------------------------------------------------------
    // Route 2: Google Gemini (ThinkingLevel + Agent Tools + Hybrid Grounding)
    // ------------------------------------------------------------------------
    const ai = getGenAIClient()!;
    const contents = buildGeminiContents(
      messages,
      body.ragContextBlock,
      githubSummaryBlock,
    );
    if (contents.length === 0) {
      sendEvent({ type: 'error', error: 'Cannot send an empty conversation.' });
      res.end();
      return;
    }

    try {
      const supportsThoughts =
        body.showReasoning !== false && model !== 'gemini-3.1-flash-lite';

      const builtInTools: Array<Record<string, unknown>> = [];
      if (!body.jsonMode) {
        if (body.useGoogleSearch) builtInTools.push({ googleSearch: {} });
        if (body.useUrlContext) builtInTools.push({ urlContext: {} });
        if (body.useTools) {
          builtInTools.push({
            functionDeclarations: AGENT_FUNCTION_DECLARATIONS,
          });
        }
      }

      const hasHybridTools =
        Boolean(body.useTools) &&
        Boolean(body.useGoogleSearch || body.useUrlContext) &&
        !body.jsonMode;

      const baseConfig = {
        systemInstruction,
        ...(supportsThoughts
          ? {
              thinkingConfig: {
                includeThoughts: true,
                thinkingLevel: mapThinkingLevel(body.thinkingLevel),
              },
            }
          : {}),
        ...(builtInTools.length > 0 ? { tools: builtInTools } : {}),
        ...(hasHybridTools
          ? { toolConfig: { includeServerSideToolInvocations: true } }
          : {}),
        ...(body.jsonMode
          ? { responseMimeType: 'application/json' }
          : {}),
      };

      const collectedSources = new Map<string, string | undefined>();
      let finalUsage: TokenUsage | null = null;

      // If Agent Tools are enabled, run Turn 1 to detect and execute any FunctionCalls
      let streamContents: Content[] = contents;
      let skipSecondTurn = false;

      if (body.useTools && !body.jsonMode) {
        const turn1 = await ai.models.generateContent({
          model,
          contents,
          config: baseConfig,
        });

        const turn1Usage = turn1.usageMetadata;
        if (turn1Usage) {
          finalUsage = {
            promptTokens: turn1Usage.promptTokenCount ?? 0,
            outputTokens: turn1Usage.candidatesTokenCount ?? 0,
            totalTokens: turn1Usage.totalTokenCount ?? 0,
          };
        }

        const gChunks = turn1.candidates?.[0]?.groundingMetadata?.groundingChunks;
        if (Array.isArray(gChunks)) {
          for (const g of gChunks) {
            if (g.web?.uri) collectedSources.set(g.web.uri, g.web.title);
          }
        }

        const functionCalls = turn1.functionCalls ?? [];
        const previousContent = turn1.candidates?.[0]?.content;

        if (functionCalls.length > 0 && previousContent) {
          const functionResponseParts: Part[] = [];
          const ghToken = getGitHubTokenForReq(req);

          for (const call of functionCalls.slice(0, 4)) {
            let resultPayload: Record<string, unknown> = {};
            let summary = '';

            try {
              if (call.name === 'get_utc_timestamp') {
                const iso = new Date().toISOString();
                resultPayload = { iso, unixMs: Date.now() };
                summary = `UTC time: ${iso}`;
              } else if (call.name === 'evaluate_math') {
                const expr = String(call.args?.expression ?? '');
                const value = evaluateSafeArithmetic(expr);
                resultPayload = { expression: expr, value };
                summary = `${expr} = ${value}`;
              } else if (call.name === 'search_knowledge_base') {
                const query = String(call.args?.query ?? '').trim();
                const [vec] = await generateVectorEmbeddings(ai, [query]);
                const hits = await storeAdapter.querySimilar(
                  vec,
                  4,
                  0.2,
                  session?.userId || 'anonymous',
                );
                resultPayload = {
                  matches: hits.map((h) => ({
                    title: h.title,
                    similarity: h.similarity,
                    content: h.content,
                  })),
                };
                summary = `Found ${hits.length} knowledge matches for "${query}"`;
              } else if (call.name === 'inspect_github_file') {
                const targetRepo = String(
                  call.args?.repo || body.githubConfig?.repo || '',
                );
                const targetPath = String(call.args?.path || '');
                const targetBranch = String(
                  call.args?.branch || body.githubConfig?.branch || 'main',
                );
                if (!targetRepo) {
                  throw new Error(
                    'No GitHub repo specified or connected in Settings > GitHub.',
                  );
                }
                const ghFile = await fetchGitHubFileFromApi(
                  targetRepo,
                  targetPath,
                  targetBranch,
                  ghToken,
                );
                resultPayload = {
                  repo: targetRepo,
                  path: ghFile.path,
                  content: ghFile.content.slice(0, 16000),
                };
                summary = `Read ${ghFile.path} (${ghFile.size} bytes) from ${targetRepo}`;
              } else {
                resultPayload = { error: `Unknown tool: ${call.name}` };
                summary = `Skipped unsupported tool ${call.name}`;
              }
            } catch (toolErr) {
              const errMsg =
                toolErr instanceof Error ? toolErr.message : 'Tool error';
              resultPayload = { error: errMsg };
              summary = `Error: ${errMsg}`;
            }

            const toolPart: ToolPart = {
              id: call.id || crypto.randomUUID(),
              title: `Agent Tool · ${call.name}`,
              kind: 'agent-tool',
              summary,
              metadata: {
                Tool: call.name || 'function',
              },
            };
            sendEvent({ type: 'tool', tool: toolPart });

            functionResponseParts.push({
              functionResponse: {
                id: call.id,
                name: call.name,
                response: { response: resultPayload },
              },
            });
          }

          streamContents = [
            ...contents,
            previousContent,
            { role: 'user', parts: functionResponseParts },
          ];
        } else {
          // Turn 1 answered directly without invoking functions
          const candidateParts = turn1.candidates?.[0]?.content?.parts ?? [];
          for (const part of candidateParts) {
            if (typeof part.text === 'string' && part.text.length > 0) {
              if (part.thought) {
                sendEvent({ type: 'thought', text: part.text });
              } else {
                sendEvent({ type: 'token', text: part.text });
              }
            }
          }
          skipSecondTurn = true;
        }
      }

      if (!skipSecondTurn && !clientClosed) {
        const stream = await ai.models.generateContentStream({
          model,
          contents: streamContents,
          config: baseConfig,
        });

        for await (const chunk of stream) {
          if (clientClosed) break;

          if (chunk.usageMetadata) {
            finalUsage = {
              promptTokens: chunk.usageMetadata.promptTokenCount ?? 0,
              outputTokens: chunk.usageMetadata.candidatesTokenCount ?? 0,
              totalTokens: chunk.usageMetadata.totalTokenCount ?? 0,
            };
          }

          const groundingChunks =
            chunk.candidates?.[0]?.groundingMetadata?.groundingChunks;
          if (Array.isArray(groundingChunks)) {
            for (const g of groundingChunks) {
              if (g.web?.uri) {
                collectedSources.set(g.web.uri, g.web.title);
              }
            }
          }

          const candidateParts = chunk.candidates?.[0]?.content?.parts;
          if (Array.isArray(candidateParts) && candidateParts.length > 0) {
            let emittedPart = false;
            for (const part of candidateParts) {
              if (typeof part.text === 'string' && part.text.length > 0) {
                emittedPart = true;
                if (part.thought) {
                  sendEvent({ type: 'thought', text: part.text });
                } else {
                  sendEvent({ type: 'token', text: part.text });
                }
              }
            }
            if (!emittedPart && chunk.text) {
              sendEvent({ type: 'token', text: chunk.text });
            }
          } else if (chunk.text) {
            sendEvent({ type: 'token', text: chunk.text });
          }
        }
      }

      if (!clientClosed) {
        if (collectedSources.size > 0) {
          sendEvent({
            type: 'sources',
            sources: Array.from(collectedSources.entries()).map(
              ([uri, title]) => ({ uri, title }),
            ),
          });
        }
        if (finalUsage) {
          recordUsage(finalUsage);
        }
        sendEvent({ type: 'done' });
        res.end();
      }
    } catch (err) {
      console.error('Gemini stream error:', err);
      sendEvent({ type: 'error', error: formatGeminiError(err) });
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      const indexFile = path.join(distPath, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Production build not found.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Brilina Forge AI server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
