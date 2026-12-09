/**
 * ============================================================================
 * Brilina Forge AI — Server-Side Supabase Identity, Database, Storage & Realtime
 * ============================================================================
 * Enforces Supabase as the single identity & application data authority:
 * - Verifies incoming Bearer JWTs via `supabaseAdmin.auth.getUser(token)`.
 * - Never trusts browser-supplied `userId` in request bodies.
 * - Encrypts/decrypts user BYOK keys via `keyVault.ts` before storing in
 *   `provider_configs`.
 * - Uploads attachments to private Supabase Storage bucket `brilina-attachments`.
 * - Broadcasts sanitized task progress events to private Realtime channels.
 */
import crypto from 'crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { decryptApiKey, encryptApiKey, maskApiKeyHint } from '../crypto/keyVault';
import {
  resolveProviderCredentials,
  type ResolvedProviderCredentials,
} from '../ai/registry';
import { redactSecrets, redactUnknown } from '../redaction';
import type {
  AIModelId,
  AIProviderId,
  AgentTaskStatus,
  AuthUser,
  ChatSettings,
  Conversation,
  GitHubInstallationRecord,
  GitHubPermissionLevel,
  Message,
  ProviderConfigSummary,
  TaskProgressEvent,
  UserTaskRecord,
} from '../types';
import type { KnowledgeChunk } from '../vectorUtils';

export interface SupabaseServerEnv {
  SUPABASE_URL?: string;
  SUPABASE_ANON_KEY?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  ENCRYPTION_KEY?: string;
}

let cachedUrl = '';
let cachedServiceKey = '';
let cachedAdminClient: SupabaseClient | null = null;

export function isSupabaseServerConfigured(
  env: SupabaseServerEnv = process.env,
): boolean {
  return Boolean(
    env.SUPABASE_URL?.trim() && env.SUPABASE_SERVICE_ROLE_KEY?.trim(),
  );
}

export function getSupabaseAdminClient(
  env: SupabaseServerEnv = process.env,
): SupabaseClient | null {
  const url = env.SUPABASE_URL?.trim() || '';
  const key = env.SUPABASE_SERVICE_ROLE_KEY?.trim() || '';
  if (!url || !key) return null;

  if (!cachedAdminClient || cachedUrl !== url || cachedServiceKey !== key) {
    cachedUrl = url;
    cachedServiceKey = key;
    cachedAdminClient = createClient(url, key, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });
  }
  return cachedAdminClient;
}

export function extractBearerToken(request: Request): string | null {
  const header =
    request.headers.get('authorization') ||
    request.headers.get('Authorization') ||
    '';
  if (!header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token || null;
}

/**
 * Verifies the Supabase Access Token (JWT) strictly on the server.
 * Never trusts client-provided user IDs.
 */
export async function verifySupabaseRequestUser(
  request: Request,
  env: SupabaseServerEnv = process.env,
): Promise<AuthUser | null> {
  const token = extractBearerToken(request);
  if (!token) return null;
  const admin = getSupabaseAdminClient(env);
  if (!admin) return null;

  const { data, error } = await admin.auth.getUser(token);
  if (error || !data.user) return null;

  const u = data.user;
  const metaName =
    typeof u.user_metadata?.display_name === 'string'
      ? u.user_metadata.display_name
      : undefined;
  return {
    userId: u.id,
    email: u.email || '',
    displayName: metaName || (u.email || '').split('@')[0] || 'Builder',
    emailConfirmed: Boolean(u.email_confirmed_at),
  };
}

// ----------------------------------------------------------------------------
// Conversations & Messages (Supabase PostgreSQL)
// ----------------------------------------------------------------------------
export async function listUserConversations(
  userId: string,
  env: SupabaseServerEnv = process.env,
): Promise<Conversation[]> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) return [];

  const { data: convRows, error: convErr } = await admin
    .from('conversations')
    .select('id,title,model,created_at,updated_at')
    .eq('user_id', userId)
    .order('updated_at', { ascending: false })
    .limit(50);

  if (convErr || !convRows || convRows.length === 0) return [];

  const convIds = convRows.map((c) => c.id as string);
  const { data: msgRows } = await admin
    .from('messages')
    .select(
      'id,conversation_id,role,content,reasoning,tool_parts,grounding_sources,attachments,prompt_tokens,output_tokens,feedback,model,provider,error,created_at',
    )
    .eq('user_id', userId)
    .in('conversation_id', convIds)
    .order('created_at', { ascending: true });

  const byConv = new Map<string, Message[]>();
  for (const m of msgRows ?? []) {
    const convId = String(m.conversation_id);
    const list = byConv.get(convId) ?? [];
    list.push({
      id: String(m.id),
      role: m.role as 'user' | 'assistant',
      content: String(m.content || ''),
      reasoning: m.reasoning ? String(m.reasoning) : undefined,
      toolParts: Array.isArray(m.tool_parts) ? m.tool_parts : undefined,
      groundingSources: Array.isArray(m.grounding_sources)
        ? m.grounding_sources
        : undefined,
      attachments: Array.isArray(m.attachments) ? m.attachments : undefined,
      feedback: (m.feedback as 'like' | 'dislike' | null) ?? undefined,
      model: m.model as AIModelId | undefined,
      provider: m.provider as AIProviderId | undefined,
      error: m.error ? String(m.error) : undefined,
      usage:
        m.prompt_tokens || m.output_tokens
          ? {
              promptTokens: Number(m.prompt_tokens ?? 0),
              outputTokens: Number(m.output_tokens ?? 0),
              totalTokens:
                Number(m.prompt_tokens ?? 0) + Number(m.output_tokens ?? 0),
            }
          : undefined,
      createdAt: new Date(String(m.created_at)).getTime() || Date.now(),
    });
    byConv.set(convId, list);
  }

  return convRows.map((c) => ({
    id: String(c.id),
    title: String(c.title),
    model: c.model as AIModelId,
    messages: byConv.get(String(c.id)) ?? [],
    createdAt: new Date(String(c.created_at)).getTime() || Date.now(),
    updatedAt: new Date(String(c.updated_at)).getTime() || Date.now(),
  }));
}

