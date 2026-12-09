/**
 * ============================================================================
 * Brilina Forge AI — First-Party Skills Validator & Compiler Helpers
 * ============================================================================
 * Pure validator enforcing Agent Skills specification safety & budget invariants:
 *   - Valid YAML frontmatter with name matching folder slug
 *   - Explicit "When to use:" and "When NOT to use:" guidance
 *   - Valid metadata.brilina (suggestedPattern, risk, tokenBudget, toolAllowlist, references)
 *   - Safe relative references pointing inside skills/runtime (no traversal)
 *   - <= 2,000 token body cap per skill
 *   - Zero hardcoded secrets (detectSecretExposures)
 *   - Zero executable script files inside first-party skills
 */
import crypto from 'crypto';
import { estimateTokenCount } from '../ai/capabilities';
import { detectSecretExposures } from '../redaction';
import type { PatternId } from '../types';

export type SkillRiskLevel = 'read' | 'propose' | 'write';

export interface SkillMetadataBrilina {
  suggestedPattern: PatternId;
  risk: SkillRiskLevel;
  tokenBudget: number;
  toolAllowlist: string[];
  references: string[];
}

export interface ParsedRuntimeSkill {
  name: string;
  description: string;
  body: string;
  bodyTokens: number;
  contentHash: string;
  metadata: SkillMetadataBrilina;
}

export interface SkillLintIssue {
  skill: string;
  message: string;
}

const VALID_PATTERNS = new Set<string>([
  '01', '02', '03', '04', '05',
  '06', '07', '08', '09', '10',
  '11', '12', '13', '14', '15',
  '16', '17', '18', '19', '20',
]);

const VALID_RISKS = new Set<string>(['read', 'propose', 'write']);

export const MAX_SKILL_BODY_TOKENS = 2000;

export function parseSimpleSkillFrontmatter(markdown: string): {
  frontmatter: Record<string, any>;
  body: string;
} {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    throw new Error('Skill file must start with YAML frontmatter (---).');
  }
  const endIdx = normalized.indexOf('\n---\n', 4);
  if (endIdx === -1) {
    throw new Error('Skill file is missing closing YAML frontmatter delimiter (---).');
  }

  const yamlBlock = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 5).trim();
  const root: Record<string, any> = {};

  const lines = yamlBlock.split('\n');
  let currentL1Key: string | null = null;
  let currentL2Key: string | null = null;
  let currentL3ListKey: string | null = null;

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();

    if (indent === 0) {
      currentL2Key = null;
      currentL3ListKey = null;
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx === -1) continue;
      const key = trimmed.slice(0, colonIdx).trim();
      const val = trimmed.slice(colonIdx + 1).trim();
      currentL1Key = key;
      if (val === '') {
        root[key] = {};
      } else {
        root[key] = stripQuotes(val);
      }
    } else if (indent === 2 && currentL1Key) {
      currentL3ListKey = null;
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx === -1) continue;
      const key = trimmed.slice(0, colonIdx).trim();
      const val = trimmed.slice(colonIdx + 1).trim();
      currentL2Key = key;
      if (typeof root[currentL1Key] !== 'object' || root[currentL1Key] === null) {
        root[currentL1Key] = {};
      }
      root[currentL1Key][key] = val === '' ? {} : stripQuotes(val);
    } else if (indent === 4 && currentL1Key && currentL2Key) {
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx === -1) continue;
      const key = trimmed.slice(0, colonIdx).trim();
      const val = trimmed.slice(colonIdx + 1).trim();
      const parent = root[currentL1Key][currentL2Key];
      if (val === '') {
        currentL3ListKey = key;
        parent[key] = [];
      } else {
        currentL3ListKey = null;
        if (/^\d+$/.test(val)) {
          parent[key] = Number(val);
        } else {
          parent[key] = stripQuotes(val);
        }
      }
    } else if (indent >= 6 && trimmed.startsWith('- ') && currentL1Key && currentL2Key && currentL3ListKey) {
      const itemVal = stripQuotes(trimmed.slice(2).trim());
      const list = root[currentL1Key][currentL2Key][currentL3ListKey];
      if (Array.isArray(list)) {
        list.push(itemVal);
      }
    }
  }

  return { frontmatter: root, body };
}

function stripQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

