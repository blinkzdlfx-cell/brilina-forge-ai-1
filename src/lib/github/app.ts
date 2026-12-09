/**
 * ============================================================================
 * Brilina Forge AI — GitHub App Server Integration
 * ============================================================================
 * Replaces personal OAuth token storage with a proper GitHub App:
 *   - Signs RS256 App JWT using `GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY`
 *   - Exchanges App JWT for short-lived Installation Access Tokens (server-only)
 *   - Verifies incoming GitHub webhook HMAC (`X-Hub-Signature-256`)
 *   - Reads installation repositories, branches, recursive file trees, and files
 *   - Enforces explicit user approval + non-default branch safety on writes/PRs
 *
 * Installation Access Tokens NEVER leave the server or enter browser payloads.
 */
import crypto from 'crypto';
import {
  parseSafeGitHubRepo,
  validateSafeBranch,
  validateSafeGitHubFilePath,
} from '../security';
import type { GitHubPermissionLevel } from '../types';

export interface GitHubAppEnv {
  GITHUB_APP_ID?: string;
  GITHUB_APP_SLUG?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  GITHUB_WEBHOOK_SECRET?: string;
}

export interface GitHubAppStatus {
  configured: boolean;
  appSlug?: string;
  webhookConfigured: boolean;
  oauthConfigured: boolean;
  installUrl?: string;
}

const installationTokenCache = new Map<
  number,
  { token: string; expiresAtMs: number }
>();

export function normalizePrivateKeyPem(raw?: string): string {
  if (!raw) return '';
  return raw.trim().replace(/^"(.*)"$/, '$1').replace(/\\n/g, '\n');
}

export function isGitHubAppConfigured(env: GitHubAppEnv = process.env): boolean {
  const appId = env.GITHUB_APP_ID?.trim();
  const key = normalizePrivateKeyPem(env.GITHUB_APP_PRIVATE_KEY);
  return Boolean(appId && key && key.includes('PRIVATE KEY'));
}

export function getGitHubAppStatus(
  env: GitHubAppEnv = process.env,
): GitHubAppStatus {
  const configured = isGitHubAppConfigured(env);
  const slug = env.GITHUB_APP_SLUG?.trim() || undefined;
  return {
    configured,
    appSlug: slug,
    webhookConfigured: Boolean(env.GITHUB_WEBHOOK_SECRET?.trim()),
    oauthConfigured: Boolean(env.GITHUB_APP_CLIENT_ID?.trim() && env.GITHUB_APP_CLIENT_SECRET?.trim()),
    installUrl: slug
      ? `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`
      : undefined,
  };
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

/**
 * Generates an RS256 GitHub App JWT valid for 9 minutes (GitHub max is 10m).
 */
export function createGitHubAppJwt(
  appId: string,
  privateKeyPem: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const normalizedPem = normalizePrivateKeyPem(privateKeyPem);
  if (!appId.trim() || !normalizedPem) {
    throw new Error('GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY are required.');
  }

  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iat: nowSec - 60,
      exp: nowSec + 540,
      iss: appId.trim(),
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(normalizedPem));
  return `${signingInput}.${signature}`;
}

/**
 * Verifies GitHub Webhook `X-Hub-Signature-256` HMAC using constant-time comparison.
 */
export function verifyGitHubWebhookSignature(
  rawBody: string | Uint8Array,
  signatureHeader: string | null | undefined,
  webhookSecret: string | undefined,
): boolean {
  const secret = webhookSecret?.trim();
  const sig = signatureHeader?.trim();
  if (!secret || !sig || !sig.startsWith('sha256=')) {
    return false;
  }

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');
  const providedHex = sig.slice('sha256='.length);

  if (expectedHex.length !== providedHex.length) {
    return false;
  }

  try {
    return crypto.timingSafeEqual(
      Buffer.from(expectedHex, 'hex'),
      Buffer.from(providedHex, 'hex'),
    );
  } catch {
    return false;
  }
}

function githubApiHeaders(bearerToken?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'Brilina-Forge-AI',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }
  return headers;
}

async function githubFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(20_000),
  });
}

/**
 * Exchanges GitHub App JWT for a short-lived Installation Access Token.
 * Cached in memory only on the server; never persisted or returned to clients.
 */
