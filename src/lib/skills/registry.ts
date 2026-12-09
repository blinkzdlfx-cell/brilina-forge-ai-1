/**
 * ============================================================================
 * Brilina Forge AI — Progressive-Disclosure First-Party Skills Registry
 * ============================================================================
 * Reads strictly from the compile-time verified `compiledRegistry.ts` bundle
 * (zero runtime filesystem IO, works on Node.js, Neon Functions & CF Workers).
 *
 * Enforces:
 *   1. Compact catalog summary for routing / UI selection
 *   2. On-demand loading of selected skill bodies & declared references
 *   3. Strict tool allowlist NARROWING (skills can only intersect/narrow tools,
 *      never grant tools outside the caller's permission level)
 *   4. Content hashes for TaskDossier & llm_calls checkpoint lineage
 */
import type { SkillSelectionRef } from '../../agent/dossier';
import type { PatternId } from '../types';
import {
  COMPILED_SKILLS,
  COMPILED_SKILLS_BUNDLE_HASH,
  COMPILED_SKILL_REFERENCES,
} from './compiledRegistry';
import type { ParsedRuntimeSkill, SkillRiskLevel } from './lint';

export interface CompactSkillSummary {
  name: string;
  description: string;
  suggestedPattern: PatternId;
  risk: SkillRiskLevel;
  tokenBudget: number;
  bodyTokens: number;
  toolAllowlist: string[];
  contentHash: string;
}

export function getSkillsBundleHash(): string {
  return COMPILED_SKILLS_BUNDLE_HASH;
}

export function getCompactSkillCatalog(): CompactSkillSummary[] {
  return COMPILED_SKILLS.map((s) => ({
    name: s.name,
    description: s.description,
    suggestedPattern: s.metadata.suggestedPattern,
    risk: s.metadata.risk,
    tokenBudget: s.metadata.tokenBudget,
    bodyTokens: s.bodyTokens,
    toolAllowlist: [...s.metadata.toolAllowlist],
    contentHash: s.contentHash,
  }));
}

export function loadSkill(name: string): ParsedRuntimeSkill | null {
  const cleaned = name.trim();
  const found = COMPILED_SKILLS.find((s) => s.name === cleaned);
  if (!found) return null;
  return {
    ...found,
    metadata: {
      ...found.metadata,
      toolAllowlist: [...found.metadata.toolAllowlist],
      references: [...found.metadata.references],
    },
  };
}

export function loadSkillReference(
  skillName: string,
  referencePath: string,
): { path: string; content: string; sha256: string } | null {
  const skill = loadSkill(skillName);
  if (!skill) return null;
  const normalized = referencePath.replace(/^\.\.\//, '').trim();
  if (!skill.metadata.references.includes(normalized)) {
    return null;
  }
  const ref = COMPILED_SKILL_REFERENCES[normalized];
  return ref ? { ...ref } : null;
}

/**
 * Tool allowlist narrowing invariant:
 * A skill's `toolAllowlist` may ONLY NARROW the task's base tool set
 * (never add a write tool to a read-only task or widen execution scope).
 */
export function narrowToolAllowlist(
  baseAllowedTools: readonly string[],
  selectedSkillNames: readonly string[],
): string[] {
  if (!selectedSkillNames || selectedSkillNames.length === 0) {
    return [...baseAllowedTools];
  }

  let effective = new Set(baseAllowedTools);
  const validSkills = selectedSkillNames
    .map((n) => loadSkill(n))
    .filter((s): s is ParsedRuntimeSkill => s !== null);

  if (validSkills.length === 0) {
    return [...baseAllowedTools];
  }

  // Union of loaded selected skills' allowlists, strictly intersected with baseAllowedTools.
  // For single skill selection, effective is base ∩ skill.toolAllowlist.
  const combinedSkillAllow = new Set<string>();
  for (const skill of validSkills) {
    for (const tool of skill.metadata.toolAllowlist) {
      combinedSkillAllow.add(tool);
    }
  }

  effective = new Set([...effective].filter((t) => combinedSkillAllow.has(t)));
  return Array.from(effective);
}

export function resolveSkillGuidance(
  selectedSkillNames: readonly string[],
  maxTotalTokens: number = 3_200,
): {
  promptSection: string;
  skillRefs: SkillSelectionRef[];
  skillHashes: string[];
  totalTokens: number;
} {
  const loaded: ParsedRuntimeSkill[] = [];
  let runningTokens = 0;

  for (const name of selectedSkillNames) {
    const skill = loadSkill(name);
    if (!skill) continue;
    if (runningTokens + skill.bodyTokens > maxTotalTokens) {
      continue;
    }
    loaded.push(skill);
    runningTokens += skill.bodyTokens;
  }

  if (loaded.length === 0) {
    return {
      promptSection: '',
      skillRefs: [],
      skillHashes: [],
      totalTokens: 0,
    };
  }

  const sections = loaded.map(
    (s) =>
      `### Skill: ${s.name} (risk: ${s.metadata.risk}, hash: ${s.contentHash.slice(0, 12)})\n${s.body}`,
  );

  return {
    promptSection: `## Active First-Party Runtime Skills\n${sections.join('\n\n')}`,
    skillRefs: loaded.map((s) => ({
      name: s.name,
      contentHash: s.contentHash,
      estimatedTokens: s.bodyTokens,
      source: 'first-party',
    })),
    skillHashes: loaded.map((s) => `${s.name}:${s.contentHash}`),
    totalTokens: runningTokens,
  };
}
