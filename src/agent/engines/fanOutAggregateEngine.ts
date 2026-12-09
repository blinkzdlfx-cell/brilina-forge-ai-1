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

/**
 * Fan-Out & Aggregate Engine covering:
 *   - 03 Parallelization (bounded parallel sub-perspectives using child budget scopes)
 *   - 09 Tree-of-Thoughts (candidate exploration, numeric heuristic scoring, prune & expand best path)
 *   - 10 Voting / consensus (independent candidates + consensus vote aggregator)
 *
 * Concurrency is strictly clamped by `input.maxParallelism` (default 1, hard cap 2).
 */
export async function runFanOutAggregateEngine(
  input: EngineRunInput,
): Promise<EngineRunOutput> {
  const isRepoChange =
    (input.permissionLevel === 'branch-commit' ||
      input.permissionLevel === 'pull-request') &&
    Boolean(input.githubRepo);
  const activeSecrets = input.credentials?.apiKey ? [input.credentials.apiKey] : [];

  let totalUsage = initialZeroUsage();
  const decisions: string[] = [`Engine=fan-out-aggregate pattern=${input.patternId}`];

  const lenses =
    input.patternId === '09'
      ? ['Branch A: Minimal Safe Change', 'Branch B: Modular Architectural Approach']
      : input.patternId === '10'
        ? ['Candidate 1: Correctness First', 'Candidate 2: Resilience & Simplicity']
        : ['Perspective 1: Implementation & Interfaces', 'Perspective 2: Edge Cases & Testing'];

  const remaining = input.budget.getRemaining('root');
  const maxConc = Math.min(Math.max(input.maxParallelism, 1), 2);
  const perBranchCalls = 1;
  const perBranchTokens = Math.max(2_000, Math.floor((remaining.tokens * 0.6) / lenses.length));

  const outputs: Array<{ label: string; text: string; score: number }> = [];

  if (remaining.calls >= lenses.length + 1 && remaining.tokens >= perBranchTokens * lenses.length) {
    for (let i = 0; i < lenses.length; i += maxConc) {
      const wave = lenses.slice(i, i + maxConc);
      const waveResults = await Promise.all(
        wave.map(async (label, waveIdx) => {
          const scopeId = `fan-${input.patternId}-${i + waveIdx}`;
          input.budget.reserveChildScope({
            parentScopeId: 'root',
            childScopeId: scopeId,
            calls: perBranchCalls,
            tokens: perBranchTokens,
          });
          try {
            input.callSequenceCounter.value += 1;
            const call = await invokeModelWithBudgetAndJournal({
              taskId: input.taskId,
              userId: input.userId,
              stepNode: 'executePattern',
              branchOrRole: label,
              callSequence: input.callSequenceCounter.value,
              scopeId,
              provider: input.provider,
              model: input.model,
              credentials: input.credentials,
              systemInstruction:
                input.patternId === '09'
                  ? `Tree-of-Thoughts (${label}): Propose solution approach and return JSON {"approach":"...","score":1-10,"details":"..."}`
                  : `Analyze from angle (${label}). Be concise, concrete, and accurate.`,
              prompt: `Objective:\n${input.prompt}\n\nContext:\n${input.gatheredContext}`,
              jsonMode: input.patternId === '09',
              skillHashes: input.skillHashes,
              budget: input.budget,
              journal: input.journal,
              completeModel: input.completeModel,
            });
            totalUsage = accumulateUsage(totalUsage, call.usage);
            let score = 5;
            if (input.patternId === '09') {
              const obj = parseStructuredJsonObject(call.text);
              const rawScore = Number(obj?.score);
              if (Number.isFinite(rawScore)) score = rawScore;
            }
            input.budget.settleChildScope(scopeId, 'completed');
            return { label, text: call.text, score };
          } catch (err) {
            input.budget.settleChildScope(scopeId, 'cancelled');
            throw err;
          }
        }),
      );
      outputs.push(...waveResults);
    }

    if (input.patternId === '09') {
      outputs.sort((a, b) => b.score - a.score);
      decisions.push(
        `Tree-of-Thoughts pruned weak branch and selected top branch "${outputs[0]?.label}" (score=${outputs[0]?.score})`,
      );
    } else if (input.patternId === '10') {
      decisions.push(`Voting/consensus evaluated ${outputs.length} candidates`);
    } else {
      decisions.push(`Parallelization ran ${outputs.length} branches (maxParallelism=${maxConc})`);
    }
  }

  // Aggregation / Final expansion call
  input.callSequenceCounter.value += 1;
  const synthCall = await invokeModelWithBudgetAndJournal({
    taskId: input.taskId,
    userId: input.userId,
    stepNode: 'executePattern',
    branchOrRole: 'aggregator',
    callSequence: input.callSequenceCounter.value,
    provider: input.provider,
    model: input.model,
    credentials: input.credentials,
    systemInstruction: buildBaseSystemInstruction({
      isRepoChange,
      roleInstruction:
        input.patternId === '09'
          ? 'Expand the highest-scoring Tree-of-Thoughts branch into the complete final deliverable.'
          : input.patternId === '10'
            ? 'Determine the strongest consensus answer across candidates and produce the final deliverable.'
            : 'Synthesize the parallel branch analyses into one cohesive final response.',
      skillGuidance: input.systemSkillGuidance,
    }),
    prompt: [
      `Objective:\n${input.prompt}`,
      outputs.length > 0
        ? `Candidate / Branch Outputs:\n${outputs.map((o) => `### ${o.label} (score=${o.score})\n${o.text}`).join('\n\n')}`
        : `Context:\n${input.gatheredContext}`,
    ].join('\n\n'),
    jsonMode: isRepoChange,
    skillHashes: input.skillHashes,
    budget: input.budget,
    journal: input.journal,
    completeModel: input.completeModel,
  });
  totalUsage = accumulateUsage(totalUsage, synthCall.usage);

  const extracted = extractProposedFilesAndMetadata({
    rawText: synthCall.text,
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
      synthCall.credentialSource !== 'unknown'
        ? synthCall.credentialSource
        : (input.credentials?.source ?? 'unknown'),
  };
}
