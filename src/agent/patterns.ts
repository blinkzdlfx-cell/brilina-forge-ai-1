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
  /** Capability hint only; actual writes remain gated by permission level and approval checks. */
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
    slug: '05-evaluator-optimizer',
    label: '05 Evaluator-optimizer',
    engine: 'critique-revise',
    description: 'Drafts a candidate, evaluates it against explicit criteria, and iterates until it meets the quality threshold.',
    defaultMaxCalls: 6,
    defaultMaxParallelism: 1,
    supportsRepoWrite: true,
  },
  {
    id: '06',
    slug: '06-react',
    label: '06 ReAct',
    engine: 'step-loop',
    description: 'Alternates reasoning with permitted actions, using observations to determine the next step.',
    defaultMaxCalls: 6,
    defaultMaxParallelism: 1,
    supportsRepoWrite: true,
  },
  {
    id: '07',
    slug: '07-plan-and-execute',
    label: '07 Plan-and-execute',
    engine: 'step-loop',
    description: 'Creates an explicit plan, executes its steps in order, and checks progress against the objective.',
    defaultMaxCalls: 8,
    defaultMaxParallelism: 1,
    supportsRepoWrite: true,
  },
  {
    id: '08',
    slug: '08-reflection',
    label: '08 Reflection',
    engine: 'critique-revise',
    description: 'Reviews its own intermediate work, identifies gaps, and revises the result.',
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
    slug: '10-self-consistency',
    label: '10 Self-consistency',
    engine: 'fan-out-aggregate',
    description: 'Samples independent reasoning paths and selects a consistent answer supported across them.',
    defaultMaxCalls: 8,
    defaultMaxParallelism: 2,
    supportsRepoWrite: true,
  },
  {
    id: '11',
    slug: '11-tool-use',
    label: '11 Tool use',
    engine: 'step-loop',
    description: 'Calls explicitly allowlisted tools through structured envelopes and uses their results to continue.',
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
    slug: '16-supervisor',
    label: '16 Supervisor',
    engine: 'delegate-by-role',
    description: 'Coordinates specialist work, assigns scoped tasks, and reviews outputs against acceptance criteria.',
    defaultMaxCalls: 5,
    defaultMaxParallelism: 1,
    supportsRepoWrite: true,
  },
  {
    id: '17',
    slug: '17-hierarchical-teams',
    label: '17 Hierarchical teams',
    engine: 'delegate-by-role',
    description: 'Organizes specialist agents into bounded teams with clear delegation and reporting lines.',
    defaultMaxCalls: 10,
    defaultMaxParallelism: 2,
    supportsRepoWrite: true,
  },
  {
    id: '18',
    slug: '18-hand-off',
    label: '18 Hand-off',
    engine: 'delegate-by-role',
    description: 'Transfers a well-scoped task and its required context to a designated agent or workflow.',
    defaultMaxCalls: 9,
    defaultMaxParallelism: 2,
    supportsRepoWrite: true,
  },
  {
    id: '19',
    slug: '19-agent-as-tool',
    label: '19 Agent-as-tool',
    engine: 'delegate-by-role',
    description: 'Invokes a specialized agent as a bounded tool and incorporates its result into the parent task.',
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
  throw new Error(`Unknown agent pattern "${cleaned}". Expected a registered pattern ID or slug.`);
}