export async function getInstallationAccessToken(
  installationId: number,
  env: GitHubAppEnv = process.env,
): Promise<string> {
  if (!Number.isInteger(installationId) || installationId <= 0) {
    throw new Error('Valid numeric GitHub App installationId is required.');
  }

  const cached = installationTokenCache.get(installationId);
  if (cached && cached.expiresAtMs > Date.now() + 60_000) {
    return cached.token;
  }

  const appId = env.GITHUB_APP_ID?.trim() || '';
  const pem = normalizePrivateKeyPem(env.GITHUB_APP_PRIVATE_KEY);
  if (!appId || !pem) {
    throw new Error(
      'GitHub App credentials (GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY) are not configured on the server.',
    );
  }

  const jwt = createGitHubAppJwt(appId, pem);
  const res = await fetch(
    `https://api.github.com/app/installations/${installationId}/access_tokens`,
    {
      method: 'POST',
      headers: githubApiHeaders(jwt),
    },
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      `Failed to mint GitHub App installation token (${res.status}): ${errText.slice(0, 180)}`,
    );
  }

  const data = (await res.json()) as {
    token?: string;
    expires_at?: string;
  };
  if (!data.token) {
    throw new Error('GitHub App did not return an installation token.');
  }

  const expiresAtMs = data.expires_at
    ? new Date(data.expires_at).getTime()
    : Date.now() + 45 * 60_000;
  installationTokenCache.set(installationId, {
    token: data.token,
    expiresAtMs,
  });
  return data.token;
}

export async function listInstallationMetadata(
  installationId: number,
  env: GitHubAppEnv = process.env,
): Promise<{ accountLogin: string; accountType: string }> {
  const appId = env.GITHUB_APP_ID?.trim() || '';
  const pem = normalizePrivateKeyPem(env.GITHUB_APP_PRIVATE_KEY);
  if (!appId || !pem) {
    return { accountLogin: `installation-${installationId}`, accountType: 'User' };
  }
  const jwt = createGitHubAppJwt(appId, pem);
  const res = await fetch(
    `https://api.github.com/app/installations/${installationId}`,
    { headers: githubApiHeaders(jwt) },
  );
  if (!res.ok) {
    throw new Error(`Could not inspect GitHub installation ${installationId} (${res.status}).`);
  }
  const data = (await res.json()) as {
    account?: { login?: string; type?: string };
  };
  return {
    accountLogin: data.account?.login || `installation-${installationId}`,
    accountType: data.account?.type || 'User',
  };
}

export async function listInstallationRepositories(
  installationId: number,
  env: GitHubAppEnv = process.env,
): Promise<
  Array<{
    fullName: string;
    defaultBranch: string;
    private: boolean;
    description: string;
  }>
> {
  const token = await getInstallationAccessToken(installationId, env);
  const res = await fetch(
    'https://api.github.com/installation/repositories?per_page=100',
    { headers: githubApiHeaders(token) },
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      `Failed to list GitHub installation repositories (${res.status}): ${errText.slice(0, 160)}`,
    );
  }
  const data = (await res.json()) as {
    repositories?: Array<{
      full_name?: string;
      default_branch?: string;
      private?: boolean;
      description?: string | null;
    }>;
  };
  return (data.repositories ?? [])
    .filter((r) => Boolean(r.full_name))
    .map((r) => ({
      fullName: r.full_name!,
      defaultBranch: r.default_branch || 'main',
      private: Boolean(r.private),
      description: r.description || '',
    }));
}

