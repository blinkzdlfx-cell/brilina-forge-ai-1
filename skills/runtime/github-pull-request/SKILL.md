---
name: github-pull-request
description: Open or reconcile an approved pull request from a non-default working branch without auto-merging. When to use: creating a PR after approved changes or updating PR metadata cleanly on an existing working branch. When NOT to use: committing directly to default branches, merging PRs, or writing without an approved proposal.
metadata:
  brilina:
    suggestedPattern: "14"
    risk: write
    tokenBudget: 1000
    toolAllowlist:
      - commit_approved_proposal
      - open_pull_request
    references:
      - ../_shared/safety.md
      - ../_shared/pr-template.md
---

# GitHub Pull Request Delivery

Deliver approved work as a clean, non-merged Pull Request:

1. Confirm permission level is `pull-request` and target branch differs from `baseBranch` and default/protected branches.
2. Check for an already-open PR matching `head=owner:targetBranch` and `base=baseBranch` before calling `open_pull_request` so recovery retries never open duplicate PRs.
3. Include concise Summary, Verification, and Safety Notes sections in the PR body.
4. Never merge pull requests, dismiss reviews, or modify branch protection settings.
