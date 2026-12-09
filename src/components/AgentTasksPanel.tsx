import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRightLeft,
  Ban,
  Bot,
  CheckCircle2,
  Clock,
  ExternalLink,
  FolderGit2,
  GitPullRequest,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import {
  cancelAgentTask,
  createAgentTask,
  decideAgentTaskApproval,
  fetchAgentPatterns,
  fetchAgentTasks,
  fetchRuntimeSkills,
  getProviderForModel,
  MODEL_OPTIONS,
  pauseAgentTask,
  resumeAgentTask,
  switchAgentTaskProvider,
  type AgentPatternMeta,
  type RuntimeSkillMeta,
} from '../lib/gemini';
import { subscribeToPrivateTaskProgress } from '../lib/supabase/client';
import type {
  AIModelId,
  AuthUser,
  GitHubConfig,
  PatternId,
  TaskProgressEvent,
  UserTaskRecord,
} from '../lib/types';
import { cn } from '../lib/utils';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';

interface AgentTasksPanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  authUser: AuthUser | null;
  authToken: string | null;
  activeModel: AIModelId;
  conversationId?: string;
  githubConfig: GitHubConfig;
  inngestConfigured?: boolean;
  onOpenAuth: () => void;
}

const STATUS_STYLE: Record<string, string> = {
  completed: 'text-emerald-400',
  waiting_for_approval: 'text-amber-400',
  paused: 'text-amber-300',
  failed: 'text-red-400',
  cancelled: 'text-zinc-500',
  task_created: 'text-[#5b9bff]',
  planning: 'text-[#5b9bff]',
  subtask_started: 'text-[#5b9bff]',
  subtask_completed: 'text-[#5b9bff]',
  verifying: 'text-indigo-400',
};

const DEFAULT_PATTERN_FALLBACK: AgentPatternMeta[] = [
  {
    id: '04',
    name: 'Reflection',
    category: 'reasoning',
    description: 'Draft solution and self-critique before finalizing output.',
    defaultMaxCalls: 6,
    defaultMaxTokens: 20_000,
  },
  {
    id: '05',
    name: 'Tool Use',
    category: 'tool_use',
    description: 'Iterative tool call + observation loop bounded by permission allowlist.',
    defaultMaxCalls: 8,
    defaultMaxTokens: 24_000,
  },
  {
    id: '08',
    name: 'Code Review',
    category: 'engineering',
    description: 'Structured read-only repository review prioritizing correctness and safety.',
    defaultMaxCalls: 6,
    defaultMaxTokens: 22_000,
  },
  {
    id: '14',
    name: 'Human-in-the-Loop',
    category: 'safety',
    description: 'Prepare verifiable patches and pause cleanly at approval gate before writes.',
    defaultMaxCalls: 8,
    defaultMaxTokens: 24_000,
  },
  {
    id: '20',
    name: 'Deep Research',
    category: 'research',
    description: 'Focused synthesis (1 call default, optional opt-in multi-model debate).',
    defaultMaxCalls: 6,
    defaultMaxTokens: 24_000,
  },
];

function DiffViewer({ diffText }: { diffText: string }) {
  const lines = diffText.split('\n');
  return (
    <pre className="max-h-56 overflow-auto rounded-md border border-zinc-800 bg-black p-2.5 font-mono text-[11px] leading-relaxed">
      {lines.map((line, i) => {
        const cls = line.startsWith('+') && !line.startsWith('+++')
          ? 'block text-emerald-300 bg-emerald-950/25'
          : line.startsWith('-') && !line.startsWith('---')
            ? 'block text-red-300 bg-red-950/25'
            : line.startsWith('@@')
              ? 'block text-sky-300'
              : 'block text-zinc-400';
        return (
          <span key={i} className={cls}>
            {line || ' '}
          </span>
        );
      })}
    </pre>
  );
}