export async function upsertUserConversation(
  userId: string,
  conv: Conversation,
  env: SupabaseServerEnv = process.env,
): Promise<void> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) return;

  const { error: convErr } = await admin.from('conversations').upsert(
    {
      id: conv.id,
      user_id: userId,
      title: conv.title,
      model: conv.model,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'id' },
  );
  if (convErr) throw new Error(convErr.message);

  if (conv.messages.length > 0) {
    const rows = conv.messages.slice(-50).map((msg) => ({
      id: msg.id,
      conversation_id: conv.id,
      user_id: userId,
      role: msg.role,
      content: msg.content,
      reasoning: msg.reasoning ?? null,
      tool_parts: msg.toolParts ?? [],
      grounding_sources: msg.groundingSources ?? [],
      attachments: (msg.attachments ?? []).map((a) => ({
        ...a,
        // Never persist large inline base64 payloads inside message JSONB
        dataUrl:
          a.dataUrl && a.dataUrl.length > 64_000 ? undefined : a.dataUrl,
      })),
      prompt_tokens: msg.usage?.promptTokens ?? 0,
      output_tokens: msg.usage?.outputTokens ?? 0,
      feedback: msg.feedback ?? null,
      model: msg.model ?? null,
      provider: msg.provider ?? null,
      error: msg.error ?? null,
    }));
    const { error: msgErr } = await admin
      .from('messages')
      .upsert(rows, { onConflict: 'id' });
    if (msgErr) throw new Error(msgErr.message);
  }
}

export async function deleteUserConversation(
  userId: string,
  conversationId: string,
  env: SupabaseServerEnv = process.env,
): Promise<void> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) return;
  const { error } = await admin
    .from('conversations')
    .delete()
    .eq('id', conversationId)
    .eq('user_id', userId);
  if (error) throw new Error(error.message);
}

// ----------------------------------------------------------------------------
// User Settings (Supabase PostgreSQL)
// ----------------------------------------------------------------------------
export async function getUserSettings(
  userId: string,
  env: SupabaseServerEnv = process.env,
): Promise<Partial<ChatSettings> | null> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) return null;

  const { data, error } = await admin
    .from('user_settings')
    .select('*')
    .eq('user_id', userId)
    .maybeSingle();

  if (error || !data) return null;

  return {
    userName: String(data.display_name || 'Brilina Forge'),
    systemInstruction: String(data.system_instruction || ''),
    showReasoning: Boolean(data.show_reasoning),
    thinkingLevel: data.thinking_level as ChatSettings['thinkingLevel'],
    enableRagByDefault: Boolean(data.enable_rag_by_default),
    github: {
      repo: String(data.github_repo || ''),
      branch: String(data.github_branch || 'main'),
      accessMode:
        (data.github_permission_mode as GitHubPermissionLevel) || 'read-only',
      selectedPaths: [],
      appInstalled: false,
    },
  };
}

export async function saveUserSettings(
  userId: string,
  settings: ChatSettings,
  env: SupabaseServerEnv = process.env,
): Promise<void> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) return;

  const { error } = await admin.from('user_settings').upsert(
    {
      user_id: userId,
      display_name: settings.userName,
      system_instruction: settings.systemInstruction,
      show_reasoning: settings.showReasoning,
      thinking_level: settings.thinkingLevel,
      enable_rag_by_default: settings.enableRagByDefault,
      github_repo: settings.github.repo,
      github_branch: settings.github.branch,
      github_permission_mode: settings.github.accessMode,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id' },
  );
  if (error) throw new Error(error.message);
}

