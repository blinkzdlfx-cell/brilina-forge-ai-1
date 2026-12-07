import React, { useEffect, useState } from 'react';
import {
  Ban,
  Bot,
  CheckCircle2,
  Clock,
  ExternalLink,
  FolderGit2,
  GitPullRequest,
  Loader2,
  Play,
  RefreshCw,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import {
  cancelAgentTask,
  createAgentTask,
  decideAgentTaskApproval,
  fetchAgentTasks,
} from '../lib/gemini';
import { subscribeToPrivateTaskProgress } from '../lib/supabase/client';
import type {
  AIModelId,
  AuthUser,
  GitHubConfig,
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
  failed: 'text-red-400',
  cancelled: 'text-zinc-500',
  task_created: 'text-[#5b9bff]',
  planning: 'text-[#5b9bff]',
  subtask_started: 'text-[#5b9bff]',
  subtask_completed: 'text-[#5b9bff]',
  verifying: 'text-indigo-400',
};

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
  const [promptInput, setPromptInput] = useState('');
  const [attachRepo, setAttachRepo] = useState(Boolean(githubConfig.repo));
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
          evt.status === 'completed' ||
          evt.status === 'failed'
        ) {
          void loadTasks();
        }
      },
      (status) => setRealtimeStatus(status),
    );

    return () => unsubscribe();
  }, [open, authToken, authUser?.userId]);

  const handleLaunchTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authToken || !promptInput.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      const { task } = await createAgentTask(authToken, {
        prompt: promptInput.trim(),
        model: activeModel,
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

  const handleDecision = async (
    taskId: string,
    decision: 'approved' | 'rejected',
  ) => {
    if (!authToken) return;
    setBusyTaskId(taskId);
    setError(null);
    try {
      await decideAgentTaskApproval(authToken, taskId, decision);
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
      <DialogContent className="max-w-3xl max-h-[88vh] overflow-y-auto">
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
            Launch background LangGraph.js workflows orchestrated by Inngest,
            checkpointed in Neon PostgreSQL, and streamed live over private
            Supabase Realtime channels.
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
              className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-4 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400">
                <span>
                  Model: <strong className="text-zinc-200">{activeModel}</strong>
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
                  className="gap-1.5 text-xs text-zinc-400"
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
                  className="gap-1.5 text-xs"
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
                  const isActive =
                    task.status === 'task_created' ||
                    task.status === 'planning' ||
                    task.status === 'subtask_started' ||
                    task.status === 'subtask_completed' ||
                    task.status === 'waiting_for_approval' ||
                    task.status === 'verifying';

                  return (
                    <div
                      key={task.id}
                      className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-4 space-y-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-white truncate">
                            {task.title}
                          </p>
                          <p className="text-xs text-zinc-400">
                            {task.currentStage} ·{' '}
                            <span className="font-mono">{task.model}</span>
                            {task.githubRepo && ` · ${task.githubRepo}`}
                          </p>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <span
                            className={cn(
                              'text-xs font-medium flex items-center gap-1',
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
                            <span>{task.status.replace(/_/g, ' ')}</span>
                          </span>
                          {isActive && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={busyTaskId === task.id}
                              onClick={() => void handleCancel(task.id)}
                              className="h-7 px-2 text-xs text-zinc-400 hover:text-red-400"
                            >
                              <Ban className="h-3.5 w-3.5" />
                            </Button>
                          )}
                        </div>
                      </div>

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

                      {/* Human-in-the-Loop Approval Gate */}
                      {task.status === 'waiting_for_approval' &&
                        task.approvalPayload && (
                          <div className="rounded-lg border border-amber-500/40 bg-amber-950/20 p-3 space-y-2.5">
                            <div className="flex items-center justify-between text-xs text-amber-200">
                              <span className="font-medium flex items-center gap-1.5">
                                <GitPullRequest className="h-3.5 w-3.5 text-amber-400" />
                                <span>
                                  Approval Required: {task.approvalPayload.action}{' '}
                                  on branch{' '}
                                  <code className="font-mono">
                                    {task.approvalPayload.targetBranch}
                                  </code>
                                </span>
                              </span>
                            </div>
                            <p className="text-xs text-zinc-300">
                              Commit: {task.approvalPayload.commitMessage}
                            </p>
                            <div className="max-h-36 overflow-y-auto space-y-1.5">
                              {task.approvalPayload.files.map((f) => (
                                <div
                                  key={f.path}
                                  className="rounded border border-zinc-800 bg-black p-2 text-[11px]"
                                >
                                  <p className="font-mono text-zinc-300">
                                    [{f.operation}] {f.path}
                                  </p>
                                  <pre className="mt-1 overflow-x-auto text-zinc-500">
                                    {f.contentPreview}
                                  </pre>
                                </div>
                              ))}
                            </div>
                            <div className="flex justify-end gap-2">
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={busyTaskId === task.id}
                                onClick={() =>
                                  void handleDecision(task.id, 'rejected')
                                }
                                className="h-8 text-xs"
                              >
                                Reject
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                disabled={busyTaskId === task.id}
                                onClick={() =>
                                  void handleDecision(task.id, 'approved')
                                }
                                className="h-8 text-xs"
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
