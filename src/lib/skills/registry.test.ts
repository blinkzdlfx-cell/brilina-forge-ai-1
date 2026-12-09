import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_SKILL_BODY_TOKENS, validateParsedSkill } from './lint';
import {
  getCompactSkillCatalog,
  getSkillsBundleHash,
  loadSkill,
  loadSkillReference,
  narrowToolAllowlist,
  resolveSkillGuidance,
} from './registry';

test('First-party skills catalog exposes all 6 GitHub runtime skills with valid budgets', () => {
  const catalog = getCompactSkillCatalog();
  assert.equal(catalog.length, 6);
  const names = catalog.map((s) => s.name);
  assert.deepEqual(names, [
    'github-apply-approved',
    'github-change-proposal',
    'github-code-review',
    'github-multi-file-refactor',
    'github-pull-request',
    'github-workspace',
  ]);
  for (const entry of catalog) {
    assert.ok(entry.bodyTokens > 0 && entry.bodyTokens <= MAX_SKILL_BODY_TOKENS);
    assert.ok(entry.bodyTokens <= entry.tokenBudget);
    assert.match(entry.contentHash, /^[0-9a-f]{64}$/);
  }
  assert.match(getSkillsBundleHash(), /^[0-9a-f]{64}$/);
});

test('Progressive disclosure loads full body and declared references only', () => {
  const proposalSkill = loadSkill('github-change-proposal');
  assert.ok(proposalSkill);
  assert.equal(proposalSkill.metadata.risk, 'propose');

  const diffRef = loadSkillReference('github-change-proposal', '../_shared/diff-format.md');
  assert.ok(diffRef);
  assert.match(diffRef.content, /Unified Diff/i);

  // Undeclared reference on another skill is blocked
  const blockedRef = loadSkillReference('github-workspace', '../_shared/diff-format.md');
  assert.equal(blockedRef, null);
});

test('narrowToolAllowlist only narrows and NEVER widens base permissions', () => {
  const readOnlyBase = ['list_repo_files', 'read_repo_file', 'search_repo_code'];
  // Even selecting a write skill CANNOT inject write tools into readOnlyBase
  const narrowed = narrowToolAllowlist(readOnlyBase, ['github-pull-request']);
  assert.deepEqual(narrowed, []);

  // Selecting github-workspace narrows write permissions down to read tools
  const fullBase = [
    'list_repo_files',
    'read_repo_file',
    'search_repo_code',
    'propose_github_changes',
    'commit_approved_proposal',
  ];
  const workspaceOnly = narrowToolAllowlist(fullBase, ['github-workspace']);
  assert.deepEqual(workspaceOnly, [
    'list_repo_files',
    'read_repo_file',
    'search_repo_code',
  ]);
});

test('resolveSkillGuidance respects total token cap and records content hashes', () => {
  const resolved = resolveSkillGuidance(['github-workspace', 'github-code-review'], 3_000);
  assert.equal(resolved.skillRefs.length, 2);
  assert.ok(resolved.totalTokens <= 3_000);
  assert.match(resolved.promptSection, /Active First-Party Runtime Skills/);
});

test('validateParsedSkill rejects secret leakage, path traversal, and missing when-not-to-use', () => {
  const bad = validateParsedSkill({
    folderName: 'bad-skill',
    availableReferences: new Set(['_shared/safety.md']),
    markdown: `---
name: wrong-name
description: Short desc without when rules
metadata:
  brilina:
    suggestedPattern: "99"
    risk: write
    tokenBudget: 5000
    toolAllowlist:
      - read_repo_file
    references:
      - ../../secrets.txt
---

Body containing a leaked key ghp_abcdefghijklmnopqrstuvwxyz0123456789!
`,
  });

  assert.equal(bad.skill, undefined);
  assert.ok(bad.issues.length >= 6);
});
