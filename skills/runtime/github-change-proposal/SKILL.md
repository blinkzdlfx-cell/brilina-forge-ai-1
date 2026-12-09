---
name: github-change-proposal
description: Prepare verified file patches and immutable approval proposals without writing to GitHub. When to use: drafting concrete code changes, generating unified diffs, and registering an immutable proposal for human review. When NOT to use: read-only questions, already-approved commit execution, or direct branch writes without user approval.
metadata:
  brilina:
    suggestedPattern: "05"
    risk: propose
    tokenBudget: 1300
    toolAllowlist:
      - list_repo_files
      - read_repo_file
      - search_repo_code
      - propose_github_changes
    references:
      - ../_shared/safety.md
      - ../_shared/diff-format.md
---

# GitHub Change Proposal

Prepare clean, reviewable patches under immutable proposal governance:

1. Inspect existing targets with `read_repo_file` on the verified `baseBranch` before drafting edits so diffs accurately reflect real source lines.
2. Validate scope against `budget` and keep changes tightly focused on requested files.
3. Ensure the target working branch is non-default (never `main`, `master`, or `production`).
4. Construct complete file contents for every modified or created file—never omit sections with placeholder comments—and invoke `propose_github_changes`.
5. Pause cleanly in `waiting_for_approval` once the immutable proposal hash and unified diffs are registered so the user inspects the full diff before any GitHub write can occur.
