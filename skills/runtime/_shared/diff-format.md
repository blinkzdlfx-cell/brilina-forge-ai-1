# Shared Unified Diff & Proposal Format

When proposing repository edits, always output exact full target file contents alongside valid unified diffs (`--- a/<path>`, `+++ b/<path>`, hunk headers).

Required proposal fields:
- `repo`: `owner/repo`
- `baseBranch`: verified safe base branch
- `targetBranch`: non-default working branch
- `commitMessage`: concise imperative summary (max 72 chars on line 1)
- `files`: array of `{ path, operation: "create" | "update", originalContent, content }`

Never truncate proposed code inside `content` or replace unchanged sections with `// ... existing code ...` placeholders.
