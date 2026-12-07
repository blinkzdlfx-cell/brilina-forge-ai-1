import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Database,
  FileCode2,
  FolderGit2,
  GitBranch,
  Loader2,
  Plus,
  Search,
} from 'lucide-react';
import {
  fetchGitHubFileContent,
  fetchGitHubOAuthUrl,
  fetchGitHubRepoTree,
  indexKnowledgeDocument,
  type GitHubTreeItem,
} from '../lib/gemini';
import type { Attachment, GitHubConfig } from '../lib/types';
import { cn } from '../lib/utils';
import type { KnowledgeChunk } from '../lib/vectorUtils';
import { Button } from './ui/button';

interface GitHubSettingsSectionProps {
  config: GitHubConfig;
  oauthConfigured: boolean;
  authToken: string | null;
  onUpdateConfig: (next: GitHubConfig) => void;
  onAttachFile: (attachment: Attachment) => void;
  onIndexChunks: (chunks: KnowledgeChunk[]) => void;
}

const CODEX_WORKFLOW_YAML = `name: Brilina Forge Codex Review
on:
  pull_request:
    types: [opened, synchronize]

jobs:
  ai-review:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      - name: Run Brilina Forge PR Check
        env:
          BRILINA_ENDPOINT: \${{ secrets.BRILINA_WORKER_URL }}
        run: |
          git diff origin/\${{ github.base_ref }}...HEAD > pr.diff
          curl -sS -X POST "$BRILINA_ENDPOINT/api/chat/stream" \\
            -H "Content-Type: application/json" \\
            -d '{"model":"gemini-4-hydrogen","messages":[{"role":"user","content":"Review this PR diff for bugs and security risks."}]}'`;

