/**
 * ============================================================================
 * Brilina Forge AI — GitHub Immutable Proposals, Approval Binding & Receipts
 * ============================================================================
 * Enforces:
 *   1. Immutable proposal payload containing FULL file contents, SHA-256 hashes,
 *      unified diffs, canonical proposalHash, and expiry
 *   2. Exact approval binding across `(userId, taskId, proposalId, proposalVersion,
 *      proposalHash, repo, baseBranch, targetBranch, action, files, commit/PR
 *      metadata, permissionLevel, expiry, revocation)` — NEVER trusting phrase regex
 *   3. Durable atomic receipt claim `(taskId, stepNode, requestHash)` with lease &
 *      fencing token
 *   4. Reconciliation before retry (`Brilina-Op: <operationId>` trailer + open PR check)
 *   5. Non-default branch guard, expected-head CAS check, and NEVER auto-merging
 */
import crypto from 'crypto';
import { sha256Canonical } from '../../agent/dossier';
import type {
  DurableRuntimeJournalStore,
  ImmutableGitHubFileProposal,
  ImmutableGitHubProposal,
  ToolReceiptRecord,
} from '../neon/journalStore';
import { detectSecretExposures, redactSecrets } from '../redaction';
import { parseSafeGitHubRepo, validateSafeBranch, validateSafeGitHubFilePath } from '../security';
import type { AgentApprovalPayload, GitHubPermissionLevel } from '../types';
import {
  assertNonDefaultSafeBranch,
  commitFilesAndOptionalPullRequest,
  getInstallationAccessToken,
  type GitHubAppEnv,
} from './app';

export interface ProposedFileInput {
  path: string;
  operation: 'create' | 'update';
  content: string;
  originalContent?: string;
}

export class ApprovalBindingError extends Error {
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalBindingError';
  }
}

