---
name: github-workspace
description: Read-only repository structure inspection and architecture Q&A. When to use: understanding codebase layout, locating symbols, explaining modules, or checking recent commits without editing files. When NOT to use: writing code, generating patches, reviewing security bugs in depth, or committing/opening PRs.
metadata:
  brilina:
    suggestedPattern: "02"
    risk: read
    tokenBudget: 900
    toolAllowlist:
      - list_repo_files
      - read_repo_file
      - search_repo_code
      - list_repo_commits
      - search_knowledge
    references:
      - ../_shared/safety.md
---

# GitHub Workspace Inspection

Follow progressive repository inspection within budget:

1. Call `list_repo_files` on the configured branch once to inspect repository layout before opening individual files.
2. Call `search_repo_code` to pinpoint symbol definitions, route handlers, schemas, or tests instead of reading unrelated files.
3. Open only the minimum files via `read_repo_file` needed to answer the user's architectural or implementation question accurately.
4. Use `list_repo_commits` only when recent history or regression timing is directly relevant.
5. Cite exact repository paths and line/symbol evidence observed from tool outputs. Never invent unseen file contents or claim tests passed without evidence.
6. Stay strictly read-only: never propose commits or alter branches in this skill.
