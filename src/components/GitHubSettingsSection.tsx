import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Database,
  ExternalLink,
  FileCode2,
  FolderGit2,
  GitBranch,
  Link2,
  Loader2,
  Plus,
  Search,
  ShieldAlert,
} from 'lucide-react';
import {
  fetchGitHubBranches,
  fetchGitHubFileContent,
  fetchGitHubInstallations,
  fetchGitHubInstallRepos,
  fetchGitHubRepoTree,
  indexKnowledgeDocument,
  linkGitHubInstallation,
  unlinkGitHubInstallation,
  type GitHubTreeItem,
} from '../lib/gemini';
import type {
  Attachment,
  GitHubConfig,
  GitHubInstallationRecord,
  GitHubPermissionLevel,
} from '../lib/types';
import { cn } from '../lib/utils';
import type { KnowledgeChunk } from '../lib/vectorUtils';
import { Button } from './ui/button';

interface GitHubSettingsSectionProps {
  config: GitHubConfig;
  githubAppStatus?: {
    configured: boolean;
    appSlug?: string;
    webhookConfigured: boolean;
    installUrl?: string;
  };
  authToken: string | null;
  onUpdateConfig: (next: GitHubConfig) => void;
  onAttachFile: (attachment: Attachment) => void;
  onIndexChunks: (chunks: KnowledgeChunk[]) => void;
}

const PERMISSION_LEVELS: Array<{
  id: GitHubPermissionLevel;
  label: string;
  description: string;
}> = [
  {
    id: 'read-only',
    label: 'Read-only',
    description: 'Inspect trees & files for answers only',
  },
  {
    id: 'propose-changes',
    label: 'Propose Changes',
    description: 'Draft unified diffs in chat without writing to GitHub',
  },
  {
    id: 'branch-commit',
    label: 'Branch Commit (Approval)',
    description: 'Create non-default branch + commit ONLY after approval',
  },
  {
    id: 'pull-request',
    label: 'Pull Request (Approval)',
    description: 'Commit on working branch + open PR ONLY after approval',
  },
];