// ----------------------------------------------------------------------------
// Encrypted BYOK Provider Configs (Never returns raw API key to browser)
// ----------------------------------------------------------------------------
export async function listProviderConfigSummaries(
  userId: string,
  systemReady: Record<AIProviderId, boolean>,
  env: SupabaseServerEnv = process.env,
): Promise<ProviderConfigSummary[]> {
  const providers: AIProviderId[] = [
    'gemini',
    'groq',
    'cloudflare',
    'huggingface',
  ];
  const admin = getSupabaseAdminClient(env);
  const rowsByProvider = new Map<
    string,
    {
      key_hint: string;
      account_id: string | null;
      is_enabled: boolean;
      last_verified_at: string | null;
      last_status: string | null;
    }
  >();

  if (admin) {
    const { data } = await admin
      .from('provider_configs')
      .select(
        'provider,key_hint,account_id,is_enabled,last_verified_at,last_status',
      )
      .eq('user_id', userId);
    for (const row of data ?? []) {
      rowsByProvider.set(String(row.provider), {
        key_hint: String(row.key_hint),
        account_id: row.account_id ? String(row.account_id) : null,
        is_enabled: Boolean(row.is_enabled),
        last_verified_at: row.last_verified_at
          ? String(row.last_verified_at)
          : null,
        last_status: row.last_status ? String(row.last_status) : null,
      });
    }
  }

  return providers.map((provider) => {
    const saved = rowsByProvider.get(provider);
    const sysReady = systemReady[provider];
    const hasByokKey = Boolean(saved && saved.is_enabled);
    let status: ProviderConfigSummary['status'] = 'not_configured';
    if (saved?.last_status === 'invalid') {
      status = 'invalid';
    } else if (hasByokKey || sysReady) {
      status = 'connected';
    }
    return {
      provider,
      hasByokKey,
      keyHint: saved?.key_hint,
      accountId: saved?.account_id ?? undefined,
      isEnabled: saved?.is_enabled ?? true,
      systemConfigured: sysReady,
      status,
      lastVerifiedAt: saved?.last_verified_at ?? undefined,
    };
  });
}

export async function saveUserByokProviderKey(
  userId: string,
  params: {
    provider: AIProviderId;
    apiKey: string;
    accountId?: string;
    isEnabled?: boolean;
  },
  env: SupabaseServerEnv = process.env,
): Promise<ProviderConfigSummary> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) {
    throw new Error(
      'Supabase must be configured to persist encrypted BYOK provider keys.',
    );
  }
  const encrypted = encryptApiKey(params.apiKey, env.ENCRYPTION_KEY);
  const keyHint = maskApiKeyHint(params.apiKey);

  const { error } = await admin.from('provider_configs').upsert(
    {
      user_id: userId,
      provider: params.provider,
      encrypted_api_key: encrypted,
      key_hint: keyHint,
      account_id: params.accountId?.trim() || null,
      is_enabled: params.isEnabled !== false,
      last_status: 'configured',
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id,provider' },
  );
  if (error) throw new Error(error.message);

  return {
    provider: params.provider,
    hasByokKey: params.isEnabled !== false,
    keyHint,
    accountId: params.accountId?.trim() || undefined,
    isEnabled: params.isEnabled !== false,
    systemConfigured: false,
    status: 'connected',
  };
}

export async function deleteUserByokProviderKey(
  userId: string,
  provider: AIProviderId,
  env: SupabaseServerEnv = process.env,
): Promise<void> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) return;
  const { error } = await admin
    .from('provider_configs')
    .delete()
    .eq('user_id', userId)
    .eq('provider', provider);
  if (error) throw new Error(error.message);
}

/**
 * Server-only helper returning decrypted user BYOK key for upstream API calls.
 */
export async function getUserDecryptedByokKey(
  userId: string,
  provider: AIProviderId,
  env: SupabaseServerEnv = process.env,
): Promise<{ apiKey: string; accountId?: string } | null> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) return null;

  const { data, error } = await admin
    .from('provider_configs')
    .select('encrypted_api_key,account_id,is_enabled')
    .eq('user_id', userId)
    .eq('provider', provider)
    .maybeSingle();

  if (error || !data || !data.is_enabled || !data.encrypted_api_key) {
    return null;
  }

  const apiKey = decryptApiKey(String(data.encrypted_api_key), env.ENCRYPTION_KEY);
  return {
    apiKey,
    accountId: data.account_id ? String(data.account_id) : undefined,
  };
}

/**
 * Call-time server-side credential resolver for autonomous agent tasks.
 * Verifies `(taskId, userId)` ownership first, retrieves encrypted BYOK if
 * configured, and decrypts inside the server call boundary only.
 */
export async function resolveAndVerifyTaskProviderCredentials(
  params: {
    taskId: string;
    userId: string;
    provider: AIProviderId;
    verifyTaskOwnership?: (
      taskId: string,
      userId: string,
    ) => Promise<{ userId: string } | null>;
  },
  env: SupabaseServerEnv & Record<string, string | undefined> = process.env,
): Promise<ResolvedProviderCredentials> {
  if (!params.taskId?.trim() || !params.userId?.trim()) {
    throw new Error('Task credential resolution requires authenticated taskId and userId.');
  }

  if (params.verifyTaskOwnership) {
    const ownerRecord = await params.verifyTaskOwnership(params.taskId, params.userId);
    if (!ownerRecord || ownerRecord.userId !== params.userId) {
      throw new Error('Unauthorized task ownership check during credential resolution.');
    }
  } else if (isSupabaseServerConfigured(env)) {
    const task = await getUserTaskById(params.userId, params.taskId, env);
    if (!task || task.userId !== params.userId) {
      throw new Error('Task ownership verification failed before credential resolution.');
    }
  }

  const byok = isSupabaseServerConfigured(env)
    ? await getUserDecryptedByokKey(params.userId, params.provider, env)
    : null;

  return resolveProviderCredentials({
    provider: params.provider,
    byok,
    env,
  });
}

