---
name: github-apply-approved
description: Execute an already-approved immutable GitHub write proposal with durable receipts and reconciliation. When to use: after explicit user approval bound to a verified proposalId and proposalHash. When NOT to use: unapproved edits, drafting new diffs, or altering files outside the approved proposal hash.
metadata:
  brilina:
    suggestedPattern: "14"
    risk: write
    tokenBudget: 950
    toolAllowlist:
      - commit_approved_proposal
    references:
      - ../_shared/safety.md
---

# GitHub Apply Approved Proposal

Execute ONLY exact user-approved proposals:

1. Verify `proposalId`, `proposalVersion`, and `proposalHash` match the active stored proposal for `(userId, taskId)`.
2. Claim a durable `(taskId, stepNode, requestHash)` receipt lease and acquire a monotonic fencing token before contacting GitHub.
3. Reconcile remote branch refs, commits carrying the deterministic `Brilina-Op` trailer, and existing open PRs before issuing any write so retries after crashes never duplicate commits.
4. Enforce expected-head compare-and-swap on the non-default target branch. Abort immediately if the fencing token changed or approval expired/revoked.
5. Report exact commit SHA and branch name returned by `commit_approved_proposal`.