export async function listRepositoryBranches(params: {
  repo: string;
  installationId?: number;
  env?: GitHubAppEnv;
}): Promise<string[]> {
  const parsed = parseSafeGitHubRepo(params.repo);
  if (!parsed) {
    throw new Error('Invalid GitHub repository format. Use owner/repo.');
  }
  const token = params.installationId
    ? await getInstallationAccessToken(params.installationId, params.env)
    : undefined;

  const res = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/branches?per_page=100`,
    { headers: githubApiHeaders(token) },
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      `Failed to list repository branches (${res.status}): ${errText.slice(0, 160)}`,
    );
  }
  const data = (await res.json()) as Array<{ name?: string }>;
  return data.map((b) => b.name || '').filter(Boolean);
}

export async function getRepositoryMetadata(params: {
  repo: string;
  installationId?: number;
  env?: GitHubAppEnv;
}): Promise<{
  fullName: string;
  description: string;
  defaultBranch: string;
  visibility: string;
  language: string | null;
  htmlUrl: string;
  stars: number;
  updatedAt: string;
}> {
  const parsed = parseSafeGitHubRepo(params.repo);
  if (!parsed) throw new Error('Invalid GitHub repository format. Use owner/repo.');
  const token = params.installationId
    ? await getInstallationAccessToken(params.installationId, params.env)
    : undefined;
  const res = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
    { headers: githubApiHeaders(token) },
  );
  if (!res.ok) throw new Error(`GitHub repository lookup failed (${res.status}).`);
  const data = await res.json() as {
    full_name?: string; description?: string | null; default_branch?: string;
    visibility?: string; language?: string | null; html_url?: string;
    stargazers_count?: number; updated_at?: string;
  };
  return {
    fullName: data.full_name || `${parsed.owner}/${parsed.repo}`,
    description: data.description || '',
    defaultBranch: data.default_branch || 'main',
    visibility: data.visibility || 'public',
    language: data.language || null,
    htmlUrl: data.html_url || `https://github.com/${parsed.owner}/${parsed.repo}`,
    stars: data.stargazers_count || 0,
    updatedAt: data.updated_at || '',
  };
}

export async function searchRepositoryCode(params: {
  repo: string;
  query: string;
  installationId?: number;
  env?: GitHubAppEnv;
}): Promise<Array<{ path: string; url: string; repository: string; score: number }>> {
  const parsed = parseSafeGitHubRepo(params.repo);
  if (!parsed) throw new Error('Invalid GitHub repository format. Use owner/repo.');
  const query = params.query.trim();
  if (!query) throw new Error('A code search query is required.');
  const token = params.installationId
    ? await getInstallationAccessToken(params.installationId, params.env)
    : undefined;
  const q = `${query} repo:${parsed.owner}/${parsed.repo}`;
  const res = await fetch(
    `https://api.github.com/search/code?q=${encodeURIComponent(q)}&per_page=10`,
    { headers: { ...githubApiHeaders(token), Accept: 'application/vnd.github.text-match+json' } },
  );
  if (!res.ok) {
    const message = await res.text().catch(() => '');
    throw new Error(`GitHub code search failed (${res.status}): ${message.slice(0, 180)}`);
  }
  const data = await res.json() as {
    items?: Array<{ path?: string; html_url?: string; repository?: { full_name?: string }; score?: number }>;
  };
  return (data.items || []).map((item) => ({
    path: item.path || '',
    url: item.html_url || '',
    repository: item.repository?.full_name || `${parsed.owner}/${parsed.repo}`,
    score: item.score || 0,
  })).filter((item) => item.path);
}