// ----------------------------------------------------------------------------
// Agent Tasks (`user_tasks` + `task_events`) & Private Realtime Broadcast
// ----------------------------------------------------------------------------
export async function createOrGetIdempotentUserTask(
  params: {
    userId: string;
    conversationId?: string;
    title: string;
    prompt: string;
    provider: AIProviderId;
    model: AIModelId;
    idempotencyKey: string;
    githubRepo?: string;
    githubBranch?: string;
  },
  env: SupabaseServerEnv = process.env,
): Promise<{ task: UserTaskRecord; deduplicated: boolean }> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) {
    throw new Error('Supabase server is not configured.');
  }

  const { data: existing } = await admin
    .from('user_tasks')
    .select('*')
    .eq('user_id', params.userId)
    .eq('idempotency_key', params.idempotencyKey)
    .maybeSingle();

  if (existing) {
    return { task: mapUserTaskRow(existing), deduplicated: true };
  }

  const taskId = crypto.randomUUID();
  const { data: inserted, error } = await admin
    .from('user_tasks')
    .insert({
      id: taskId,
      user_id: params.userId,
      conversation_id: params.conversationId || null,
      title: params.title,
      prompt: params.prompt,
      provider: params.provider,
      model: params.model,
      status: 'task_created',
      idempotency_key: params.idempotencyKey,
      current_stage: 'Queued for durable workflow execution',
      progress_percent: 5,
      github_repo: params.githubRepo || null,
      github_branch: params.githubBranch || null,
    })
    .select('*')
    .single();

  if (error || !inserted) {
    throw new Error(error?.message || 'Failed to create agent task.');
  }

  return { task: mapUserTaskRow(inserted), deduplicated: false };
}

export async function updateUserTaskStatus(
  params: {
    taskId: string;
    userId: string;
    status: AgentTaskStatus;
    currentStage: string;
    progressPercent: number;
    provider?: AIProviderId;
    model?: AIModelId;
    neonExecutionId?: string;
    inngestRunId?: string;
    approvalRequired?: boolean;
    approvalPayload?: unknown;
    approvalDecision?: 'approved' | 'rejected';
    resultSummary?: string;
    errorMessage?: string;
    githubPrUrl?: string;
    eventMessage?: string;
  },
  env: SupabaseServerEnv = process.env,
): Promise<void> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) return;

  const safeStage = redactSecrets(params.currentStage);
  const safeEventMsg = redactSecrets(params.eventMessage || params.currentStage);
  const safeResultSummary =
    params.resultSummary !== undefined
      ? redactSecrets(params.resultSummary)
      : undefined;
  const safeErrorMessage =
    params.errorMessage !== undefined
      ? redactSecrets(params.errorMessage)
      : undefined;
  const safeApprovalPayload =
    params.approvalPayload !== undefined
      ? redactUnknown(params.approvalPayload)
      : undefined;

  const updateFields: Record<string, unknown> = {
    status: params.status,
    current_stage: safeStage,
    progress_percent: params.progressPercent,
    updated_at: new Date().toISOString(),
  };
  if (params.provider !== undefined) {
    updateFields.provider = params.provider;
  }
  if (params.model !== undefined) {
    updateFields.model = params.model;
  }
  if (params.neonExecutionId !== undefined) {
    updateFields.neon_execution_id = params.neonExecutionId;
  }
  if (params.inngestRunId !== undefined) {
    updateFields.inngest_run_id = params.inngestRunId;
  }
  if (params.approvalRequired !== undefined) {
    updateFields.approval_required = params.approvalRequired;
  }
  if (safeApprovalPayload !== undefined) {
    updateFields.approval_payload = safeApprovalPayload;
  }
  if (params.approvalDecision !== undefined) {
    updateFields.approval_decision = params.approvalDecision;
  }
  if (safeResultSummary !== undefined) {
    updateFields.result_summary = safeResultSummary;
  }
  if (safeErrorMessage !== undefined) {
    updateFields.error_message = safeErrorMessage;
  }
  if (params.githubPrUrl !== undefined) {
    updateFields.github_pr_url = params.githubPrUrl;
  }

  await admin
    .from('user_tasks')
    .update(updateFields)
    .eq('id', params.taskId)
    .eq('user_id', params.userId);

  await admin.from('task_events').insert({
    task_id: params.taskId,
    user_id: params.userId,
    event_type: params.status,
    stage: safeStage,
    message: safeEventMsg,
    payload: {
      progressPercent: params.progressPercent,
      approvalRequired: Boolean(params.approvalRequired),
    },
  });

  await publishTaskProgressEvent(
    {
      taskId: params.taskId,
      userId: params.userId,
      status: params.status,
      stage: safeStage,
      progressPercent: params.progressPercent,
      message: safeEventMsg,
      timestamp: new Date().toISOString(),
      approvalRequired: params.approvalRequired,
      resultSummary: safeResultSummary,
      errorMessage: safeErrorMessage,
      githubPrUrl: params.githubPrUrl,
    },
    env,
  );
}

export async function listUserTasks(
  userId: string,
  env: SupabaseServerEnv = process.env,
): Promise<UserTaskRecord[]> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) return [];

  const { data, error } = await admin
    .from('user_tasks')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(30);

  if (error || !data) return [];
  return data.map(mapUserTaskRow);
}

export async function getUserTaskById(
  userId: string,
  taskId: string,
  env: SupabaseServerEnv = process.env,
): Promise<UserTaskRecord | null> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) return null;
  const { data, error } = await admin
    .from('user_tasks')
    .select('*')
    .eq('id', taskId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error || !data) return null;
  return mapUserTaskRow(data);
}

