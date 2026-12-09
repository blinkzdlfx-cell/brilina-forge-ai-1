/**
 * ============================================================================
 * Brilina Forge AI — 20 Selectable Agentic Patterns Registry
 * ============================================================================
 * Maps all 20 named patterns (`01`..`20`) onto 4 core execution engines plus
 * cross-cutting guardrails / HITL / RAG-Memory controllers.
 */
import type { PatternId } from '../lib/types';

export type PatternEngineKind =
  | 'step-loop'
  | 'routing'
  | 'critique-revise'
  | 'fan-out-aggregate'
  | 'delegate-by-role'
  | 'rag-memory'
  | 'middleware';

export interface AgentPatternDefinition {
  id: PatternId;
  slug: string;
  label: string;
  engine: PatternEngineKind;
  description: string;
  defaultMaxCalls: number;
  defaultMaxParallelism: number;
  supportsRepoWrite: boolean;
}

export const AGENT_PATTERNS: readonly AgentPatternDefinition[] = [
  {
    id: '01',
    slug: '01-prompt-chaining',
    label: '01 Prompt chaining',
    engine: 'step-loop',
    description: 'Sequential multi-stage decomposition with deterministic handoffs between steps.',
    defaultMaxCalls: 6,
    defaultMaxParallelism: 1,
    supportsRepoWrite: true,
  },
  {
    id: '02',
    slug: '02-routing',
    label: '02 Routing',
    engine: 'routing',
    description: 'Classifies objective complexity and dispatches a specialized engineering workflow.',
    defaultMaxCalls: 5,
    defaultMaxParallelism: 1,
    supportsRepoWrite: true,
  },
  {
    id: '03',
    slug: '03-parallelization',
    label: '03 Parallelization',
    engine: 'fan-out-aggregate',
    description: 'Runs bounded parallel sub-analyses (<=2 active branches) and aggregates findings.',
    defaultMaxCalls: 8,
    defaultMaxParallelism: 2,
    supportsRepoWrite: true,
  },
  {
    id: '04',
    slug: '04-orchestrator-workers',
    label: '04 Orchestrator-workers',
    engine: 'delegate-by-role',
    description: 'Orchestrator assigns scoped tasks to worker roles under child token budgets.',
    defaultMaxCalls: 10,
    defaultMaxParallelism: 2,
    supportsRepoWrite: true,
  },
  {
    id: '05',
    slug: '05-reflection',
    label: '05 Reflection',
    engine: 'critique-revise',
    description: 'Drafts solution, reflects on correctness/edge cases, and produces a refined revision.',
    defaultMaxCalls: 6,
    defaultMaxParallelism: 1,
    supportsRepoWrite: true,
  },
  {
    id: '06',
    slug: '06-planning',
    label: '06 Planning',
    engine: 'step-loop',
    description: 'Builds explicit architectural plan and dependency order before code synthesis.',
    defaultMaxCalls: 6,
    defaultMaxParallelism: 1,
    supportsRepoWrite: true,
  },
  {
    id: '07',
    slug: '07-tool-use',
    label: '07 Tool use',
    engine: 'step-loop',
    description: 'Structured JSON-envelope tool calling across permitted repository inspection tools.',
    defaultMaxCalls: 8,
    defaultMaxParallelism: 1,
    supportsRepoWrite: true,
  },
  {
    id: '08',
    slug: '08-self-correction',
    label: '08 Self-correction',
    engine: 'critique-revise',
    description: 'Inspects initial result against verification invariants and repairs defects in place.',
    defaultMaxCalls: 6,
    defaultMaxParallelism: 1,
    supportsRepoWrite: true,
  },
  {
    id: '09',
    slug: '09-tree-of-thoughts',
    label: '09 Tree-of-thoughts',
    engine: 'fan-out-aggregate',
    description: 'Explores multiple reasoning branches, scores candidates, prunes, and advances best path.',
    defaultMaxCalls: 9,
    defaultMaxParallelism: 2,
    supportsRepoWrite: true,
  },
  {
    id: '10',
    slug: '10-voting-consensus',
    label: '10 Voting / consensus',
    engine: 'fan-out-aggregate',
    description: 'Evaluates independent candidate responses and synthesizes majority consensus.',
    defaultMaxCalls: 8,
    defaultMaxParallelism: 2,
    supportsRepoWrite: true,
  },
  {
    id: '11',
    slug: '11-goal-oriented-loops',
    label: '11 Goal-oriented loops',
    engine: 'step-loop',
    description: 'Iteratively evaluates measurable goal criteria until met or budget ceiling reached.',
    defaultMaxCalls: 8,
    defaultMaxParallelism: 1,
    supportsRepoWrite: true,
  },
  {
    id: '12',
    slug: '12-agentic-rag',
    label: '12 Agentic RAG',
    engine: 'rag-memory',
    description: 'Formulates search queries, grades retrieved knowledge relevance, and grounds output.',
    defaultMaxCalls: 6,
    defaultMaxParallelism: 1,
    supportsRepoWrite: true,
  },
  {
    id: '13',
    slug: '13-memory',
    label: '13 Memory',
    engine: 'rag-memory',
    description: 'Loads relevant user-scoped persistent memories and grounds decisions with continuity.',
    defaultMaxCalls: 5,
    defaultMaxParallelism: 1,
    supportsRepoWrite: true,
  },
  {
    id: '14',
    slug: '14-human-in-the-loop',
    label: '14 Human-in-the-loop',
    engine: 'middleware',
    description: 'Explicit human review checkpoint prior to external mutations or high-impact changes.',
    defaultMaxCalls: 5,
    defaultMaxParallelism: 1,
    supportsRepoWrite: true,
  },
  {
    id: '15',
    slug: '15-guardrails',
    label: '15 Guardrails',
    engine: 'middleware',
    description: 'Strict secret-leak, path-traversal, branch-protection, and output schema enforcement.',
    defaultMaxCalls: 5,
    defaultMaxParallelism: 1,
    supportsRepoWrite: true,
  },
  {
    id: '16',
    slug: '16-role-playing',
    label: '16 Role-playing',
    engine: 'delegate-by-role',
    description: 'Executes under an explicit principal-engineer / security-auditor specialist lens.',
    defaultMaxCalls: 5,
    defaultMaxParallelism: 1,
    supportsRepoWrite: true,
  },
  {
    id: '17',
    slug: '17-multi-agent',
    label: '17 Multi-agent',
    engine: 'delegate-by-role',
    description: 'Coordinates Architect, Implementer, and Reviewer roles with explicit handoffs.',
    defaultMaxCalls: 10,
    defaultMaxParallelism: 2,
    supportsRepoWrite: true,
  },
  {
    id: '18',
    slug: '18-supervisory',
    label: '18 Supervisory',
    engine: 'delegate-by-role',
    description: 'Supervisor scopes specialist execution and verifies acceptance criteria before approval.',
    defaultMaxCalls: 9,
    defaultMaxParallelism: 2,
    supportsRepoWrite: true,
  },
  {
    id: '19',
    slug: '19-hierarchical',
    label: '19 Hierarchical',
    engine: 'delegate-by-role',
    description: 'Bounded two-level nested delegation enforcing strict child budget scopes (depth <= 2).',
    defaultMaxCalls: 12,
    defaultMaxParallelism: 2,
    supportsRepoWrite: true,
  },
  {
    id: '20',
    slug: '20-debate',
    label: '20 Debate',
    engine: 'delegate-by-role',
    description: 'Structured proposition, counter-argument, and synthesis (1 call default; opt-in multi-call).',
    defaultMaxCalls: 4,
    defaultMaxParallelism: 1,
    supportsRepoWrite: true,
  },
] as const;

export function getPatternDefinition(
  idOrSlug?: string | null,
): AgentPatternDefinition {
  const cleaned = (idOrSlug || '01').trim();
  const byId = AGENT_PATTERNS.find((p) => p.id === cleaned || p.slug === cleaned);
  if (byId) return byId;
  const prefix = cleaned.slice(0, 2);
  return AGENT_PATTERNS.find((p) => p.id === prefix) ?? AGENT_PATTERNS[0];
}