export async function listRepositoryCommits(params: {
  repo: string;
  branch?: string;
  limit?: number;
  installationId?: number;
  env?: GitHubAppEnv;
}): Promise<Array<{ sha: string; message: string; author: string; date: string; url: string }>> {
  const parsed = parseSafeGitHubRepo(params.repo);
  if (!parsed) throw new Error('Invalid GitHub repository format. Use owner/repo.');
  const token = params.installationId
    ? await getInstallationAccessToken(params.installationId, params.env)
    : undefined;
  const query = new URLSearchParams({
    sha: params.branch || 'main',
    per_page: String(Math.min(20, Math.max(1, params.limit || 10))),
  });
  const res = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits?${query}`,
    { headers: githubApiHeaders(token) },
  );
  if (!res.ok) throw new Error(`GitHub commit history failed (${res.status}).`);
  const data = await res.json() as Array<{
    sha?: string; html_url?: string; commit?: { message?: string; author?: { name?: string; date?: string } };
  }>;
  return data.map((item) => ({
    sha: item.sha || '',
    message: (item.commit?.message || '').split('\\n')[0],
    author: item.commit?.author?.name || 'Unknown',
    date: item.commit?.author?.date || '',
    url: item.html_url || '',
  })).filter((item) => item.sha);
}

export async function getRepositoryTree(params: {
  repo: string;
  branch?: string;
  installationId?: number;
  env?: GitHubAppEnv;
}): Promise<{
  repo: string;
  branch: string;
  defaultBranch: string;
  files: Array<{ path: string; type: 'blob' | 'tree'; size?: number }>;
}> {
  const parsed = parseSafeGitHubRepo(params.repo);
  if (!parsed) {
    throw new Error('Invalid GitHub repository format. Use owner/repo.');
  }
  const token = params.installationId
    ? await getInstallationAccessToken(params.installationId, params.env)
    : undefined;

  const repoRes = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
    { headers: githubApiHeaders(token) },
  );
  if (!repoRes.ok) {
    const errText = await repoRes.text().catch(() => '');
    throw new Error(
      repoRes.status === 404
        ? `Repository ${parsed.owner}/${parsed.repo} not found or private (install GitHub App for private repository access).`
        : `GitHub API error (${repoRes.status}): ${errText.slice(0, 160)}`,
    );
  }

  const repoMeta = (await repoRes.json()) as { default_branch?: string };
  const defaultBranch = repoMeta.default_branch || 'main';
  let activeBranch = params.branch?.trim()
    ? validateSafeBranch(params.branch)
    : defaultBranch;

  let treeRes = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/trees/${encodeURIComponent(activeBranch)}?recursive=1`,
    { headers: githubApiHeaders(token) },
  );
  if (treeRes.status === 404 && activeBranch !== defaultBranch) {
    activeBranch = defaultBranch;
    treeRes = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/trees/${encodeURIComponent(activeBranch)}?recursive=1`,
      { headers: githubApiHeaders(token) },
    );
  }
  if (!treeRes.ok) {
    throw new Error(
      `Could not read branch "${activeBranch}" tree (${treeRes.status}).`,
    );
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
    .slice(0, 300);

  return {
    repo: `${parsed.owner}/${parsed.repo}`,
    branch: activeBranch,
    defaultBranch,
    files,
  };
}

export async function getRepositoryFile(params: {
  repo: string;
  path: string;
  branch?: string;
  installationId?: number;
  env?: GitHubAppEnv;
}): Promise<{ path: string; content: string; size: number }> {
  const parsed = parseSafeGitHubRepo(params.repo);
  if (!parsed) {
    throw new Error('Invalid GitHub repository format. Use owner/repo.');
  }
  const safePath = validateSafeGitHubFilePath(params.path);
  if (!safePath) {
    throw new Error('Invalid repository file path.');
  }
  const safeBranch = validateSafeBranch(params.branch);
  const token = params.installationId
    ? await getInstallationAccessToken(params.installationId, params.env)
    : undefined;

  const encodedPath = safePath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');

  const res = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(safeBranch)}`,
    { headers: githubApiHeaders(token) },
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      `GitHub file read error (${res.status}): ${errText.slice(0, 180)}`,
    );
  }

  const data = (await res.json()) as {
    type?: string;
    size?: number;
    encoding?: string;
    content?: string;
    path?: string;
  };
  if (data.type !== 'file' || typeof data.content !== 'string') {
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

/**
 * Safety guard ensuring Brilina Forge AI NEVER commits directly to a repository's
 * default branch or standard protected branch names (`main`, `master`, `production`).
 */
export function assertNonDefaultSafeBranch(
  targetBranch: string,
  defaultBranch: string,
): string {
  const cleaned = validateSafeBranch(targetBranch);
  const protectedNames = new Set([
    defaultBranch.trim(),
    'main',
    'master',
    'production',
    'prod',
  ]);
  if (protectedNames.has(cleaned)) {
    throw new Error(
      `Safety block: cannot write directly to protected/default branch "${cleaned}". Create a working branch first.`,
    );
  }
  return cleaned;
}

export async function commitFilesAndOptionalPullRequest(params: {
  installationId: number;
  repo: string;
  baseBranch: string;
  targetBranch: string;
  commitMessage: string;
  permissionLevel: GitHubPermissionLevel;
  files: Array<{ path: string; content: string }>;
  prTitle?: string;
  prBody?: string;
  expectedHeadSha?: string;
  skipCommitIfHeadMatchesSha?: string;
  existingPrUrl?: string;
  env?: GitHubAppEnv;
}): Promise<{ branch: string; commitSha: string; prUrl?: string }> {
  if (
    params.permissionLevel !== 'branch-commit' &&
    params.permissionLevel !== 'pull-request'
  ) {
    throw new Error(
      `GitHub permission level "${params.permissionLevel}" does not permit branch commits.`,
    );
  }

  const parsed = parseSafeGitHubRepo(params.repo);
  if (!parsed) {
    throw new Error('Invalid GitHub repository format.');
  }
  if (params.files.length === 0) {
    throw new Error('At least one file change is required for commit.');
  }

  const token = await getInstallationAccessToken(
    params.installationId,
    params.env,
  );
  const headers = {
    ...githubApiHeaders(token),
    'Content-Type': 'application/json',
  };

  // 1. Inspect repo to verify real default branch
  const repoRes = await githubFetch(
    `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
    { headers },
  );
  if (!repoRes.ok) {
    throw new Error(`Cannot inspect GitHub repo (${repoRes.status}).`);
  }
  const repoMeta = (await repoRes.json()) as { default_branch?: string };
  const defaultBranch = repoMeta.default_branch || 'main';
  const safeBaseBranch = validateSafeBranch(params.baseBranch || defaultBranch);
  const safeTargetBranch = assertNonDefaultSafeBranch(
    params.targetBranch,
    defaultBranch,
  );

  // 2. Get base branch commit & tree SHA
  const baseRefRes = await githubFetch(
    `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/ref/heads/${encodeURIComponent(safeBaseBranch)}`,
    { headers },
  );
  if (!baseRefRes.ok) {
    throw new Error(
      `Base branch "${safeBaseBranch}" not found (${baseRefRes.status}).`,
    );
  }
  const baseRef = (await baseRefRes.json()) as { object?: { sha?: string } };
  const baseCommitSha = baseRef.object?.sha;
  if (!baseCommitSha) {
    throw new Error('Base branch ref did not include a commit SHA.');
  }

  const baseCommitRes = await githubFetch(
    `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/commits/${baseCommitSha}`,
    { headers },
  );
  const baseCommitData = (await baseCommitRes.json()) as {
    tree?: { sha?: string };
  };
  const baseTreeSha = baseCommitData.tree?.sha;
  if (!baseTreeSha) {
    throw new Error('Could not resolve base tree SHA.');
  }

  // 3. Create or verify non-default working branch + CAS expected head check
  const existingTargetRes = await githubFetch(
    `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/ref/heads/${encodeURIComponent(safeTargetBranch)}`,
    { headers },
  );
  let parentCommitSha = baseCommitSha;
  let parentTreeSha = baseTreeSha;
  let commitSha: string | undefined;

  if (existingTargetRes.ok) {
    const existingData = (await existingTargetRes.json()) as {
      object?: { sha?: string };
    };
    if (existingData.object?.sha) {
      parentCommitSha = existingData.object.sha;
      if (
        params.expectedHeadSha &&
        parentCommitSha !== params.expectedHeadSha &&
        parentCommitSha !== params.skipCommitIfHeadMatchesSha
      ) {
        throw new Error(
          `Expected head SHA conflict on "${safeTargetBranch}": expected ${params.expectedHeadSha}, got ${parentCommitSha}.`,
        );
      }
      if (
        params.skipCommitIfHeadMatchesSha &&
        parentCommitSha === params.skipCommitIfHeadMatchesSha
      ) {
        commitSha = parentCommitSha;
      } else {
        const cRes = await githubFetch(
          `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/commits/${parentCommitSha}`,
          { headers },
        );
        const cData = (await cRes.json()) as { tree?: { sha?: string } };
        if (cData.tree?.sha) parentTreeSha = cData.tree.sha;
      }
    }
  } else {
    if (params.expectedHeadSha) {
      throw new Error(
        `Expected head SHA conflict: branch "${safeTargetBranch}" no longer exists.`,
      );
    }
    const createRefRes = await githubFetch(
      `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/refs`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          ref: `refs/heads/${safeTargetBranch}`,
          sha: baseCommitSha,
        }),
      },
    );
    if (!createRefRes.ok) {
      const errText = await createRefRes.text().catch(() => '');
      throw new Error(
        `Failed creating branch "${safeTargetBranch}" (${createRefRes.status}): ${errText.slice(0, 160)}`,
      );
    }
  }

  // 4 & 5. Create blobs, tree, commit & fast-forward branch ref unless already committed
  if (!commitSha) {
    const treeEntries: Array<{
      path: string;
      mode: '100644';
      type: 'blob';
      sha: string;
    }> = [];

    for (const file of params.files) {
      const safePath = validateSafeGitHubFilePath(file.path);
      if (!safePath) {
        throw new Error(`Invalid file path in commit: ${file.path}`);
      }
      const blobRes = await githubFetch(
        `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/blobs`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            content: file.content,
            encoding: 'utf-8',
          }),
        },
      );
      if (!blobRes.ok) {
        throw new Error(`Failed creating git blob for ${safePath}.`);
      }
      const blob = (await blobRes.json()) as { sha?: string };
      if (!blob.sha) {
        throw new Error(`GitHub did not return blob SHA for ${safePath}.`);
      }
      treeEntries.push({
        path: safePath,
        mode: '100644',
        type: 'blob',
        sha: blob.sha,
      });
    }

    const newTreeRes = await githubFetch(
      `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/trees`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          base_tree: parentTreeSha,
          tree: treeEntries,
        }),
      },
    );
    if (!newTreeRes.ok) {
      throw new Error(`Failed creating git tree (${newTreeRes.status}).`);
    }
    const newTree = (await newTreeRes.json()) as { sha?: string };
    if (!newTree.sha) {
      throw new Error('GitHub did not return tree SHA.');
    }

    const newCommitRes = await githubFetch(
      `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/commits`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          message: params.commitMessage,
          tree: newTree.sha,
          parents: [parentCommitSha],
        }),
      },
    );
    if (!newCommitRes.ok) {
      throw new Error(`Failed creating git commit (${newCommitRes.status}).`);
    }
    const newCommit = (await newCommitRes.json()) as { sha?: string };
    if (!newCommit.sha) {
      throw new Error('GitHub did not return commit SHA.');
    }

    const updateRefRes = await githubFetch(
      `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/refs/heads/${encodeURIComponent(safeTargetBranch)}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ sha: newCommit.sha, force: false }),
      },
    );
    if (!updateRefRes.ok) {
      throw new Error(`Failed updating branch ref (${updateRefRes.status}).`);
    }
    commitSha = newCommit.sha;
  }

  // 6. Optionally open a Pull Request when permissionLevel === 'pull-request' (never auto-merge)
  let prUrl: string | undefined = params.existingPrUrl;
  if (params.permissionLevel === 'pull-request' && !prUrl) {
    const existingPrRes = await githubFetch(
      `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/pulls?state=open&head=${encodeURIComponent(`${parsed.owner}:${safeTargetBranch}`)}&base=${encodeURIComponent(safeBaseBranch)}`,
      { headers },
    );
    if (existingPrRes.ok) {
      const existingPrs = (await existingPrRes.json()) as Array<{ html_url?: string }>;
      if (existingPrs[0]?.html_url) {
        prUrl = existingPrs[0].html_url;
      }
    }

    if (!prUrl) {
      const prRes = await githubFetch(
        `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/pulls`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            title: params.prTitle || params.commitMessage,
            head: safeTargetBranch,
            base: safeBaseBranch,
            body:
              params.prBody ||
              'Automated Pull Request created by Brilina Forge AI after explicit user approval.',
          }),
        },
      );
      if (!prRes.ok) {
        const errText = await prRes.text().catch(() => '');
        throw new Error(
          `Commit succeeded on ${safeTargetBranch}, but Pull Request creation failed (${prRes.status}): ${errText.slice(0, 160)}`,
        );
      }
      const prData = (await prRes.json()) as { html_url?: string };
      prUrl = prData.html_url;
    }
  }

  return {
    branch: safeTargetBranch,
    commitSha,
    prUrl,
  };
}