export function buildUnifiedDiff(
  filePath: string,
  originalContent: string,
  nextContent: string,
): string {
  if (!originalContent) {
    const added = nextContent
      .split('\n')
      .map((line) => `+${line}`)
      .join('\n');
    return `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${nextContent.split('\n').length} @@\n${added}`;
  }
  const prevLines = originalContent.split('\n');
  const nextLines = nextContent.split('\n');
  const lines: string[] = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -1,${prevLines.length} +1,${nextLines.length} @@`,
  ];
  const max = Math.max(prevLines.length, nextLines.length);
  for (let i = 0; i < max; i += 1) {
    const a = prevLines[i];
    const b = nextLines[i];
    if (a === b && a !== undefined) {
      lines.push(` ${a}`);
    } else {
      if (a !== undefined) lines.push(`-${a}`);
      if (b !== undefined) lines.push(`+${b}`);
    }
  }
  return lines.join('\n');
}

export function createImmutableGitHubProposal(params: {
  taskId: string;
  userId: string;
  repo: string;
  baseBranch: string;
  targetBranch: string;
  permissionLevel: GitHubPermissionLevel;
  commitMessage: string;
  prTitle?: string;
  prBody?: string;
  files: ProposedFileInput[];
  proposalVersion?: number;
  ttlMs?: number;
  nowMs?: number;
}): ImmutableGitHubProposal {
  if (
    params.permissionLevel !== 'branch-commit' &&
    params.permissionLevel !== 'pull-request'
  ) {
    throw new ApprovalBindingError(
      `Cannot create write proposal under "${params.permissionLevel}" permission mode.`,
    );
  }
  const parsedRepo = parseSafeGitHubRepo(params.repo);
  if (!parsedRepo) {
    throw new ApprovalBindingError(`Invalid GitHub repository "${params.repo}".`);
  }
  const canonicalRepo = `${parsedRepo.owner}/${parsedRepo.repo}`;
  const baseBranch = validateSafeBranch(params.baseBranch);
  const targetBranch = assertNonDefaultSafeBranch(params.targetBranch, baseBranch);

  if (!params.files || params.files.length === 0) {
    throw new ApprovalBindingError('Proposal must include at least one file change.');
  }

  const normalizedFiles: ImmutableGitHubFileProposal[] = params.files.map((f) => {
    const safePath = validateSafeGitHubFilePath(f.path);
    if (!safePath) {
      throw new ApprovalBindingError(`Unsafe or invalid GitHub file path: ${f.path}`);
    }
    const secretHits = detectSecretExposures(f.content);
    if (secretHits.length > 0) {
      throw new ApprovalBindingError(
        `Blocked secret material (${secretHits.join(', ')}) inside proposed file ${safePath}.`,
      );
    }
    const sha256 = crypto.createHash('sha256').update(f.content, 'utf8').digest('hex');
    return {
      path: safePath,
      operation: f.operation === 'create' ? 'create' : 'update',
      content: f.content,
      sha256,
      unifiedDiff: buildUnifiedDiff(safePath, f.originalContent ?? '', f.content),
    };
  });

  const action: 'branch-commit' | 'pull-request' =
    params.permissionLevel === 'pull-request' ? 'pull-request' : 'branch-commit';
  const proposalVersion = params.proposalVersion ?? 1;
  const now = params.nowMs ?? Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + (params.ttlMs ?? 24 * 60 * 60 * 1000)).toISOString();

  const proposalHash = sha256Canonical({
    proposalVersion,
    taskId: params.taskId,
    userId: params.userId,
    repo: canonicalRepo,
    baseBranch,
    targetBranch,
    action,
    permissionLevel: params.permissionLevel,
    commitMessage: params.commitMessage,
    prTitle: params.prTitle ?? '',
    prBody: params.prBody ?? '',
    files: normalizedFiles.map((f) => ({
      path: f.path,
      operation: f.operation,
      sha256: f.sha256,
    })),
  });

  return {
    proposalId: `prop-${proposalHash.slice(0, 16)}`,
    proposalVersion,
    taskId: params.taskId,
    userId: params.userId,
    repo: canonicalRepo,
    baseBranch,
    targetBranch,
    action,
    permissionLevel: params.permissionLevel,
    commitMessage: params.commitMessage,
    prTitle: params.prTitle,
    prBody: params.prBody,
    files: normalizedFiles,
    proposalHash,
    expiresAt,
    revokedAt: null,
    createdAt,
  };
}

export function proposalToApprovalPayload(
  proposal: ImmutableGitHubProposal,
): AgentApprovalPayload {
  return {
    proposalId: proposal.proposalId,
    proposalVersion: proposal.proposalVersion,
    proposalHash: proposal.proposalHash,
    expiresAt: proposal.expiresAt,
    action: proposal.action,
    repo: proposal.repo,
    baseBranch: proposal.baseBranch,
    targetBranch: proposal.targetBranch,
    commitMessage: proposal.commitMessage,
    prTitle: proposal.prTitle,
    prBody: proposal.prBody,
    files: proposal.files.map((f) => ({
      path: f.path,
      operation: f.operation,
      sha256: f.sha256,
      unifiedDiff: f.unifiedDiff,
      contentPreview: f.content.slice(0, 600),
    })),
  };
}

export function verifyApprovalBinding(params: {
  proposal: ImmutableGitHubProposal;
  userId: string;
  taskId: string;
  expectedProposalId?: string;
  expectedProposalHash?: string;
  expectedProposalVersion?: number;
  nowMs?: number;
}): void {
  const { proposal } = params;
  const now = params.nowMs ?? Date.now();

  if (proposal.userId !== params.userId || proposal.taskId !== params.taskId) {
    throw new ApprovalBindingError(
      'Approval binding rejected: proposal belongs to a different user or task.',
    );
  }
  if (proposal.revokedAt) {
    throw new ApprovalBindingError('Approval binding rejected: proposal was revoked.');
  }
  if (Date.parse(proposal.expiresAt) <= now) {
    throw new ApprovalBindingError('Approval binding rejected: proposal has expired.');
  }
  if (params.expectedProposalId && proposal.proposalId !== params.expectedProposalId) {
    throw new ApprovalBindingError('Approval binding rejected: proposalId mismatch.');
  }
  if (
    params.expectedProposalVersion !== undefined &&
    proposal.proposalVersion !== params.expectedProposalVersion
  ) {
    throw new ApprovalBindingError('Approval binding rejected: proposalVersion mismatch.');
  }

  // Recompute canonical proposalHash from the stored files & metadata to detect tampering
  const recomputedHash = sha256Canonical({
    proposalVersion: proposal.proposalVersion,
    taskId: proposal.taskId,
    userId: proposal.userId,
    repo: proposal.repo,
    baseBranch: proposal.baseBranch,
    targetBranch: proposal.targetBranch,
    action: proposal.action,
    permissionLevel: proposal.permissionLevel,
    commitMessage: proposal.commitMessage,
    prTitle: proposal.prTitle ?? '',
    prBody: proposal.prBody ?? '',
    files: proposal.files.map((f) => ({
      path: f.path,
      operation: f.operation,
      sha256: crypto.createHash('sha256').update(f.content, 'utf8').digest('hex'),
    })),
  });

  if (recomputedHash !== proposal.proposalHash) {
    throw new ApprovalBindingError(
      'Approval binding rejected: immutable proposal content hash verification failed.',
    );
  }
  if (params.expectedProposalHash && recomputedHash !== params.expectedProposalHash) {
    throw new ApprovalBindingError(
      'Approval binding rejected: submitted approval hash does not match current proposal.',
    );
  }
}

export interface GitHubReconciler {
  inspectRemoteOperationState(params: {
    installationId: number;
    repo: string;
    baseBranch: string;
    targetBranch: string;
    operationId: string;
    env?: GitHubAppEnv;
  }): Promise<{
    existingCommitSha?: string;
    existingPrUrl?: string;
    existingPrNumber?: number;
    targetBranchHeadSha?: string;
  }>;
}

export const defaultGitHubReconciler: GitHubReconciler = {
  async inspectRemoteOperationState({
    installationId,
    repo,
    baseBranch,
    targetBranch,
    operationId,
    env,
  }) {
    const parsed = parseSafeGitHubRepo(repo);
    if (!parsed) return {};
    const token = await getInstallationAccessToken(installationId, env);
    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'Brilina-Forge-AI',
      'X-GitHub-Api-Version': '2022-11-28',
    };

    const refRes = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/ref/heads/${encodeURIComponent(targetBranch)}`,
      { headers, signal: AbortSignal.timeout(15_000) },
    );

    let targetBranchHeadSha: string | undefined;
    let existingCommitSha: string | undefined;
    if (refRes.ok) {
      const refData = (await refRes.json()) as { object?: { sha?: string } };
      targetBranchHeadSha = refData.object?.sha;

      const commitsRes = await fetch(
        `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits?sha=${encodeURIComponent(targetBranch)}&per_page=10`,
        { headers, signal: AbortSignal.timeout(15_000) },
      );
      if (commitsRes.ok) {
        const commits = (await commitsRes.json()) as Array<{
          sha?: string;
          commit?: { message?: string };
        }>;
        const matched = commits.find((c) =>
          (c.commit?.message || '').includes(`Brilina-Op: ${operationId}`),
        );
        existingCommitSha = matched?.sha;
      }
    }

    const prsRes = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/pulls?state=open&head=${encodeURIComponent(`${parsed.owner}:${targetBranch}`)}&base=${encodeURIComponent(baseBranch)}`,
      { headers, signal: AbortSignal.timeout(15_000) },
    );
    let existingPrUrl: string | undefined;
    let existingPrNumber: number | undefined;
    if (prsRes.ok) {
      const prs = (await prsRes.json()) as Array<{ html_url?: string; number?: number }>;
      if (prs[0]) {
        existingPrUrl = prs[0].html_url;
        existingPrNumber = prs[0].number;
      }
    }

    return {
      existingCommitSha,
      existingPrUrl,
      existingPrNumber,
      targetBranchHeadSha,
    };
  },
};

export async function applyApprovedGitHubProposal(params: {
  proposal: ImmutableGitHubProposal;
  userId: string;
  taskId: string;
  installationId: number;
  expectedProposalId?: string;
  expectedProposalHash?: string;
  expectedProposalVersion?: number;
  workerId?: string;
  leaseTtlMs?: number;
  journal: DurableRuntimeJournalStore;
  reconciler?: GitHubReconciler;
  writeFn?: typeof commitFilesAndOptionalPullRequest;
  env?: GitHubAppEnv;
}): Promise<{
  receipt: ToolReceiptRecord;
  branch: string;
  commitSha: string;
  prUrl?: string;
  reconciledFromRemote: boolean;
}> {
  verifyApprovalBinding({
    proposal: params.proposal,
    userId: params.userId,
    taskId: params.taskId,
    expectedProposalId: params.expectedProposalId,
    expectedProposalHash: params.expectedProposalHash,
    expectedProposalVersion: params.expectedProposalVersion,
  });

  const requestHash = params.proposal.proposalHash;
  const stepNode = 'applyApprovedWrite';
  const leaseOwner = params.workerId || `worker-${crypto.randomUUID().slice(0, 8)}`;

  const { receipt, acquired } = await params.journal.claimOrGetToolReceipt({
    taskId: params.taskId,
    userId: params.userId,
    stepNode,
    toolName: 'github_apply_approved',
    repo: params.proposal.repo,
    baseBranch: params.proposal.baseBranch,
    targetBranch: params.proposal.targetBranch,
    requestHash,
    leaseOwner,
    leaseTtlMs: params.leaseTtlMs,
  });

  if (!acquired && receipt.status === 'succeeded' && receipt.commitSha) {
    return {
      receipt,
      branch: params.proposal.targetBranch,
      commitSha: receipt.commitSha,
      prUrl: receipt.prUrl ?? undefined,
      reconciledFromRemote: false,
    };
  }

  const reconciler = params.reconciler ?? defaultGitHubReconciler;
  const writeFn = params.writeFn ?? commitFilesAndOptionalPullRequest;
  const commitMessageWithTrailer = params.proposal.commitMessage.includes(
    `Brilina-Op: ${receipt.operationId}`,
  )
    ? params.proposal.commitMessage
    : `${params.proposal.commitMessage}\n\nBrilina-Op: ${receipt.operationId}`;

  try {
    // Reconcile remote GitHub state BEFORE writing (prevents duplicate commit/PR on crash recovery)
    const remoteState = await reconciler.inspectRemoteOperationState({
      installationId: params.installationId,
      repo: params.proposal.repo,
      baseBranch: params.proposal.baseBranch,
      targetBranch: params.proposal.targetBranch,
      operationId: receipt.operationId,
      env: params.env,
    });

    if (
      remoteState.existingCommitSha &&
      (params.proposal.action === 'branch-commit' || remoteState.existingPrUrl)
    ) {
      const reconciled = await params.journal.updateToolReceiptOutcome({
        operationId: receipt.operationId,
        fencingToken: receipt.fencingToken,
        status: 'succeeded',
        commitSha: remoteState.existingCommitSha,
        prNumber: remoteState.existingPrNumber ?? null,
        prUrl: remoteState.existingPrUrl ?? null,
        resultJson: {
          reconciled: true,
          branch: params.proposal.targetBranch,
          commitSha: remoteState.existingCommitSha,
          prUrl: remoteState.existingPrUrl,
        },
      });
      return {
        receipt: reconciled,
        branch: params.proposal.targetBranch,
        commitSha: remoteState.existingCommitSha,
        prUrl: remoteState.existingPrUrl,
        reconciledFromRemote: true,
      };
    }

    // Fencing check immediately before external write
    await params.journal.assertFencingToken(receipt.operationId, receipt.fencingToken);

    const writeResult = await writeFn({
      installationId: params.installationId,
      repo: params.proposal.repo,
      baseBranch: params.proposal.baseBranch,
      targetBranch: params.proposal.targetBranch,
      commitMessage: commitMessageWithTrailer,
      permissionLevel: params.proposal.permissionLevel,
      files: params.proposal.files.map((f) => ({ path: f.path, content: f.content })),
      prTitle: params.proposal.prTitle,
      prBody: params.proposal.prBody,
      expectedHeadSha: remoteState.targetBranchHeadSha ?? receipt.expectedHeadSha ?? undefined,
      skipCommitIfHeadMatchesSha: remoteState.existingCommitSha,
      existingPrUrl: remoteState.existingPrUrl,
      env: params.env,
    });

    const completed = await params.journal.updateToolReceiptOutcome({
      operationId: receipt.operationId,
      fencingToken: receipt.fencingToken,
      status: 'succeeded',
      commitSha: writeResult.commitSha,
      prUrl: writeResult.prUrl ?? null,
      resultJson: writeResult,
    });

    return {
      receipt: completed,
      branch: writeResult.branch,
      commitSha: writeResult.commitSha,
      prUrl: writeResult.prUrl,
      reconciledFromRemote: false,
    };
  } catch (err) {
    const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
    try {
      await params.journal.updateToolReceiptOutcome({
        operationId: receipt.operationId,
        fencingToken: receipt.fencingToken,
        status: 'outcome_unknown',
        errorMessage: safeMsg,
      });
    } catch {
      // If fencing token already advanced due to takeover, preserve StaleFencingTokenError if thrown
    }
    throw err;
  }
}