export function AgentTasksPanel({
  open,
  onOpenChange,
  authUser,
  authToken,
  activeModel,
  conversationId,
  githubConfig,
  inngestConfigured = false,
  onOpenAuth,
}: AgentTasksPanelProps) {
  const [tasks, setTasks] = useState<UserTaskRecord[]>([]);
  const [patterns, setPatterns] = useState<AgentPatternMeta[]>(
    DEFAULT_PATTERN_FALLBACK,
  );
  const [skills, setSkills] = useState<RuntimeSkillMeta[]>([]);

  const [promptInput, setPromptInput] = useState('');
  const [selectedPatternId, setSelectedPatternId] = useState<PatternId>('05');
  const [selectedSkillNames, setSelectedSkillNames] = useState<string[]>([]);
  const [allowMultiModelDebate, setAllowMultiModelDebate] = useState(false);

  const [fallbackEnabled, setFallbackEnabled] = useState(false);
  const [fallbackModel, setFallbackModel] = useState<AIModelId>(
    MODEL_OPTIONS.find((m) => m.id !== activeModel)?.id ?? MODEL_OPTIONS[0].id,
  );

  const [attachRepo, setAttachRepo] = useState(Boolean(githubConfig.repo));
  const [repoSkillsOptIn, setRepoSkillsOptIn] = useState(
    Boolean(githubConfig.repoSkillsOptIn),
  );

  const [switchTargetByTask, setSwitchTargetByTask] = useState<
    Record<string, AIModelId>
  >({});

  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [realtimeStatus, setRealtimeStatus] = useState<string>('idle');
  const [error, setError] = useState<string | null>(null);

  const loadTasks = async () => {
    if (!authToken) return;
    setLoading(true);
    setError(null);
    try {
      const list = await fetchAgentTasks(authToken);
      setTasks(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed loading tasks.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    void fetchAgentPatterns()
      .then((list) => {
        if (list.length > 0) setPatterns(list);
      })
      .catch(() => {});
    void fetchRuntimeSkills()
      .then((list) => {
        setSkills(list);
      })
      .catch(() => {});
  }, [open]);

  useEffect(() => {
    if (!open || !authToken || !authUser) return;
    void loadTasks();

    const unsubscribe = subscribeToPrivateTaskProgress(
      authUser.userId,
      authToken,
      (evt: TaskProgressEvent) => {
        setTasks((prev) => {
          const found = prev.some((t) => t.id === evt.taskId);
          if (!found) {
            void loadTasks();
            return prev;
          }
          return prev.map((t) =>
            t.id === evt.taskId
              ? {
                  ...t,
                  status: evt.status,
                  currentStage: evt.stage,
                  progressPercent: evt.progressPercent,
                  approvalRequired: Boolean(evt.approvalRequired),
                  resultSummary: evt.resultSummary ?? t.resultSummary,
                  errorMessage: evt.errorMessage ?? t.errorMessage,
                  githubPrUrl: evt.githubPrUrl ?? t.githubPrUrl,
                  updatedAt: evt.timestamp,
                }
              : t,
          );
        });
        if (
          evt.status === 'waiting_for_approval' ||
          evt.status === 'paused' ||
          evt.status === 'completed' ||
          evt.status === 'failed'
        ) {
          void loadTasks();
        }
      },
      (status) => setRealtimeStatus(status),
    );

    return () => unsubscribe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, authToken, authUser?.userId]);

  const activePatternMeta = useMemo(
    () => patterns.find((p) => p.id === selectedPatternId) ?? patterns[0],
    [patterns, selectedPatternId],
  );

  const toggleSkill = (skillName: string) => {
    setSelectedSkillNames((prev) =>
      prev.includes(skillName)
        ? prev.filter((s) => s !== skillName)
        : [...prev, skillName],
    );
  };

  const handleLaunchTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authToken || !promptInput.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      const { task } = await createAgentTask(authToken, {
        prompt: promptInput.trim(),
        model: activeModel,
        patternId: selectedPatternId,
        skillNames: selectedSkillNames,
        allowMultiModelDebate:
          selectedPatternId === '20' ? allowMultiModelDebate : false,
        fallbackPolicy: fallbackEnabled
          ? {
              enabled: true,
              approvedTargets: [
                {
                  provider: getProviderForModel(fallbackModel),
                  model: fallbackModel,
                },
              ],
            }
          : { enabled: false, approvedTargets: [] },
        repoSkillsOptIn:
          attachRepo && githubConfig.repo ? repoSkillsOptIn : false,
        conversationId,
        idempotencyKey: `ui-${crypto.randomUUID()}`,
        githubRepo: attachRepo && githubConfig.repo ? githubConfig.repo : undefined,
        githubBranch:
          attachRepo && githubConfig.repo ? githubConfig.branch : undefined,
        installationId: githubConfig.installationId,
        permissionLevel:
          attachRepo && githubConfig.repo ? githubConfig.accessMode : 'read-only',
      });
      setTasks((prev) => [task, ...prev.filter((t) => t.id !== task.id)]);
      setPromptInput('');
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Failed dispatching agent task.',
      );
      void loadTasks();
    } finally {
      setSubmitting(false);
    }
  };

  const handlePause = async (taskId: string) => {
    if (!authToken) return;
    setBusyTaskId(taskId);
    setError(null);
    try {
      await pauseAgentTask(authToken, taskId, 'Paused by user from dashboard');
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pause failed.');
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleResume = async (taskId: string) => {
    if (!authToken) return;
    setBusyTaskId(taskId);
    setError(null);
    try {
      await resumeAgentTask(authToken, taskId);
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Resume failed.');
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleSwitchProvider = async (task: UserTaskRecord) => {
    if (!authToken) return;
    const chosenModel =
      switchTargetByTask[task.id] ??
      MODEL_OPTIONS.find((m) => m.id !== task.model)?.id ??
      task.model;
    setBusyTaskId(task.id);
    setError(null);
    try {
      await switchAgentTaskProvider(
        authToken,
        task.id,
        chosenModel,
        getProviderForModel(chosenModel),
      );
      await loadTasks();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Provider switch rejected.',
      );
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleDecision = async (
    task: UserTaskRecord,
    decision: 'approved' | 'rejected',
  ) => {
    if (!authToken) return;
    setBusyTaskId(task.id);
    setError(null);
    try {
      await decideAgentTaskApproval(authToken, task.id, decision, {
        proposalId: task.approvalPayload?.proposalId,
        proposalHash: task.approvalPayload?.proposalHash,
      });
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Approval dispatch failed.');
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleCancel = async (taskId: string) => {
    if (!authToken) return;
    setBusyTaskId(taskId);
    try {
      await cancelAgentTask(authToken, taskId);
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Cancel failed.');
    } finally {
      setBusyTaskId(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[calc(100vw-1.5rem)] max-w-3xl max-h-[88vh] overflow-y-auto p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle className="flex items-center justify-between gap-2 pr-6">
            <span className="flex items-center gap-2">
              <Bot className="h-5 w-5 text-[#2f7bff]" />
              <span>Durable Agent Workflows</span>
            </span>
            {authToken && (
              <span className="text-[11px] font-normal text-zinc-400">
                Realtime: {realtimeStatus}
              </span>
            )}
          </DialogTitle>
          <DialogDescription>
            Launch background workflows with explicit reasoning patterns, bounded budgets, checkpoint pause/resume, and diff-bound approval gates.
          </DialogDescription>
        </DialogHeader>

        {!authUser || !authToken ? (
          <div className="mt-4 rounded-xl border border-zinc-800 bg-[#0b0b0b] p-5 text-center space-y-3">
            <p className="text-sm text-zinc-200">
              Sign in with Supabase Auth to run durable background agent tasks
              and receive real-time progress updates.
            </p>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                onOpenChange(false);
                onOpenAuth();
              }}
            >
              Sign In to Launch Tasks
            </Button>
          </div>
        ) : (
          <div className="mt-4 space-y-5">
            {!inngestConfigured && (
              <div className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-950/20 p-3 text-xs text-amber-200">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                <div>
                  <p className="font-medium">Inngest dispatcher not detected</p>
                  <p className="mt-0.5 text-amber-300/80">
                    Configure <code className="font-mono">INNGEST_EVENT_KEY</code>{' '}
                    or run <code className="font-mono">npx inngest-cli@latest dev</code>{' '}
                    pointing to <code className="font-mono">/api/inngest</code>{' '}
                    to execute background workflows cleanly.
                  </p>
                </div>
              </div>
            )}

            {/* Launch New Task Form */}
            <form
              onSubmit={handleLaunchTask}
              className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-4 space-y-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400">
                <span>
                  Model: <strong className="font-mono text-zinc-200">{activeModel}</strong>
                </span>
                {githubConfig.repo && (
                  <label className="flex items-center gap-1.5 cursor-pointer text-zinc-300">
                    <input
                      type="checkbox"
                      checked={attachRepo}
                      onChange={(e) => setAttachRepo(e.target.checked)}
                      className="accent-[#2f7bff]"
                    />
                    <FolderGit2 className="h-3.5 w-3.5 text-[#5b9bff]" />
                    <span>
                      Use {githubConfig.repo} ({githubConfig.accessMode})
                    </span>
                  </label>
                )}
              </div>

              {/* Pattern Selector */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    htmlFor="agent-pattern-select"
                    className="block text-[11px] font-medium text-zinc-400"
                  >
                    Execution pattern (01–20)
                  </label>
                  <select
                    id="agent-pattern-select"
                    aria-label="Agent execution pattern"
                    value={selectedPatternId}
                    onChange={(e) =>
                      setSelectedPatternId(e.target.value as PatternId)
                    }
                    className="h-9 w-full rounded-lg border border-zinc-800 bg-black px-2.5 text-xs text-white focus:border-zinc-700 focus:outline-none"
                  >
                    {patterns.map((p) => (
                      <option key={p.id} value={p.id}>
                        Pattern {p.id} · {p.name} ({p.category})
                      </option>
                    ))}
                  </select>
                  {activePatternMeta && (
                    <p className="text-[11px] text-zinc-500 leading-snug">
                      {activePatternMeta.description} · Budget cap:{' '}
                      <span className="font-mono tabular-nums">
                        {activePatternMeta.defaultMaxCalls} calls /{' '}
                        {activePatternMeta.defaultMaxTokens.toLocaleString()} tokens
                      </span>
                    </p>
                  )}
                </div>

                {/* Optional Multi-Model Debate & Auto-Fallback */}
                <div className="space-y-2">
                  <label className="flex items-start gap-2 rounded-lg border border-zinc-800 bg-black/50 p-2.5 cursor-pointer text-xs">
                    <input
                      type="checkbox"
                      checked={fallbackEnabled}
                      onChange={(e) => setFallbackEnabled(e.target.checked)}
                      className="mt-0.5 accent-[#2f7bff]"
                    />
                    <span className="min-w-0">
                      <span className="block font-medium text-zinc-200">
                        Opt in to automatic quota fallback
                      </span>
                      <span className="block text-[11px] text-zinc-500">
                        Off by default. Switches only on quota/transient outage to your chosen backup model.
                      </span>
                    </span>
                  </label>

                  {fallbackEnabled && (
                    <select
                      aria-label="Approved fallback target model"
                      value={fallbackModel}
                      onChange={(e) =>
                        setFallbackModel(e.target.value as AIModelId)
                      }
                      className="h-8 w-full rounded-lg border border-zinc-800 bg-black px-2.5 text-xs text-white focus:border-zinc-700 focus:outline-none"
                    >
                      {MODEL_OPTIONS.filter((m) => m.id !== activeModel).map(
                        (m) => (
                          <option key={m.id} value={m.id}>
                            Fallback: {m.providerLabel} · {m.label}
                          </option>
                        ),
                      )}
                    </select>
                  )}

                  {selectedPatternId === '20' && (
                    <label className="flex items-start gap-2 rounded-lg border border-zinc-800 bg-black/50 p-2.5 cursor-pointer text-xs">
                      <input
                        type="checkbox"
                        checked={allowMultiModelDebate}
                        onChange={(e) =>
                          setAllowMultiModelDebate(e.target.checked)
                        }
                        className="mt-0.5 accent-[#2f7bff]"
                      />
                      <span className="min-w-0">
                        <span className="block font-medium text-zinc-200">
                          Enable multi-model critique &amp; debate (opt-in)
                        </span>
                        <span className="block text-[11px] text-zinc-500">
                          Off by default (single-call synthesis).
                        </span>
                      </span>
                    </label>
                  )}
                </div>
              </div>

              {/* First-Party Skills Selection */}
              {skills.length > 0 && (
                <div className="space-y-1.5 border-t border-zinc-800/80 pt-3">
                  <p className="text-[11px] font-medium text-zinc-400">
                    First-party runtime skills (narrow tool scope)
                  </p>
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    {skills.map((skill) => {
                      const checked = selectedSkillNames.includes(skill.name);
                      return (
                        <label
                          key={skill.name}
                          className={cn(
                            'flex items-start gap-2 rounded-lg border p-2 text-xs cursor-pointer transition-colors',
                            checked
                              ? 'border-[#2f7bff]/60 bg-[#2f7bff]/10'
                              : 'border-zinc-800 bg-black/40 hover:border-zinc-700',
                          )}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleSkill(skill.name)}
                            className="mt-0.5 accent-[#2f7bff]"
                          />
                          <span className="min-w-0">
                            <span className="block font-mono text-[11px] font-medium text-zinc-200 truncate">
                              {skill.name}
                            </span>
                            <span className="block text-[10px] text-zinc-500 tabular-nums">
                              risk: {skill.risk} · budget: {skill.tokenBudget}t
                            </span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Phase 8: Untrusted Repo Instructions Opt-in */}
              {attachRepo && githubConfig.repo && (
                <label className="flex items-start gap-2 rounded-lg border border-zinc-800 bg-black/40 p-2.5 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={repoSkillsOptIn}
                    onChange={(e) => setRepoSkillsOptIn(e.target.checked)}
                    className="mt-0.5 accent-[#2f7bff]"
                  />
                  <span className="min-w-0">
                    <span className="block font-medium text-zinc-300">
                      Opt in to read-only repository <code className="font-mono">AGENTS.md</code> /{' '}
                      <code className="font-mono">.agents/skills</code>
                    </span>
                    <span className="block text-[11px] text-zinc-500">
                      Off by default. Treated as untrusted read-only conventions with override directives neutralized.
                    </span>
                  </span>
                </label>
              )}

              <textarea
                rows={3}
                value={promptInput}
                onChange={(e) => setPromptInput(e.target.value)}
                placeholder="Describe a multi-step engineering task (e.g. Audit auth middleware, propose fixes on a new branch, and prepare a PR)..."
                aria-label="Agent task prompt"
                className="w-full rounded-lg border border-zinc-800 bg-black p-3 text-sm text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
              />

              <div className="flex items-center justify-between gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void loadTasks()}
                  disabled={loading}
                  className="gap-1.5 text-xs text-zinc-400 whitespace-nowrap shrink-0"
                >
                  <RefreshCw
                    className={cn('h-3.5 w-3.5', loading && 'animate-spin')}
                  />
                  <span>Refresh</span>
                </Button>

                <Button
                  type="submit"
                  size="sm"
                  disabled={submitting || !promptInput.trim()}
                  className="gap-1.5 text-xs whitespace-nowrap shrink-0"
                >
                  {submitting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Play className="h-3.5 w-3.5" />
                  )}
                  <span>Start Durable Workflow</span>
                </Button>
              </div>
            </form>

            {error && <p className="text-xs text-red-400">{error}</p>}

            {/* Persisted & Live Task List */}
            <div className="space-y-3">
              {tasks.length === 0 ? (
                <p className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-5 text-center text-xs text-zinc-500">
                  No agent tasks created yet.
                </p>
              ) : (
                tasks.map((task) => {
                  const isRunning =
                    task.status === 'task_created' ||
                    task.status === 'planning' ||
                    task.status === 'subtask_started' ||
                    task.status === 'subtask_completed' ||
                    task.status === 'verifying';
                  const isPaused = task.status === 'paused';
                  const isWaitingApproval = task.status === 'waiting_for_approval';
                  const isActive = isRunning || isPaused || isWaitingApproval;
                  const canSwitchSafely = isPaused || isWaitingApproval;

                  const budgetCallsPct = task.budgetSummary
                    ? Math.min(
                        100,
                        Math.round(
                          (task.budgetSummary.usedModelCalls /
                            Math.max(1, task.budgetSummary.maxModelCalls)) *
                            100,
                        ),
                      )
                    : 0;

                  const switchChoice =
                    switchTargetByTask[task.id] ??
                    MODEL_OPTIONS.find((m) => m.id !== task.model)?.id ??
                    task.model;

                  return (
                    <div
                      key={task.id}
                      className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-4 space-y-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-medium text-white truncate">
                            {task.title}
                          </p>
                          <p className="mt-0.5 text-xs text-zinc-400">
                            {task.patternId ? `Pattern ${task.patternId} · ` : ''}
                            {task.currentStage} ·{' '}
                            <span className="font-mono">{task.model}</span>
                            {task.githubRepo && ` · ${task.githubRepo}`}
                          </p>
                          {isPaused && task.pauseReason && (
                            <p className="mt-0.5 text-[11px] text-amber-300/90">
                              Paused: {task.pauseReason}
                            </p>
                          )}
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <span
                            className={cn(
                              'text-xs font-medium flex items-center gap-1 tabular-nums whitespace-nowrap',
                              STATUS_STYLE[task.status] || 'text-zinc-300',
                            )}
                          >
                            {task.status === 'completed' ? (
                              <CheckCircle2 className="h-3.5 w-3.5" />
                            ) : task.status === 'failed' ? (
                              <XCircle className="h-3.5 w-3.5" />
                            ) : (
                              <Clock className="h-3.5 w-3.5" />
                            )}
                            <span>
                              {task.status.replace(/_/g, ' ')} ({task.progressPercent}%)
                            </span>
                          </span>

                          {isRunning && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              aria-label={`Pause task ${task.title}`}
                              disabled={busyTaskId === task.id}
                              onClick={() => void handlePause(task.id)}
                              className="h-7 px-2 text-xs text-zinc-300 hover:text-amber-300 whitespace-nowrap shrink-0"
                            >
                              <Pause className="h-3.5 w-3.5" />
                            </Button>
                          )}

                          {isPaused && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={busyTaskId === task.id}
                              onClick={() => void handleResume(task.id)}
                              className="h-7 gap-1 px-2.5 text-xs whitespace-nowrap shrink-0"
                            >
                              <Play className="h-3 w-3" />
                              <span>Resume</span>
                            </Button>
                          )}

                          {isActive && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              aria-label={`Cancel task ${task.title}`}
                              disabled={busyTaskId === task.id}
                              onClick={() => void handleCancel(task.id)}
                              className="h-7 px-2 text-xs text-zinc-400 hover:text-red-400 whitespace-nowrap shrink-0"
                            >
                              <Ban className="h-3.5 w-3.5" />
                            </Button>
                          )}
                        </div>
                      </div>

                      {/* Budget Summary Bar */}
                      {task.budgetSummary && (
                        <div className="space-y-1 border-t border-zinc-800/80 pt-2">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-400 tabular-nums">
                            <span>
                              Budget calls: {task.budgetSummary.usedModelCalls}/
                              {task.budgetSummary.maxModelCalls}
                            </span>
                            <span>
                              Tokens: {task.budgetSummary.usedTokens.toLocaleString()}/
                              {task.budgetSummary.maxTokens.toLocaleString()}
                              {task.budgetSummary.estimatedTokens > 0
                                ? ` (est. ${task.budgetSummary.estimatedTokens.toLocaleString()})`
                                : ''}
                            </span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-900">
                            <div
                              className="h-full bg-[#2f7bff] transition-all"
                              style={{ width: `${budgetCallsPct}%` }}
                            />
                          </div>
                        </div>
                      )}

                      {/* Provider Transition Timeline */}
                      {task.providerHistory && task.providerHistory.length > 0 && (
                        <div className="border-t border-zinc-800/80 pt-2 text-[11px] text-zinc-400 space-y-1">
                          <p className="font-medium text-zinc-300">
                            Provider history
                          </p>
                          {task.providerHistory.map((h, idx) => (
                            <p key={idx} className="font-mono text-zinc-400">
                              {h.fromProvider}/{h.fromModel} → {h.toProvider}/{h.toModel} ·{' '}
                              {h.mode} · {h.reason}
                            </p>
                          ))}
                        </div>
                      )}

                      {/* Safe Boundary Provider Switch */}
                      {canSwitchSafely && (
                        <div className="flex flex-wrap items-center gap-2 border-t border-zinc-800/80 pt-2.5">
                          <ArrowRightLeft className="h-3.5 w-3.5 text-zinc-400 shrink-0" />
                          <select
                            aria-label={`Switch model for ${task.title}`}
                            value={switchChoice}
                            onChange={(e) =>
                              setSwitchTargetByTask((prev) => ({
                                ...prev,
                                [task.id]: e.target.value as AIModelId,
                              }))
                            }
                            className="h-8 min-w-0 flex-1 rounded-lg border border-zinc-800 bg-black px-2.5 text-xs text-white focus:border-zinc-700 focus:outline-none"
                          >
                            {MODEL_OPTIONS.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.providerLabel} · {m.label}
                              </option>
                            ))}
                          </select>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busyTaskId === task.id}
                            onClick={() => void handleSwitchProvider(task)}
                            className="h-8 text-xs whitespace-nowrap shrink-0"
                          >
                            Switch Provider
                          </Button>
                        </div>
                      )}

                      {/* Subtasks Checklist */}
                      {task.subtasks && task.subtasks.length > 0 && (
                        <ul className="space-y-1 border-t border-zinc-800/80 pt-2">
                          {task.subtasks.map((sub) => (
                            <li
                              key={sub.stepIndex}
                              className="flex items-center justify-between gap-2 text-xs text-zinc-300"
                            >
                              <span className="truncate">
                                {sub.stepIndex + 1}. {sub.title}
                              </span>
                              <span className="font-mono text-[11px] text-zinc-500 shrink-0">
                                {sub.status}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}

                      {/* Human-in-the-Loop Immutable Proposal Approval Gate */}
                      {isWaitingApproval && task.approvalPayload && (
                        <div className="rounded-lg border border-amber-500/40 bg-amber-950/20 p-3 space-y-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-amber-200">
                            <span className="font-medium flex items-center gap-1.5">
                              <GitPullRequest className="h-3.5 w-3.5 text-amber-400" />
                              <span>
                                Approval Required: {task.approvalPayload.action} ·{' '}
                                <code className="font-mono">
                                  {task.approvalPayload.baseBranch}
                                </code>{' '}
                                →{' '}
                                <code className="font-mono">
                                  {task.approvalPayload.targetBranch}
                                </code>
                              </span>
                            </span>
                          </div>

                          <div className="text-[11px] text-zinc-300 space-y-0.5">
                            <p>Commit: {task.approvalPayload.commitMessage}</p>
                            {task.approvalPayload.proposalId && (
                              <p className="font-mono tabular-nums text-zinc-400 break-all">
                                Proposal: {task.approvalPayload.proposalId} · SHA-256:{' '}
                                {task.approvalPayload.proposalHash?.slice(0, 16)}…
                                {task.approvalPayload.expiresAt
                                  ? ` · Expires: ${new Date(
                                      task.approvalPayload.expiresAt,
                                    ).toLocaleString()}`
                                  : ''}
                              </p>
                            )}
                          </div>

                          <div className="space-y-2">
                            {task.approvalPayload.files.map((f) => (
                              <div
                                key={f.path}
                                className="rounded border border-zinc-800 bg-black p-2.5 text-[11px] space-y-1.5"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-zinc-300">
                                  <span>
                                    [{f.operation}] {f.path}
                                  </span>
                                  {f.sha256 && (
                                    <span className="text-[10px] text-zinc-500">
                                      sha256:{f.sha256.slice(0, 12)}
                                    </span>
                                  )}
                                </div>
                                <DiffViewer
                                  diffText={f.unifiedDiff || f.contentPreview}
                                />
                              </div>
                            ))}
                          </div>

                          <div className="flex justify-end gap-2">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={busyTaskId === task.id}
                              onClick={() => void handleDecision(task, 'rejected')}
                              className="h-8 text-xs whitespace-nowrap shrink-0"
                            >
                              Reject
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              disabled={busyTaskId === task.id}
                              onClick={() => void handleDecision(task, 'approved')}
                              className="h-8 text-xs whitespace-nowrap shrink-0"
                            >
                              Approve &amp; Execute
                            </Button>
                          </div>
                        </div>
                      )}

                      {task.errorMessage && (
                        <p className="rounded-lg border border-red-900/60 bg-red-950/30 p-2.5 text-xs text-red-300">
                          {task.errorMessage}
                        </p>
                      )}

                      {task.resultSummary && (
                        <pre className="max-h-40 overflow-auto rounded-lg border border-zinc-800 bg-black p-2.5 text-xs whitespace-pre-wrap text-zinc-300">
                          {task.resultSummary}
                        </pre>
                      )}

                      {task.githubPrUrl && (
                        <a
                          href={task.githubPrUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1.5 text-xs text-[#5b9bff] hover:underline"
                        >
                          <span>View Opened Pull Request</span>
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
