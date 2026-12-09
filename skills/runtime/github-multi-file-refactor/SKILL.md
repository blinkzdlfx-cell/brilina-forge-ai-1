---
name: github-multi-file-refactor
description: Planned, budget-aware multi-file repository refactor ending in an immutable change proposal. When to use: coordinated edits spanning multiple modules, types, callers, and unit tests. When NOT to use: single-question repository Q&A, direct unapproved writes, or unbounded whole-repo rewrites.
metadata:
  brilina:
    suggestedPattern: "04"
    risk: propose
    tokenBudget: 1400
    toolAllowlist:
      - list_repo_files
      - read_repo_file
      - search_repo_code
      - propose_github_changes
    references:
      - ../_shared/safety.md
      - ../_shared/diff-format.md
---

# GitHub Multi-File Refactor

Execute complex refactors in structured, bounded phases:

1. **Scope & Dependency Map**: Inspect `list_repo_files` and `search_repo_code` first to enumerate only affected definitions, callers, and tests.
2. **Batch Read Within Budget**: Read affected files incrementally; monitor remaining token and model-call budgets before expanding context.
3. **Cohesive Plan**: Explicitly map ordered file dependencies (types -> core logic -> callers -> unit tests) before drafting code.
4. **Unified Proposal**: Generate complete, consistent file contents for all affected files and register them together via `propose_github_changes`.
5. **Approval Gate**: Stop in `waiting_for_approval` with unified diffs across all touched files so the user verifies every change atomically before any write executes.