export function validateParsedSkill(params: {
  folderName: string;
  markdown: string;
  availableReferences: Set<string>;
}): { skill?: ParsedRuntimeSkill; issues: SkillLintIssue[] } {
  const issues: SkillLintIssue[] = [];
  const label = params.folderName;

  let frontmatter: Record<string, any>;
  let body: string;
  try {
    const parsed = parseSimpleSkillFrontmatter(params.markdown);
    frontmatter = parsed.frontmatter;
    body = parsed.body;
  } catch (err) {
    issues.push({
      skill: label,
      message: err instanceof Error ? err.message : 'Invalid YAML frontmatter.',
    });
    return { issues };
  }

  const name = typeof frontmatter.name === 'string' ? frontmatter.name.trim() : '';
  if (!name || !/^[a-z0-9-]+$/.test(name)) {
    issues.push({ skill: label, message: 'Frontmatter "name" must be a non-empty kebab-case slug.' });
  } else if (name !== params.folderName) {
    issues.push({
      skill: label,
      message: `Frontmatter name "${name}" does not match folder name "${params.folderName}".`,
    });
  }

  const description = typeof frontmatter.description === 'string' ? frontmatter.description.trim() : '';
  if (!description || description.length < 20) {
    issues.push({ skill: label, message: 'Frontmatter "description" is missing or too short.' });
  } else {
    if (!/when to use:/i.test(description)) {
      issues.push({ skill: label, message: 'Description must specify "When to use:".' });
    }
    if (!/when not to use:/i.test(description)) {
      issues.push({ skill: label, message: 'Description must specify "When NOT to use:".' });
    }
  }

  const brilina = frontmatter?.metadata?.brilina;
  if (!brilina || typeof brilina !== 'object') {
    issues.push({ skill: label, message: 'Missing metadata.brilina block.' });
    return { issues };
  }

  const suggestedPattern = String(brilina.suggestedPattern || '');
  if (!VALID_PATTERNS.has(suggestedPattern)) {
    issues.push({
      skill: label,
      message: `Invalid metadata.brilina.suggestedPattern "${suggestedPattern}".`,
    });
  }

  const risk = String(brilina.risk || '');
  if (!VALID_RISKS.has(risk)) {
    issues.push({
      skill: label,
      message: `Invalid metadata.brilina.risk "${risk}". Expected read | propose | write.`,
    });
  }

  const tokenBudget = Number(brilina.tokenBudget);
  if (!Number.isFinite(tokenBudget) || tokenBudget <= 0 || tokenBudget > MAX_SKILL_BODY_TOKENS) {
    issues.push({
      skill: label,
      message: `tokenBudget (${tokenBudget}) must be between 1 and ${MAX_SKILL_BODY_TOKENS}.`,
    });
  }

  const toolAllowlist = Array.isArray(brilina.toolAllowlist)
    ? brilina.toolAllowlist.map((t: any) => String(t).trim()).filter(Boolean)
    : [];
  if (toolAllowlist.length === 0) {
    issues.push({ skill: label, message: 'toolAllowlist must contain at least one tool.' });
  }

  const references = Array.isArray(brilina.references)
    ? brilina.references.map((r: any) => String(r).trim()).filter(Boolean)
    : [];
  for (const ref of references) {
    if (ref.startsWith('/') || ref.includes('\\')) {
      issues.push({ skill: label, message: `Unsafe reference path "${ref}".` });
      continue;
    }
    const normalized = ref.replace(/^\.\.\//, '');
    if (normalized.startsWith('../') || !params.availableReferences.has(normalized)) {
      issues.push({
        skill: label,
        message: `Reference "${ref}" does not resolve to an allowed shared/local markdown file.`,
      });
    }
  }

  if (!body || body.length < 30) {
    issues.push({ skill: label, message: 'Skill markdown body is missing or empty.' });
  }

  const bodyTokens = estimateTokenCount(body);
  if (bodyTokens > MAX_SKILL_BODY_TOKENS) {
    issues.push({
      skill: label,
      message: `Skill body exceeds ${MAX_SKILL_BODY_TOKENS} token cap (estimated ${bodyTokens} tokens).`,
    });
  }
  if (Number.isFinite(tokenBudget) && bodyTokens > tokenBudget) {
    issues.push({
      skill: label,
      message: `Skill body (${bodyTokens} tokens) exceeds declared tokenBudget (${tokenBudget}).`,
    });
  }

  const secretHits = detectSecretExposures(params.markdown);
  if (secretHits.length > 0) {
    issues.push({
      skill: label,
      message: `Secret pattern detected inside skill file: ${secretHits.join(', ')}.`,
    });
  }

  if (issues.length > 0) {
    return { issues };
  }

  const contentHash = crypto
    .createHash('sha256')
    .update(params.markdown.replace(/\r\n/g, '\n'), 'utf8')
    .digest('hex');

  return {
    skill: {
      name,
      description,
      body,
      bodyTokens,
      contentHash,
      metadata: {
        suggestedPattern: suggestedPattern as PatternId,
        risk: risk as SkillRiskLevel,
        tokenBudget,
        toolAllowlist,
        references: references.map((r: string) => r.replace(/^\.\.\//, '')),
      },
    },
    issues: [],
  };
}