export function GitHubSettingsSection({
  config,
  githubAppStatus,
  authToken,
  onUpdateConfig,
  onAttachFile,
  onIndexChunks,
}: GitHubSettingsSectionProps) {
  const [installationIdInput, setInstallationIdInput] = useState(
    config.installationId ? String(config.installationId) : '',
  );
  const [installations, setInstallations] = useState<GitHubInstallationRecord[]>([]);
  const [installRepos, setInstallRepos] = useState<
    Array<{ fullName: string; defaultBranch: string; private: boolean }>
  >([]);
  const [branches, setBranches] = useState<string[]>([]);
  const [repoInput, setRepoInput] = useState(config.repo);
  const [branchInput, setBranchInput] = useState(config.branch || 'main');
  const [treeFiles, setTreeFiles] = useState<GitHubTreeItem[]>([]);
  const [fileFilter, setFileFilter] = useState('');
  const [loadingTree, setLoadingTree] = useState(false);
  const [linkingInstall, setLinkingInstall] = useState(false);
  const [disconnectingInstallation, setDisconnectingInstallation] = useState<number | null>(null);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!authToken) return;
    void fetchGitHubInstallations(authToken).then((list) => {
      setInstallations(list);
      if (list[0] && !config.installationId) {
        setInstallationIdInput(String(list[0].installationId));
        onUpdateConfig({
          ...config,
          installationId: list[0].installationId,
          accountLogin: list[0].accountLogin,
          appInstalled: true,
          repo: config.repo || list[0].selectedRepo || '',
          branch: config.branch || list[0].defaultBranch || 'main',
          accessMode: list[0].permissionLevel,
        });
      }
      const activeInstallation = list.find((item) => item.installationId === config.installationId) || list[0];
      if (activeInstallation) {
        void fetchGitHubInstallRepos(authToken, activeInstallation.installationId)
          .then(setInstallRepos)
          .catch((err) => setError(err instanceof Error ? err.message : 'Failed loading GitHub repositories.'));
      }
    });
  }, [authToken]);

  const handleLinkInstallation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authToken) {
      setError('Sign in with Supabase Auth first to link a GitHub App installation.');
      return;
    }
    const num = Number(installationIdInput.trim());
    if (!Number.isInteger(num) || num <= 0) {
      setError('Enter the numeric GitHub App Installation ID from GitHub URL.');
      return;
    }
    setLinkingInstall(true);
    setError(null);
    setStatusMessage(null);
    try {
      const record = await linkGitHubInstallation(authToken, {
        installationId: num,
        selectedRepo: repoInput.trim() || undefined,
        defaultBranch: branchInput.trim() || 'main',
        permissionLevel: config.accessMode,
      });
      setInstallations((prev) => [
        record,
        ...prev.filter((i) => i.installationId !== record.installationId),
      ]);
      onUpdateConfig({
        ...config,
        installationId: record.installationId,
        accountLogin: record.accountLogin,
        appInstalled: true,
      });

      const repos = await fetchGitHubInstallRepos(
        authToken,
        record.installationId,
      );
      setInstallRepos(repos);
      if (repos[0] && !repoInput.trim()) {
        setRepoInput(repos[0].fullName);
        setBranchInput(repos[0].defaultBranch);
      }
      setStatusMessage(
        `Linked GitHub App installation #${record.installationId} (@${record.accountLogin}, ${repos.length} accessible repo(s)).`,
      );
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Failed linking installation.',
      );
    } finally {
      setLinkingInstall(false);
    }
  };

  const handleDisconnectInstallation = async (installation: GitHubInstallationRecord) => {
    if (!authToken) {
      setError('Sign in before disconnecting a GitHub account.');
      return;
    }
    setDisconnectingInstallation(installation.installationId);
    setError(null);
    setStatusMessage(null);
    try {
      await unlinkGitHubInstallation(authToken, installation.installationId);
      const remaining = installations.filter((item) => item.installationId !== installation.installationId);
      setInstallations(remaining);
      setInstallRepos([]);
      setTreeFiles([]);
      if (config.installationId === installation.installationId) {
        const fallback = remaining[0];
        onUpdateConfig({
          ...config,
          installationId: fallback?.installationId,
          accountLogin: fallback?.accountLogin,
          appInstalled: Boolean(fallback),
          repo: fallback?.selectedRepo || '',
          branch: fallback?.defaultBranch || 'main',
          accessMode: fallback?.permissionLevel || 'read-only',
        });
        setInstallationIdInput(fallback ? String(fallback.installationId) : '');
        setRepoInput(fallback?.selectedRepo || '');
        setBranchInput(fallback?.defaultBranch || 'main');
        if (fallback) {
          const repos = await fetchGitHubInstallRepos(authToken, fallback.installationId).catch(() => []);
          setInstallRepos(repos);
        }
      }
      setStatusMessage(`Disconnected @${installation.accountLogin} from Brilina Forge. To revoke the GitHub App itself, use Manage or uninstall on GitHub.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed disconnecting GitHub account.');
    } finally {
      setDisconnectingInstallation(null);
    }
  };

  const handleLoadRepoTree = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!repoInput.trim()) return;
    setLoadingTree(true);
    setError(null);
    setStatusMessage(null);
    try {
      const [res, branchList] = await Promise.all([
        fetchGitHubRepoTree({
          repo: repoInput.trim(),
          branch: branchInput.trim() || undefined,
          installationId: config.installationId,
          authToken,
        }),
        fetchGitHubBranches(
          repoInput.trim(),
          authToken,
          config.installationId,
        ).catch(() => []),
      ]);
      setRepoInput(res.repo);
      setBranchInput(res.branch);
      setBranches(branchList);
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
        installationId: config.installationId,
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

  return (
    <div className="space-y-4">
      {/* GitHub App Installation Card */}
      <div className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-3.5 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="text-sm font-medium text-white flex items-center gap-2">
              <FolderGit2 className="h-4 w-4 text-[#2f7bff]" />
              <span>GitHub App Installation</span>
            </p>
            <p className="mt-0.5 text-xs text-zinc-400">
              {config.appInstalled && config.installationId
                ? `Linked Installation #${config.installationId}${config.accountLogin ? ` (@${config.accountLogin})` : ''} · Short-lived installation tokens stay server-side.`
                : githubAppStatus?.configured
                  ? 'Install the Brilina Forge GitHub App, then link your Installation ID for private repo access and approval-gated branch/PR workflows.'
                  : 'Public repos work directly below. Configure GITHUB_APP_ID, GITHUB_APP_SLUG, GITHUB_APP_PRIVATE_KEY, and GITHUB_WEBHOOK_SECRET on the server for private repos & PR automation.'}
            </p>
          </div>
          {githubAppStatus?.installUrl && (
            <a
              href={githubAppStatus.installUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 text-xs font-medium text-white hover:bg-zinc-800 whitespace-nowrap"
            >
              <span>{installations.length > 0 ? 'Add another account' : 'Connect GitHub'}</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          )}
          <a
            href="https://github.com/settings/installations"
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-800 px-3 text-xs font-medium text-zinc-300 hover:bg-zinc-800 hover:text-white whitespace-nowrap"
          >
            <span>Manage or uninstall</span>
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
          <p className="w-full text-[11px] leading-relaxed text-zinc-500">
            Disconnect removes an account link from Brilina Forge. Uninstalling the GitHub App revokes its repository access on GitHub.
          </p>
        </div>

        <form onSubmit={handleLinkInstallation} className="flex flex-wrap gap-2">
          <input
            type="text"
            inputMode="numeric"
            value={installationIdInput}
            onChange={(e) => setInstallationIdInput(e.target.value)}
            placeholder="GitHub App Installation ID (e.g. 58291042)"
            aria-label="GitHub App Installation ID"
            className="h-9 flex-1 min-w-[200px] rounded-lg border border-zinc-800 bg-black px-3 text-xs text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
          />
          <Button
            type="submit"
            variant="secondary"
            size="sm"
            disabled={linkingInstall || !authToken || !installationIdInput.trim()}
            className="h-9 gap-1.5 text-xs"
          >
            {linkingInstall ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Link2 className="h-3.5 w-3.5" />
            )}
            <span>Link Installation</span>
          </Button>
        </form>

        {installations.length > 0 && (
          <div className="space-y-2">
            <p className="text-xs font-medium text-zinc-300">Connected GitHub accounts</p>
            <div className="space-y-1.5">
              {installations.map((inst) => (
                <div key={inst.id} className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setInstallationIdInput(String(inst.installationId));
                      setRepoInput(inst.selectedRepo || '');
                      setBranchInput(inst.defaultBranch || 'main');
                      onUpdateConfig({
                        ...config,
                        installationId: inst.installationId,
                        accountLogin: inst.accountLogin,
                        appInstalled: true,
                        repo: inst.selectedRepo || '',
                        branch: inst.defaultBranch || 'main',
                        accessMode: inst.permissionLevel,
                      });
                      if (authToken) {
                        void fetchGitHubInstallRepos(authToken, inst.installationId)
                          .then(setInstallRepos)
                          .catch((err) => setError(err instanceof Error ? err.message : 'Failed loading account repositories.'));
                      }
                    }}
                    className={cn(
                      'min-w-0 flex-1 rounded-lg border px-3 py-2 text-left text-xs transition-colors',
                      config.installationId === inst.installationId
                        ? 'border-[#2f7bff] bg-[#2f7bff]/10 text-white'
                        : 'border-zinc-800 bg-black text-zinc-400 hover:text-white',
                    )}
                  >
                    <span className="block truncate font-medium">@{inst.accountLogin}</span>
                    <span className="mt-0.5 block text-[10px] text-zinc-500">Installation #{inst.installationId} · {inst.accountType}</span>
                  </button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={disconnectingInstallation !== null}
                    onClick={() => void handleDisconnectInstallation(inst)}
                    className="h-8 shrink-0 px-2 text-xs text-zinc-400 hover:text-red-400"
                  >
                    {disconnectingInstallation === inst.installationId ? 'Disconnecting…' : 'Disconnect'}
                  </Button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-3.5">
        <p className="text-sm font-medium text-zinc-100">GitHub workspace skill</p>
        <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
          When a GitHub repository is connected, Brilina can inspect relevant files before answering, follow the repository's conventions, and respect the selected access level. Repository writes must go through the application's approval flow.
        </p>
      </div>

      {/* Repository & Branch Explorer */}
      <div className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-3.5 space-y-3">
        {installRepos.length > 0 && (
          <div className="space-y-1">
            <label className="block text-xs font-medium text-zinc-300">
              Installation Repositories
            </label>
            <select
              value={repoInput}
              onChange={(e) => {
                const chosen = installRepos.find(
                  (r) => r.fullName === e.target.value,
                );
                setRepoInput(e.target.value);
                if (chosen) setBranchInput(chosen.defaultBranch);
              }}
              className="h-9 w-full rounded-lg border border-zinc-800 bg-black px-3 text-xs text-white focus:border-zinc-700 focus:outline-none"
            >
              <option value="">Select repository...</option>
              {installRepos.map((r) => (
                <option key={r.fullName} value={r.fullName}>
                  {r.fullName} {r.private ? '(private)' : '(public)'}
                </option>
              ))}
            </select>
          </div>
        )}

        <form
          onSubmit={handleLoadRepoTree}
          className="grid grid-cols-1 gap-2 sm:grid-cols-12"
        >
          <input
            type="text"
            value={repoInput}
            onChange={(e) => setRepoInput(e.target.value)}
            placeholder="owner/repo (e.g. blinkzdlfx-cell/brilina-forge-ai-1)"
            aria-label="GitHub repository owner and name"
            className="h-9 rounded-lg border border-zinc-800 bg-black px-3 text-sm text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none sm:col-span-6"
          />
          <div className="relative sm:col-span-3">
            <GitBranch className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-zinc-500" />
            {branches.length > 0 ? (
              <select
                value={branchInput}
                onChange={(e) => setBranchInput(e.target.value)}
                aria-label="GitHub branch"
                className="h-9 w-full rounded-lg border border-zinc-800 bg-black pl-8 pr-2 text-sm text-white focus:border-zinc-700 focus:outline-none"
              >
                {branches.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                value={branchInput}
                onChange={(e) => setBranchInput(e.target.value)}
                placeholder="main"
                aria-label="GitHub branch"
                className="h-9 w-full rounded-lg border border-zinc-800 bg-black pl-8 pr-2.5 text-sm text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
              />
            )}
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

        {/* Permission Level Selector */}
        <div className="space-y-2 pt-1">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-zinc-300">
              GitHub access level
            </span>
            <span className="text-[11px] text-amber-400 flex items-center gap-1">
              <ShieldAlert className="h-3 w-3" />
              <span>Default branch protected</span>
            </span>
          </div>
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            {PERMISSION_LEVELS.map((lvl) => (
              <button
                key={lvl.id}
                type="button"
                onClick={() => onUpdateConfig({ ...config, accessMode: lvl.id })}
                className={cn(
                  'rounded-lg border p-2.5 text-left transition-colors cursor-pointer',
                  config.accessMode === lvl.id
                    ? 'border-[#2f7bff] bg-[#2f7bff]/10'
                    : 'border-zinc-800 bg-black hover:border-zinc-700',
                )}
              >
                <p className="text-xs font-medium text-white">{lvl.label}</p>
                <p className="mt-0.5 text-[11px] text-zinc-400">
                  {lvl.description}
                </p>
              </button>
            ))}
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
                    <span>Add to knowledge</span>
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

    </div>
  );
}
