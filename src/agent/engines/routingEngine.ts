import {
  invokeModelWithBudgetAndJournal,
  parseStructuredJsonObject,
} from '../../lib/ai/adapter';
import {
  accumulateUsage,
  buildBaseSystemInstruction,
  extractProposedFilesAndMetadata,
  initialZeroUsage,
  type EngineRunInput,
  type EngineRunOutput,
} from './types';

export type RoutingTrack = 'architecture-qa' | 'security-review' | 'code-patch' | 'refactor';

/**
 * Deterministic fast-path classifier + LLM fallback ONLY when ambiguous.
 */
export function classifyRouteDeterministically(prompt: string, isRepoChange: boolean): {
  route: RoutingTrack | 'ambiguous';
  reason: string;
} {
  const lower = prompt.toLowerCase();
  if (isRepoChange && /\b(refactor|rename|migrate|split|multiple files)\b/.test(lower)) {
    return { route: 'refactor', reason: 'Detected multi-file refactor intent with write permission' };
  }
  if (isRepoChange) {
    return { route: 'code-patch', reason: 'Repository write permission enabled for targeted patch' };
  }
  if (/\b(security|audit|vulnerability|xss|injection|leak|review|bug)\b/.test(lower)) {
    return { route: 'security-review', reason: 'Detected code review / security audit keywords' };
  }
  if (/\b(explain|architecture|how does|where is|overview)\b/.test(lower)) {
    return { route: 'architecture-qa', reason: 'Detected architecture inspection keywords' };
  }
  return { route: 'ambiguous', reason: 'No clear deterministic track; escalating to hybrid classifier' };
}

const ROUTE_SPECIALIST_PROMPTS: Record<RoutingTrack, string> = {
  'architecture-qa':
    'Routed Track [Architecture QA]: Cite concrete modules, data flows, and clear dependency boundaries.',
  'security-review':
    'Routed Track [Security & Reliability Review]: Prioritize auth, tenant isolation, secret handling, idempotency, and error boundaries with severity labels.',
  'code-patch':
    'Routed Track [Targeted Code Patch]: Produce clean, complete, minimal file diffs ready for human review.',
  refactor:
    'Routed Track [Coordinated Refactor]: Map type -> core -> caller -> test dependencies explicitly before emitting complete file contents.',
};

/**
 * Routing Engine (Pattern 02): deterministic rules first, hybrid LLM classification only when ambiguous.
 */
export async function runRoutingEngine(input: EngineRunInput): Promise<EngineRunOutput> {
  const isRepoChange =
    (input.permissionLevel === 'branch-commit' ||
      input.permissionLevel === 'pull-request') &&
    Boolean(input.githubRepo);
  const activeSecrets = input.credentials?.apiKey ? [input.credentials.apiKey] : [];

  let totalUsage = initialZeroUsage();
  const decisions: string[] = [];

  const det = classifyRouteDeterministically(input.prompt, isRepoChange);
  let chosenTrack: RoutingTrack = det.route === 'ambiguous' ? 'architecture-qa' : det.route;

  if (det.route === 'ambiguous' && input.budget.getRemaining('root').calls >= 2) {
    input.callSequenceCounter.value += 1;
    const routeCall = await invokeModelWithBudgetAndJournal({
      taskId: input.taskId,
      userId: input.userId,
      stepNode: 'executePattern',
      branchOrRole: 'hybrid-router',
      callSequence: input.callSequenceCounter.value,
      provider: input.provider,
      model: input.model,
      credentials: input.credentials,
      systemInstruction:
        'Classify request into JSON: {"route":"architecture-qa"|"security-review"|"code-patch"|"refactor","rationale":"short"}',
      prompt: input.prompt,
      jsonMode: true,
      skillHashes: input.skillHashes,
      budget: input.budget,
      journal: input.journal,
      completeModel: input.completeModel,
    });
    totalUsage = accumulateUsage(totalUsage, routeCall.usage);
    const parsed = parseStructuredJsonObject(routeCall.text);
    const candidate = String(parsed?.route || '');
    if (
      candidate === 'architecture-qa' ||
      candidate === 'security-review' ||
      candidate === 'code-patch' ||
      candidate === 'refactor'
    ) {
      chosenTrack = candidate;
    }
    decisions.push(`Hybrid LLM router selected track "${chosenTrack}"`);
  } else {
    decisions.push(`Deterministic router selected track "${chosenTrack}" (${det.reason})`);
  }

  input.callSequenceCounter.value += 1;
  const specialistCall = await invokeModelWithBudgetAndJournal({
    taskId: input.taskId,
    userId: input.userId,
    stepNode: 'executePattern',
    branchOrRole: `routed-${chosenTrack}`,
    callSequence: input.callSequenceCounter.value,
    provider: input.provider,
    model: input.model,
    credentials: input.credentials,
    systemInstruction: buildBaseSystemInstruction({
      isRepoChange,
      roleInstruction: ROUTE_SPECIALIST_PROMPTS[chosenTrack],
      skillGuidance: input.systemSkillGuidance,
    }),
    prompt: [
      `User Objective:\n${input.prompt}`,
      input.gatheredContext ? `Context:\n${input.gatheredContext}` : '',
      input.lastError ? `Fix Error:\n${input.lastError}` : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
    jsonMode: isRepoChange,
    skillHashes: input.skillHashes,
    budget: input.budget,
    journal: input.journal,
    completeModel: input.completeModel,
  });
  totalUsage = accumulateUsage(totalUsage, specialistCall.usage);

  const extracted = extractProposedFilesAndMetadata({
    rawText: specialistCall.text,
    isRepoChange,
    prompt: input.prompt,
    activeSecrets,
  });

  return {
    executionResult: extracted.summary,
    proposedFiles: extracted.proposedFiles,
    commitMessage: extracted.commitMessage,
    prTitle: extracted.prTitle,
    prBody: extracted.prBody,
    decisions,
    usage: totalUsage,
    artifactRefs: [],
    toolCallCount: 0,
    guardrailPassed: true,
    guardrailWarnings: [],
    credentialSource:
      specialistCall.credentialSource !== 'unknown'
        ? specialistCall.credentialSource
        : (input.credentials?.source ?? 'unknown'),
  };
}