export function GitHubSettingsSection({
  config,
  oauthConfigured,
  authToken,
  onUpdateConfig,
  onAttachFile,
  onIndexChunks,
}: GitHubSettingsSectionProps) {
  const [repoInput, setRepoInput] = useState(config.repo);
  const [branchInput, setBranchInput] = useState(config.branch || 'main');
  const [treeFiles, setTreeFiles] = useState<GitHubTreeItem[]>([]);
  const [fileFilter, setFileFilter] = useState('');
  const [loadingTree, setLoadingTree] = useState(false);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [workflowCopied, setWorkflowCopied] = useState(false);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const origin = event.origin || '';
      if (!origin.endsWith('.run.app') && !origin.includes('localhost')) {
        return;
      }
      if (event.data?.type === 'GITHUB_OAUTH_SUCCESS') {
        const username =
          typeof event.data.username === 'string'
            ? event.data.username
            : 'github-user';
        onUpdateConfig({
          ...config,
          oauthConnected: true,
          username,
        });
        setStatusMessage(`Connected to GitHub as @${username}.`);
        setError(null);
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [config, onUpdateConfig]);

  const handleConnectOAuth = async () => {
    setError(null);
    setStatusMessage(null);
    try {
      const { url } = await fetchGitHubOAuthUrl(authToken);
      const popup = window.open(
        url,
        'github_oauth_popup',
        'width=640,height=720',
      );
      if (!popup) {
        setError('Popup was blocked. Please allow popups for this preview site.');
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'GitHub OAuth is not available.',
      );
    }
  };

  const handleLoadRepoTree = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!repoInput.trim()) return;
    setLoadingTree(true);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await fetchGitHubRepoTree({
        repo: repoInput.trim(),
        branch: branchInput.trim() || undefined,
        authToken,
      });
      setRepoInput(res.repo);
      setBranchInput(res.branch);
      setTreeFiles(res.files);
      onUpdateConfig({
        ...config,
        repo: res.repo,
        branch: res.branch,
      });
      setStatusMessage(
        `Loaded ${res.files.length} files from ${res.repo}@${res.branch}.`,
      );
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Failed to load repository.',
      );
    } finally {
      setLoadingTree(false);
    }
  };

  const handleAttachOrIndexFile = async (
    filePath: string,
    action: 'attach' | 'index',
  ) => {
    const activeRepo = repoInput.trim() || config.repo;
    if (!activeRepo) return;
    setBusyPath(`${action}:${filePath}`);
    setError(null);
    setStatusMessage(null);
    try {
      const data = await fetchGitHubFileContent({
        repo: activeRepo,
        path: filePath,
        branch: branchInput.trim() || config.branch || 'main',
        authToken,
      });

      if (action === 'attach') {
        onAttachFile({
          id: `gh-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: `${activeRepo}:${data.path}`,
          mimeType: 'text/plain',
          size: data.size,
          kind: 'github',
          textContent: data.content,
        });
        setStatusMessage(`Attached ${data.path} to chat context.`);
      } else {
        const indexed = await indexKnowledgeDocument({
          title: `${activeRepo}/${data.path}`,
          source: 'github',
          content: data.content,
          authToken,
        });
        onIndexChunks(indexed.chunks);
        setStatusMessage(
          `Indexed ${indexed.chunks.length} vector chunks from ${data.path}.`,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'File operation failed.');
    } finally {
      setBusyPath(null);
    }
  };

  const filteredFiles = useMemo(() => {
    const q = fileFilter.trim().toLowerCase();
    if (!q) return treeFiles.slice(0, 40);
    return treeFiles
      .filter((f) => f.path.toLowerCase().includes(q))
      .slice(0, 40);
  }, [treeFiles, fileFilter]);

  const handleCopyWorkflow = async () => {
    try {
      await navigator.clipboard.writeText(CODEX_WORKFLOW_YAML);
      setWorkflowCopied(true);
      setTimeout(() => setWorkflowCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  return (
    <div className="space-y-4">
      {/* OAuth & Public Repo Header */}
      <div className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-sm font-medium text-white flex items-center gap-2">
              <FolderGit2 className="h-4 w-4 text-[#2f7bff]" />
              <span>GitHub Repository &amp; Codex Coding</span>
            </p>
            <p className="mt-0.5 text-xs text-zinc-400">
              {config.oauthConnected
                ? `OAuth connected as @${config.username || 'github'} (private + public repos)`
                : oauthConfigured
                  ? 'Connect GitHub OAuth for private repos, or enter any public owner/repo below.'
                  : 'Public repos work instantly via owner/repo. Add GITHUB_CLIENT_ID & GITHUB_CLIENT_SECRET in Secrets for private repos.'}
            </p>
          </div>
          <Button
            type="button"
            variant={config.oauthConnected ? 'secondary' : 'outline'}
            size="sm"
            onClick={handleConnectOAuth}
            className="gap-1.5 text-xs shrink-0"
          >
            <FolderGit2 className="h-3.5 w-3.5" />
            <span>
              {config.oauthConnected ? 'Reconnect GitHub' : 'Connect GitHub OAuth'}
            </span>
          </Button>
        </div>

        <form
          onSubmit={handleLoadRepoTree}
          className="grid grid-cols-1 gap-2 sm:grid-cols-12"
        >
          <input
            type="text"
            value={repoInput}
            onChange={(e) => setRepoInput(e.target.value)}
            placeholder="owner/repo (e.g. googleapis/js-genai)"
            aria-label="GitHub repository owner and name"
            className="h-9 rounded-lg border border-zinc-800 bg-black px-3 text-sm text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none sm:col-span-6"
          />
          <div className="relative sm:col-span-3">
            <GitBranch className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-zinc-500" />
            <input
              type="text"
              value={branchInput}
              onChange={(e) => setBranchInput(e.target.value)}
              placeholder="main"
              aria-label="GitHub branch"
              className="h-9 w-full rounded-lg border border-zinc-800 bg-black pl-8 pr-2.5 text-sm text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
            />
          </div>
          <Button
            type="submit"
            size="sm"
            disabled={loadingTree || !repoInput.trim()}
            className="h-9 gap-1.5 sm:col-span-3"
          >
            {loadingTree ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Search className="h-3.5 w-3.5" />
            )}
            <span>Load Repo</span>
          </Button>
        </form>

        {/* Codex Access Mode */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span className="text-xs text-zinc-400">
            Assistant coding mode:
          </span>
          <div className="flex items-center rounded-lg border border-zinc-800 bg-black p-0.5">
            <button
              type="button"
              onClick={() =>
                onUpdateConfig({ ...config, accessMode: 'read-only' })
              }
              className={cn(
                'rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer',
                config.accessMode === 'read-only'
                  ? 'bg-zinc-800 text-white'
                  : 'text-zinc-400 hover:text-zinc-200',
              )}
            >
              Read-only Context
            </button>
            <button
              type="button"
              onClick={() =>
                onUpdateConfig({ ...config, accessMode: 'patch-pr' })
              }
              className={cn(
                'rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer',
                config.accessMode === 'patch-pr'
                  ? 'bg-zinc-800 text-white'
                  : 'text-zinc-400 hover:text-zinc-200',
              )}
            >
              Patch / PR Mode
            </button>
          </div>
        </div>
      </div>

      {statusMessage && (
        <p className="text-xs text-emerald-400">{statusMessage}</p>
      )}
      {error && <p className="text-xs text-red-400">{error}</p>}

      {/* File Tree Explorer */}
      {treeFiles.length > 0 && (
        <div className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-3.5 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-zinc-300">
              Repository Files ({treeFiles.length})
            </p>
            <input
              type="search"
              value={fileFilter}
              onChange={(e) => setFileFilter(e.target.value)}
              placeholder="Filter paths..."
              aria-label="Filter repository files"
              className="h-7 w-44 rounded-lg border border-zinc-800 bg-black px-2.5 text-xs text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
            />
          </div>

          <ul className="max-h-48 overflow-y-auto divide-y divide-zinc-900 rounded-lg border border-zinc-800 bg-black">
            {filteredFiles.map((item) => (
              <li
                key={item.path}
                className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
              >
                <span className="flex min-w-0 items-center gap-2 font-mono text-zinc-300">
                  <FileCode2 className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                  <span className="truncate">{item.path}</span>
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    disabled={busyPath !== null}
                    onClick={() => handleAttachOrIndexFile(item.path, 'attach')}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-800 px-2 py-0.5 text-[11px] text-zinc-200 hover:bg-zinc-800 cursor-pointer disabled:opacity-50"
                  >
                    {busyPath === `attach:${item.path}` ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Plus className="h-3 w-3" />
                    )}
                    <span>Attach</span>
                  </button>
                  <button
                    type="button"
                    disabled={busyPath !== null}
                    onClick={() => handleAttachOrIndexFile(item.path, 'index')}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-800 px-2 py-0.5 text-[11px] text-[#5b9bff] hover:bg-zinc-800 cursor-pointer disabled:opacity-50"
                  >
                    {busyPath === `index:${item.path}` ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Database className="h-3 w-3" />
                    )}
                    <span>Index RAG</span>
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Codex-style PR Review GitHub Action Template */}
      <div className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-3.5 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-medium text-zinc-200">
            GitHub Actions PR Review Workflow (Codex-style CI)
          </p>
          <button
            type="button"
            onClick={handleCopyWorkflow}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-800 hover:text-white cursor-pointer"
          >
            {workflowCopied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-400" />
                <span>Copied YAML</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                <span>Copy .yml</span>
              </>
            )}
          </button>
        </div>
        <pre className="max-h-32 overflow-auto rounded-lg border border-zinc-800 bg-black p-2.5 font-mono text-[11px] leading-relaxed text-zinc-400">
          {CODEX_WORKFLOW_YAML}
        </pre>
      </div>
    </div>
  );
}
