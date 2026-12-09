import React, { useEffect, useMemo, useState } from 'react';
import {
  Check, ExternalLink, FileCode2, Folder, FolderGit2,
  GitBranch, Loader2, Plus, RefreshCw, Search, ShieldCheck, Unplug,
} from 'lucide-react';
import {
  fetchGitHubBranches,
  fetchGitHubFileContent,
  fetchGitHubInstallations,
  fetchGitHubInstallRepos,
  fetchGitHubRepoTree,
  indexKnowledgeDocument,
  unlinkGitHubInstallation,
  type GitHubTreeItem,
} from '../lib/gemini';
import type {
  Attachment, GitHubConfig, GitHubInstallationRecord, GitHubPermissionLevel,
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
    oauthConfigured?: boolean;
    installUrl?: string;
  };
  authToken: string | null;
  onUpdateConfig: (next: GitHubConfig) => void;
  onAttachFile: (attachment: Attachment) => void;
  onIndexChunks: (chunks: KnowledgeChunk[]) => void;
}

const ACCESS_OPTIONS: Array<{ value: GitHubPermissionLevel; label: string; description: string }> = [
  { value: 'read-only', label: 'Read only', description: 'Search and inspect repositories.' },
  { value: 'propose-changes', label: 'Suggest changes', description: 'Prepare patches without writing to GitHub.' },
  { value: 'branch-commit', label: 'Commit to working branch', description: 'Write only after you review and approve the proposed changes.' },
  { value: 'pull-request', label: 'Create pull requests', description: 'Commit to a working branch and open a PR after approval.' },
];

