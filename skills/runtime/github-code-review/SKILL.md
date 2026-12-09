---
name: github-code-review
description: Read-only repository code, reliability, and security review. When to use: auditing changes, hunting bugs, checking type-safety, reviewing auth/persistence/API correctness without making edits. When NOT to use: applying patches, creating branches, committing files, or opening pull requests.
metadata:
  brilina:
    suggestedPattern: "08"
    risk: read
    tokenBudget: 1100
    toolAllowlist:
      - list_repo_files
      - read_repo_file
      - search_repo_code
      - list_repo_commits
    references:
      - ../_shared/safety.md
---

# GitHub Code Review

Conduct a factual, evidence-backed code review:

1. Identify target files using `list_repo_files` and `search_repo_code` before reading full source with `read_repo_file`.
2. Classify findings by severity (`critical`, `high`, `medium`, `low`):
   - **Correctness & Edge Cases**: null/empty handling, race conditions, error propagation, idempotency.
   - **Security & Isolation**: tenant/`userId` boundaries, secret leakage, path traversal, auth checks.
   - **Reliability & Performance**: missing timeouts, unbounded loops/payloads, duplicate side effects.
3. For every finding, report exact file path, concrete failure mode, and minimal fix direction.
4. Keep output crisp and objective. Never fabricate findings, claim unexecuted test results, or invoke write tools.