function mapUserTaskRow(row: Record<string, unknown>): UserTaskRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    conversationId: row.conversation_id ? String(row.conversation_id) : undefined,
    title: String(row.title),
    prompt: String(row.prompt),
    provider: row.provider as AIProviderId,
    model: row.model as AIModelId,
    status: row.status as AgentTaskStatus,
    idempotencyKey: String(row.idempotency_key),
    inngestRunId: row.inngest_run_id ? String(row.inngest_run_id) : undefined,
    neonExecutionId: row.neon_execution_id
      ? String(row.neon_execution_id)
      : undefined,
    currentStage: String(row.current_stage || ''),
    progressPercent: Number(row.progress_percent ?? 0),
    approvalRequired: Boolean(row.approval_required),
    approvalPayload: row.approval_payload as UserTaskRecord['approvalPayload'],
    approvalDecision: row.approval_decision as 'approved' | 'rejected' | undefined,
    resultSummary: row.result_summary ? String(row.result_summary) : undefined,
    errorMessage: row.error_message ? String(row.error_message) : undefined,
    githubRepo: row.github_repo ? String(row.github_repo) : undefined,
    githubBranch: row.github_branch ? String(row.github_branch) : undefined,
    githubPrUrl: row.github_pr_url ? String(row.github_pr_url) : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/**
 * Broadcasts sanitized task progress over Supabase Realtime Broadcast API to
 * `task-progress:${userId}` (`private: true`). Never sends secrets or raw tokens.
 */