export function GitHubSettingsSection({
  config, githubAppStatus, authToken, onUpdateConfig, onAttachFile, onIndexChunks,
}: GitHubSettingsSectionProps) {
  const [installations, setInstallations] = useState<GitHubInstallationRecord[]>([]);
  const [repositories, setRepositories] = useState<Array<{ fullName: string; defaultBranch: string; private: boolean; description: string }>>([]);
  const [branches, setBranches] = useState<string[]>([]);
  const [files, setFiles] = useState<GitHubTreeItem[]>([]);
  const [repo, setRepo] = useState(config.repo);
  const [branch, setBranch] = useState(config.branch || 'main');
  const [filter, setFilter] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [disconnecting, setDisconnecting] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const activeInstallation = installations.find((item) => item.installationId === config.installationId);

  useEffect(() => {
    if (!authToken) return;
    void fetchGitHubInstallations(authToken).then((items) => {
      setInstallations(items);
      const active = items.find((item) => item.installationId === config.installationId) || items[0];
      if (active) {
        void fetchGitHubInstallRepos(authToken, active.installationId).then(setRepositories).catch((err) => setError(err instanceof Error ? err.message : 'Could not load repositories.'));
        if (!config.installationId) {
          onUpdateConfig({ ...config, installationId: active.installationId, accountLogin: active.accountLogin, appInstalled: true, repo: active.selectedRepo || '', branch: active.defaultBranch || 'main' });
          setRepo(active.selectedRepo || '');
          setBranch(active.defaultBranch || 'main');
        }
      }
    }).catch((err) => setError(err instanceof Error ? err.message : 'Could not load GitHub connections.'));
  // Load once for the current signed-in session; account selection is handled below.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authToken]);

  const startInstall = async () => {
    if (!githubAppStatus?.installUrl || !authToken) return;
    setError(null);
    try {
      const response = await fetch('/api/github/app/install-state', {
        method: 'POST',
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const data = await response.json() as { state?: string; error?: string };
      if (!response.ok || !data.state) throw new Error(data.error || 'Could not start GitHub authorization.');
      const separator = githubAppStatus.installUrl.includes('?') ? '&' : '?';
      window.location.assign(`${githubAppStatus.installUrl}${separator}state=${encodeURIComponent(data.state)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start GitHub authorization.');
    }
  };

  const chooseInstallation = async (installation: GitHubInstallationRecord) => {
    if (!authToken) return;
    setError(null);
    setNotice(null);
    onUpdateConfig({
      ...config,
      installationId: installation.installationId,
      accountLogin: installation.accountLogin,
      appInstalled: true,
      repo: installation.selectedRepo || '',
      branch: installation.defaultBranch || 'main',
      accessMode: installation.permissionLevel,
    });
    setRepo(installation.selectedRepo || '');
    setBranch(installation.defaultBranch || 'main');
    setFiles([]);
    try {
      setRepositories(await fetchGitHubInstallRepos(authToken, installation.installationId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load repositories.');
    }
  };

  const chooseRepository = async (nextRepo: string) => {
    const selected = repositories.find((item) => item.fullName === nextRepo);
    setRepo(nextRepo);
    setBranch(selected?.defaultBranch || 'main');
    setFiles([]);
    onUpdateConfig({ ...config, repo: nextRepo, branch: selected?.defaultBranch || 'main' });
    if (!nextRepo || !authToken) return;
    try {
      const list = await fetchGitHubBranches(nextRepo, authToken, config.installationId);
      setBranches(list);
    } catch {
      setBranches([selected?.defaultBranch || 'main']);
    }
  };

  const loadRepository = async () => {
    if (!repo || !authToken) return;
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const [tree, branchList] = await Promise.all([
        fetchGitHubRepoTree({ repo, branch, installationId: config.installationId, authToken }),
        fetchGitHubBranches(repo, authToken, config.installationId).catch(() => []),
      ]);
      setRepo(tree.repo);
      setBranch(tree.branch);
      setFiles(tree.files);
      setBranches(branchList);
      onUpdateConfig({ ...config, repo: tree.repo, branch: tree.branch });
      setNotice(`Loaded ${tree.files.length} repository files.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load repository.');
    } finally {
      setLoading(false);
    }
  };

  const openFile = async (path: string, action: 'attach' | 'knowledge') => {
    if (!authToken || !repo) return;
    setBusy(path);
    setError(null);
    try {
      const file = await fetchGitHubFileContent({ repo, path, branch, installationId: config.installationId, authToken });
      if (action === 'attach') {
        onAttachFile({
          id: `github-${crypto.randomUUID()}`,
          name: `${repo}/${file.path}`,
          mimeType: 'text/plain',
          size: file.size,
          kind: 'github',
          textContent: file.content,
        });
        setNotice(`Added ${file.path} to the chat context.`);
      } else {
        const indexed = await indexKnowledgeDocument({ title: `${repo}/${file.path}`, source: 'github', content: file.content, authToken });
        onIndexChunks(indexed.chunks);
        setNotice(`Added ${file.path} to project knowledge.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read the selected file.');
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async (installation: GitHubInstallationRecord) => {
    if (!authToken) return;
    setDisconnecting(installation.installationId);
    setError(null);
    try {
      await unlinkGitHubInstallation(authToken, installation.installationId);
      const remaining = installations.filter((item) => item.installationId !== installation.installationId);
      setInstallations(remaining);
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
        setRepo(fallback?.selectedRepo || '');
        setBranch(fallback?.defaultBranch || 'main');
        setFiles([]);
        setRepositories(fallback ? await fetchGitHubInstallRepos(authToken, fallback.installationId).catch(() => []) : []);
      }
      setNotice(`Disconnected @${installation.accountLogin} from Brilina Forge. To revoke access completely, uninstall the app in GitHub.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not disconnect this account.');
    } finally {
      setDisconnecting(null);
    }
  };

  const visibleFiles = useMemo(() => {
    const query = filter.trim().toLowerCase();
    return files.filter((file) => !query || file.path.toLowerCase().includes(query)).slice(0, 100);
  }, [files, filter]);

  if (!authToken) {
    return <div className="rounded-2xl border border-zinc-800 bg-[#0b0b0b] p-5 text-sm text-zinc-400">Sign in to connect a GitHub account and access its repositories.</div>;
  }

  return (
    <div className="space-y-5">
      <section className="overflow-hidden rounded-2xl border border-zinc-800 bg-[#0b0b0b]">
        <div className="flex items-start gap-3 border-b border-zinc-800 p-5">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-zinc-800 bg-black">
            <FolderGit2 className="h-5 w-5 text-white" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-zinc-100">GitHub</h3>
            <p className="mt-1 text-sm leading-relaxed text-zinc-400">Connect your GitHub account or organization. Brilina can search repositories, inspect files and history, and prepare code changes within the permissions you grant.</p>
          </div>
          <Button type="button" size="sm" onClick={startInstall} disabled={!githubAppStatus?.configured || !githubAppStatus.oauthConfigured || !githubAppStatus.installUrl} className="shrink-0 gap-1.5">
            <Plus className="h-3.5 w-3.5" /> Connect
          </Button>
        </div>
        {githubAppStatus?.configured && !githubAppStatus.oauthConfigured && (
          <div className="border-b border-zinc-800 px-5 py-3 text-xs text-amber-300">Configure the GitHub App Client ID and Client Secret, enable user authorization during installation, and set the callback URL to /api/github/app/callback. This is required to verify installation ownership securely.</div>
        )}
        {!githubAppStatus?.configured && (
          <div className="border-b border-zinc-800 px-5 py-3 text-xs text-amber-300">GitHub App server credentials are not configured yet. Add the GitHub App ID, slug and private key to enable installation.</div>
        )}
        <div className="space-y-2 p-5">
          <div className="flex items-center justify-between">
            <p className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Connected accounts</p>
            <span className="text-xs tabular-nums text-zinc-500">{installations.length}</span>
          </div>
          {installations.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-800 px-4 py-8 text-center">
              <FolderGit2 className="mx-auto h-5 w-5 text-zinc-600" />
              <p className="mt-2 text-sm text-zinc-300">No GitHub account connected</p>
              <p className="mt-1 text-xs text-zinc-500">Connect an account to choose the repositories Brilina can access.</p>
            </div>
          ) : installations.map((installation) => (
            <div key={installation.installationId} className={cn('flex items-center gap-3 rounded-xl border p-3', config.installationId === installation.installationId ? 'border-zinc-600 bg-zinc-900/70' : 'border-zinc-800 bg-black/30')}>
              <div className="flex h-9 w-9 items-center justify-center rounded-full bg-zinc-800 text-xs font-semibold text-zinc-200">{installation.accountLogin.slice(0, 2).toUpperCase()}</div>
              <button type="button" onClick={() => void chooseInstallation(installation)} className="min-w-0 flex-1 text-left">
                <span className="block truncate text-sm font-medium text-zinc-100">@{installation.accountLogin}</span>
                <span className="mt-0.5 block text-xs text-zinc-500">{installation.accountType} · {installation.permissionLevel.replace('-', ' ')}</span>
              </button>
              {config.installationId === installation.installationId && <Check className="h-4 w-4 text-emerald-400" />}
              <button type="button" onClick={() => void disconnect(installation)} disabled={disconnecting !== null} aria-label={`Disconnect @${installation.accountLogin}`} className="rounded-lg p-2 text-zinc-500 hover:bg-zinc-800 hover:text-red-300">
                {disconnecting === installation.installationId ? <Loader2 className="h-4 w-4 animate-spin" /> : <Unplug className="h-4 w-4" />}
              </button>
            </div>
          ))}
          <a href="https://github.com/settings/installations" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 pt-1 text-xs text-zinc-500 hover:text-zinc-200">Manage GitHub App access <ExternalLink className="h-3 w-3" /></a>
        </div>
      </section>

      {activeInstallation && (
        <section className="space-y-4 rounded-2xl border border-zinc-800 bg-[#0b0b0b] p-5">
          <div className="flex items-center justify-between gap-3">
            <div><h3 className="text-sm font-semibold text-zinc-100">Repository access</h3><p className="mt-1 text-xs text-zinc-500">Choose a repository and branch to use in chat.</p></div>
            <ShieldCheck className="h-4 w-4 text-zinc-500" />
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-zinc-400">Repository</label>
            <select value={repo} onChange={(event) => void chooseRepository(event.target.value)} className="h-10 w-full rounded-xl border border-zinc-800 bg-black px-3 text-sm text-zinc-100 outline-none focus:border-zinc-600">
              <option value="">Choose a repository</option>
              {repositories.map((item) => <option key={item.fullName} value={item.fullName}>{item.fullName}{item.private ? ' · Private' : ''}</option>)}
            </select>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_auto]">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-400">Branch</label>
              <div className="relative">
                <GitBranch className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-zinc-500" />
                <select value={branch} onChange={(event) => { setBranch(event.target.value); onUpdateConfig({ ...config, branch: event.target.value }); }} className="h-10 w-full rounded-xl border border-zinc-800 bg-black pl-9 pr-3 text-sm text-zinc-100 outline-none focus:border-zinc-600">
                  {(branches.length ? branches : [branch || 'main']).map((item) => <option key={item} value={item}>{item}</option>)}
                </select>
              </div>
            </div>
            <div className="flex items-end"><Button type="button" variant="secondary" onClick={() => void loadRepository()} disabled={!repo || loading} className="h-10 gap-2"><RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} /> Load repository</Button></div>
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-zinc-400">Assistant access</label>
            <select value={config.accessMode} onChange={(event) => onUpdateConfig({ ...config, accessMode: event.target.value as GitHubPermissionLevel })} className="h-10 w-full rounded-xl border border-zinc-800 bg-black px-3 text-sm text-zinc-100 outline-none focus:border-zinc-600">
              {ACCESS_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label} — {option.description}</option>)}
            </select>
            <p className="text-[11px] leading-relaxed text-zinc-500">Brilina never writes to the default branch. For write access, it must show you the proposed changes first and wait for your explicit approval.</p>
          </div>
          <label className="flex items-start gap-3 rounded-xl border border-zinc-800 bg-black/40 p-3 cursor-pointer">
            <input
              type="checkbox"
              checked={Boolean(config.repoSkillsOptIn)}
              onChange={(event) =>
                onUpdateConfig({ ...config, repoSkillsOptIn: event.target.checked })
              }
              className="mt-0.5 h-4 w-4 accent-[#2f7bff] shrink-0"
            />
            <span className="min-w-0 text-xs">
              <span className="block font-medium text-zinc-200">
                Opt in to repository instruction files (<code className="font-mono">AGENTS.md</code>, <code className="font-mono">.agents/skills</code>)
              </span>
              <span className="mt-0.5 block text-[11px] leading-relaxed text-zinc-500">
                Off by default. When enabled, repository markdown instructions are read strictly read-only without executing scripts, stripped of override directives, and isolated inside untrusted prompt boundaries.
              </span>
            </span>
          </label>
          {files.length > 0 && (
            <div className="space-y-2 border-t border-zinc-800 pt-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-semibold text-zinc-300">Repository files <span className="ml-1 text-zinc-500">{files.length}</span></p>
                <div className="relative w-44"><Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-zinc-500" /><input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Find a file…" className="h-8 w-full rounded-lg border border-zinc-800 bg-black pl-8 pr-2 text-xs text-zinc-100 outline-none focus:border-zinc-600" /></div>
              </div>
              <div className="max-h-72 space-y-1 overflow-y-auto">
                {visibleFiles.map((file) => (
                  <div key={file.path} className="group flex items-center gap-2 rounded-lg px-2 py-2 hover:bg-zinc-900">
                    {file.path.includes('/') ? <Folder className="h-3.5 w-3.5 shrink-0 text-zinc-500" /> : <FileCode2 className="h-3.5 w-3.5 shrink-0 text-zinc-500" />}
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-300">{file.path}</span>
                    <button type="button" onClick={() => void openFile(file.path, 'attach')} disabled={busy !== null} className="rounded-md px-2 py-1 text-[10px] text-zinc-500 hover:bg-zinc-800 hover:text-white">{busy === file.path ? 'Reading…' : 'Use in chat'}</button>
                    <button type="button" onClick={() => void openFile(file.path, 'knowledge')} disabled={busy !== null} className="rounded-md px-2 py-1 text-[10px] text-zinc-500 hover:bg-zinc-800 hover:text-white">Save to knowledge</button>
                  </div>
                ))}
                {visibleFiles.length === 0 && <p className="py-5 text-center text-xs text-zinc-500">No matching files.</p>}
              </div>
            </div>
          )}
        </section>
      )}

      {error && <p role="alert" className="rounded-xl border border-red-900/60 bg-red-950/20 px-3 py-2 text-xs text-red-300">{error}</p>}
      {notice && <p role="status" className="rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-300">{notice}</p>}
    </div>
  );
}