export async function publishTaskProgressEvent(
  event: TaskProgressEvent,
  env: SupabaseServerEnv = process.env,
): Promise<void> {
  const url = env.SUPABASE_URL?.trim();
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceKey) return;

  const sanitized: TaskProgressEvent = {
    taskId: event.taskId,
    userId: event.userId,
    status: event.status,
    stage: redactSecrets(event.stage),
    progressPercent: event.progressPercent,
    message: redactSecrets(event.message).slice(0, 500),
    timestamp: event.timestamp,
    approvalRequired: Boolean(event.approvalRequired),
    resultSummary: event.resultSummary
      ? redactSecrets(event.resultSummary).slice(0, 1000)
      : undefined,
    errorMessage: event.errorMessage
      ? redactSecrets(event.errorMessage).slice(0, 500)
      : undefined,
    githubPrUrl: event.githubPrUrl,
  };

  try {
    await fetch(`${url.replace(/\/+$/, '')}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
      },
      body: JSON.stringify({
        messages: [
          {
            topic: `task-progress:${event.userId}`,
            event: 'task_progress',
            payload: sanitized,
            private: true,
          },
        ],
      }),
    });
  } catch {
    // Realtime delivery is best-effort; persistent task state remains in Postgres
  }
}

// ----------------------------------------------------------------------------
// GitHub App Installations, Storage, Feedback, Usage & Knowledge Vectors
// ----------------------------------------------------------------------------
export async function upsertGitHubInstallation(
  userId: string,
  params: {
    installationId: number;
    accountLogin: string;
    accountType?: string;
    selectedRepo?: string;
    defaultBranch?: string;
    permissionLevel: GitHubPermissionLevel;
  },
  env: SupabaseServerEnv = process.env,
): Promise<GitHubInstallationRecord> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) {
    throw new Error('Supabase server is not configured.');
  }

  const { data, error } = await admin
    .from('github_installations')
    .upsert(
      {
        user_id: userId,
        installation_id: params.installationId,
        account_login: params.accountLogin,
        account_type: params.accountType || 'User',
        selected_repo: params.selectedRepo || null,
        default_branch: params.defaultBranch || 'main',
        permission_level: params.permissionLevel,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id,installation_id' },
    )
    .select('*')
    .single();

  if (error || !data) {
    throw new Error(error?.message || 'Failed to save GitHub installation.');
  }

  return {
    id: String(data.id),
    installationId: Number(data.installation_id),
    accountLogin: String(data.account_login),
    accountType: String(data.account_type),
    selectedRepo: data.selected_repo ? String(data.selected_repo) : undefined,
    defaultBranch: String(data.default_branch || 'main'),
    permissionLevel: data.permission_level as GitHubPermissionLevel,
    createdAt: String(data.created_at),
    updatedAt: String(data.updated_at),
  };
}

export async function listUserGitHubInstallations(
  userId: string,
  env: SupabaseServerEnv = process.env,
): Promise<GitHubInstallationRecord[]> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) return [];

  const { data, error } = await admin
    .from('github_installations')
    .select('*')
    .eq('user_id', userId)
    .order('updated_at', { ascending: false });

  if (error || !data) return [];
  return data.map((row) => ({
    id: String(row.id),
    installationId: Number(row.installation_id),
    accountLogin: String(row.account_login),
    accountType: String(row.account_type),
    selectedRepo: row.selected_repo ? String(row.selected_repo) : undefined,
    defaultBranch: String(row.default_branch || 'main'),
    permissionLevel: row.permission_level as GitHubPermissionLevel,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }));
}

export async function deleteUserGitHubInstallation(
  userId: string,
  installationId: number,
  env: SupabaseServerEnv = process.env,
): Promise<void> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) throw new Error('Supabase server is not configured.');
  const { error } = await admin
    .from('github_installations')
    .delete()
    .eq('user_id', userId)
    .eq('installation_id', installationId);
  if (error) throw new Error(error.message);
}

// ----------------------------------------------------------------------------
// Account-backed Markdown memories (private Supabase Storage)
// ----------------------------------------------------------------------------
export interface UserMemoryDocument {
  id: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}

const MEMORY_BUCKET = 'brilina-memory';
const MEMORY_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function serializeMemoryMarkdown(memory: UserMemoryDocument): string {
  return [
    '---',
    `id: ${memory.id}`,
    `created_at: ${memory.createdAt}`,
    `updated_at: ${memory.updatedAt}`,
    '---',
    '',
    memory.content.trim(),
    '',
  ].join('\n');
}

function parseMemoryMarkdown(
  id: string,
  markdown: string,
): UserMemoryDocument | null {
  const match = markdown.match(/^---\s*\nid:\s*([0-9a-f-]+)\s*\ncreated_at:\s*([^\n]+)\s*\nupdated_at:\s*([^\n]+)\s*\n---\s*\n([\s\S]*)$/i);
  if (!match || match[1] !== id) return null;
  return {
    id,
    createdAt: match[2].trim(),
    updatedAt: match[3].trim(),
    content: match[4].trim(),
  };
}

export async function listUserMemories(
  userId: string,
  env: SupabaseServerEnv = process.env,
): Promise<UserMemoryDocument[]> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) throw new Error('Supabase server is not configured.');
  const { data: files, error } = await admin.storage
    .from(MEMORY_BUCKET)
    .list(userId, { limit: 100, sortBy: { column: 'updated_at', order: 'desc' } });
  if (error) throw new Error(error.message);
  const memories = await Promise.all((files || [])
    .filter((file) => file.name?.endsWith('.md'))
    .map(async (file) => {
      const id = file.name.slice(0, -3);
      if (!MEMORY_ID_RE.test(id)) return null;
      const { data, error: downloadError } = await admin.storage
        .from(MEMORY_BUCKET)
        .download(`${userId}/${file.name}`);
      if (downloadError || !data) return null;
      return parseMemoryMarkdown(id, await data.text());
    }));
  return memories
    .filter((item): item is UserMemoryDocument => Boolean(item?.content))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function saveUserMemory(
  userId: string,
  params: { content: string; id?: string },
  env: SupabaseServerEnv = process.env,
): Promise<UserMemoryDocument> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) throw new Error('Supabase server is not configured.');
  const value = params.content.trim();
  if (!value || value.length > 4000) {
    throw new Error('Memory content must contain 1–4,000 characters.');
  }
  const id = params.id || crypto.randomUUID();
  if (!MEMORY_ID_RE.test(id)) throw new Error('Invalid memory identifier.');
  let createdAt = new Date().toISOString();
  if (params.id) {
    const existing = await listUserMemories(userId, env);
    const current = existing.find((item) => item.id === id);
    if (!current) throw new Error('Memory not found.');
    createdAt = current.createdAt;
  }
  const memory: UserMemoryDocument = {
    id,
    content: value,
    createdAt,
    updatedAt: new Date().toISOString(),
  };
  const { error } = await admin.storage
    .from(MEMORY_BUCKET)
    .upload(`${userId}/${id}.md`, serializeMemoryMarkdown(memory), {
      contentType: 'text/markdown',
      upsert: true,
    });
  if (error) throw new Error(error.message);
  return memory;
}

export async function deleteUserMemory(
  userId: string,
  id: string,
  env: SupabaseServerEnv = process.env,
): Promise<void> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) throw new Error('Supabase server is not configured.');
  if (!MEMORY_ID_RE.test(id)) throw new Error('Invalid memory identifier.');
  const { error } = await admin.storage
    .from(MEMORY_BUCKET)
    .remove([`${userId}/${id}.md`]);
  if (error) throw new Error(error.message);
}

export async function uploadUserAttachmentToStorage(
  userId: string,
  params: {
    fileName: string;
    mimeType: string;
    bytes: Uint8Array;
    conversationId?: string;
  },
  env: SupabaseServerEnv = process.env,
): Promise<{ storagePath: string; fileId: string }> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) {
    throw new Error('Supabase Storage is not configured.');
  }
  const safeName = params.fileName.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120);
  const storagePath = `${userId}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${safeName}`;

  const { error: uploadErr } = await admin.storage
    .from('brilina-attachments')
    .upload(storagePath, params.bytes, {
      contentType: params.mimeType || 'application/octet-stream',
      upsert: false,
    });
  if (uploadErr) {
    throw new Error(`Storage upload failed: ${uploadErr.message}`);
  }

  const fileId = crypto.randomUUID();
  const { error: metaErr } = await admin.from('file_metadata').insert({
    id: fileId,
    user_id: userId,
    conversation_id: params.conversationId || null,
    storage_bucket: 'brilina-attachments',
    storage_path: storagePath,
    file_name: params.fileName,
    mime_type: params.mimeType || 'application/octet-stream',
    size_bytes: params.bytes.byteLength,
  });
  if (metaErr) {
    throw new Error(`File metadata save failed: ${metaErr.message}`);
  }

  return { storagePath, fileId };
}

export async function upsertUserKnowledgeChunks(
  userId: string,
  chunks: KnowledgeChunk[],
  env: SupabaseServerEnv = process.env,
): Promise<void> {
  const admin = getSupabaseAdminClient(env);
  if (!admin || chunks.length === 0) return;

  const primaryChunks = chunks.filter(
    (c) => (c.embeddingDimensions ?? c.embedding.length) === 768,
  );
  const altChunks = chunks.filter(
    (c) => (c.embeddingDimensions ?? c.embedding.length) !== 768,
  );

  if (primaryChunks.length > 0) {
    const rows = primaryChunks.map((chunk) => ({
      id: chunk.id,
      user_id: userId,
      doc_id: chunk.docId,
      title: chunk.title,
      source: chunk.source,
      chunk_index: chunk.chunkIndex,
      content: chunk.content,
      embedding: `[${chunk.embedding.map((n) => (Number.isFinite(n) ? n : 0)).join(',')}]`,
      space_id:
        chunk.spaceId ??
        `${chunk.embeddingProvider ?? 'gemini'}:${chunk.embeddingModel ?? 'gemini-embedding-2'}:${chunk.embeddingVersion ?? 'v1'}:768`,
      embedding_provider: chunk.embeddingProvider ?? 'gemini',
      embedding_model: chunk.embeddingModel ?? 'gemini-embedding-2',
      embedding_version: chunk.embeddingVersion ?? 'v1',
      embedding_dimensions: 768,
      index_version: chunk.indexVersion ?? 1,
      is_active: chunk.isActive !== false,
    }));

    const { error } = await admin.from('knowledge_chunks').insert(rows);
    if (error) {
      // Backward-compatible fallback if migration 0004 columns haven't been applied yet
      const legacyRows = primaryChunks.map((chunk) => ({
        id: chunk.id,
        user_id: userId,
        doc_id: chunk.docId,
        title: chunk.title,
        source: chunk.source,
        chunk_index: chunk.chunkIndex,
        content: chunk.content,
        embedding: `[${chunk.embedding.map((n) => (Number.isFinite(n) ? n : 0)).join(',')}]`,
      }));
      const legacyRes = await admin.from('knowledge_chunks').insert(legacyRows);
      if (legacyRes.error) throw new Error(legacyRes.error.message);
    }
  }

  if (altChunks.length > 0) {
    const altRows = altChunks.map((chunk) => ({
      id: chunk.id,
      user_id: userId,
      space_id:
        chunk.spaceId ??
        `${chunk.embeddingProvider ?? 'gemini'}:${chunk.embeddingModel ?? 'gemini-embedding-2'}:${chunk.embeddingVersion ?? 'v1'}:${chunk.embeddingDimensions ?? chunk.embedding.length}`,
      doc_id: chunk.docId,
      title: chunk.title,
      source: chunk.source,
      chunk_index: chunk.chunkIndex,
      content: chunk.content,
      embedding_provider: chunk.embeddingProvider ?? 'gemini',
      embedding_model: chunk.embeddingModel ?? 'gemini-embedding-2',
      embedding_version: chunk.embeddingVersion ?? 'v1',
      embedding_dimensions: chunk.embeddingDimensions ?? chunk.embedding.length,
      index_version: chunk.indexVersion ?? 2,
      is_active: chunk.isActive !== false,
      embedding: chunk.embedding,
    }));
    const { error } = await admin.from('knowledge_chunks_alt').insert(altRows);
    if (error) throw new Error(error.message);
  }
}

export async function queryUserKnowledgeChunks(
  userId: string,
  queryEmbedding: number[],
  topK: number = 4,
  minScore: number = 0.25,
  env: SupabaseServerEnv = process.env,
  spaceFilter?: {
    provider?: string;
    model?: string;
    dimensions?: number;
    spaceId?: string;
  },
): Promise<
  Array<{
    id: string;
    docId: string;
    title: string;
    source: KnowledgeChunk['source'];
    chunkIndex: number;
    content: string;
    similarity: number;
    embeddingProvider?: string;
    embeddingModel?: string;
    embeddingDimensions?: number;
    spaceId?: string;
  }>
> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) return [];

  const dims = spaceFilter?.dimensions ?? queryEmbedding.length;
  const provider = spaceFilter?.provider ?? 'gemini';
  const model = spaceFilter?.model ?? 'gemini-embedding-2';

  if (dims !== 768) {
    const { data, error } = await admin
      .from('knowledge_chunks_alt')
      .select(
        'id, doc_id, title, source, chunk_index, content, space_id, embedding_provider, embedding_model, embedding_dimensions, embedding',
      )
      .eq('user_id', userId)
      .eq('is_active', true)
      .eq('embedding_provider', provider)
      .eq('embedding_model', model)
      .eq('embedding_dimensions', dims)
      .limit(400);
    if (error || !Array.isArray(data)) return [];

    const dotScore = (a: number[], b: number[]) => {
      if (a.length !== b.length || a.length === 0) return 0;
      let dot = 0;
      let nA = 0;
      let nB = 0;
      for (let i = 0; i < a.length; i += 1) {
        dot += a[i] * b[i];
        nA += a[i] * a[i];
        nB += b[i] * b[i];
      }
      const d = Math.sqrt(nA) * Math.sqrt(nB);
      return d > 0 ? dot / d : 0;
    };

    return (data as Array<Record<string, unknown>>)
      .map((r) => ({
        id: String(r.id),
        docId: String(r.doc_id),
        title: String(r.title),
        source: r.source as KnowledgeChunk['source'],
        chunkIndex: Number(r.chunk_index ?? 0),
        content: String(r.content || ''),
        similarity: dotScore(queryEmbedding, (r.embedding as number[]) ?? []),
        embeddingProvider: String(r.embedding_provider ?? provider),
        embeddingModel: String(r.embedding_model ?? model),
        embeddingDimensions: Number(r.embedding_dimensions ?? dims),
        spaceId: String(r.space_id ?? ''),
      }))
      .filter((m) => m.similarity >= minScore)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, topK);
  }

  const vectorLit = `[${queryEmbedding.map((n) => (Number.isFinite(n) ? n : 0)).join(',')}]`;
  let { data, error } = await admin.rpc('match_knowledge_chunks_v2', {
    query_embedding: vectorLit,
    match_count: topK,
    match_threshold: minScore,
    filter_user_id: userId,
    filter_provider: provider,
    filter_model: model,
    filter_space_id: spaceFilter?.spaceId ?? null,
  });

  if (error) {
    // Graceful fallback to initial 0001 RPC if migration 0004 not yet applied
    const legacy = await admin.rpc('match_knowledge_chunks', {
      query_embedding: vectorLit,
      match_count: topK,
      match_threshold: minScore,
      filter_user_id: userId,
    });
    data = legacy.data;
    error = legacy.error;
  }

  if (error || !Array.isArray(data)) return [];

  return data.map((r: Record<string, unknown>) => ({
    id: String(r.id),
    docId: String(r.doc_id),
    title: String(r.title),
    source: r.source as KnowledgeChunk['source'],
    chunkIndex: Number(r.chunk_index ?? 0),
    content: String(r.content || ''),
    similarity: Number(r.similarity ?? 0),
    embeddingProvider: r.embedding_provider ? String(r.embedding_provider) : 'gemini',
    embeddingModel: r.embedding_model ? String(r.embedding_model) : 'gemini-embedding-2',
    embeddingDimensions: r.embedding_dimensions ? Number(r.embedding_dimensions) : 768,
    spaceId: r.space_id ? String(r.space_id) : undefined,
  }));
}

export async function listUserEmbeddingSpaces(
  userId: string,
  env: SupabaseServerEnv = process.env,
): Promise<Array<Record<string, unknown>>> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) return [];
  const { data, error } = await admin
    .from('embedding_spaces')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false });
  if (error || !Array.isArray(data)) return [];
  return data;
}

export async function listUserReindexJobs(
  userId: string,
  env: SupabaseServerEnv = process.env,
): Promise<Array<Record<string, unknown>>> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) return [];
  const { data, error } = await admin
    .from('knowledge_reindex_jobs')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(20);
  if (error || !Array.isArray(data)) return [];
  return data;
}

export async function recordUserUsage(
  userId: string,
  entry: {
    provider: AIProviderId;
    model: AIModelId;
    promptTokens: number;
    outputTokens: number;
    thinkingTokens?: number;
    usageSource?: 'reported' | 'estimated' | 'unknown';
    taskId?: string;
    stepNode?: string;
  },
  env: SupabaseServerEnv = process.env,
): Promise<void> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) return;

  await admin.from('usage_logs').insert({
    user_id: userId,
    provider: entry.provider,
    model: entry.model,
    prompt_tokens: entry.promptTokens,
    output_tokens: entry.outputTokens,
    thinking_tokens: entry.thinkingTokens ?? 0,
    usage_source: entry.usageSource ?? 'reported',
    task_id: entry.taskId ?? null,
    step_node: entry.stepNode ?? null,
  });
}

export async function listUserUsageSummary(
  userId: string,
  env: SupabaseServerEnv = process.env,
): Promise<{
  totalRequests: number;
  totalPromptTokens: number;
  totalOutputTokens: number;
  byProvider: Record<string, { requests: number; tokens: number }>;
}> {
  const admin = getSupabaseAdminClient(env);
  const empty = {
    totalRequests: 0,
    totalPromptTokens: 0,
    totalOutputTokens: 0,
    byProvider: {},
  };
  if (!admin) return empty;

  const { data, error } = await admin
    .from('usage_logs')
    .select('provider,prompt_tokens,output_tokens')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(500);

  if (error || !data) return empty;

  const byProvider: Record<string, { requests: number; tokens: number }> = {};
  let totalPromptTokens = 0;
  let totalOutputTokens = 0;

  for (const row of data) {
    const p = String(row.provider);
    const pt = Number(row.prompt_tokens ?? 0);
    const ot = Number(row.output_tokens ?? 0);
    totalPromptTokens += pt;
    totalOutputTokens += ot;
    if (!byProvider[p]) byProvider[p] = { requests: 0, tokens: 0 };
    byProvider[p].requests += 1;
    byProvider[p].tokens += pt + ot;
  }

  return {
    totalRequests: data.length,
    totalPromptTokens,
    totalOutputTokens,
    byProvider,
  };
}

export async function saveUserMessageFeedback(
  userId: string,
  params: {
    conversationId?: string;
    messageId: string;
    rating: 'like' | 'dislike';
    comment?: string;
  },
  env: SupabaseServerEnv = process.env,
): Promise<void> {
  const admin = getSupabaseAdminClient(env);
  if (!admin) return;
  await admin.from('feedback').upsert(
    {
      user_id: userId,
      conversation_id: params.conversationId || null,
      message_id: params.messageId,
      rating: params.rating,
      comment: params.comment?.slice(0, 500) || null,
    },
    { onConflict: 'user_id,message_id' },
  );
}
