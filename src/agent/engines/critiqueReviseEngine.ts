import { invokeModelWithBudgetAndJournal } from '../../lib/ai/adapter';
import {
  accumulateUsage,
  buildBaseSystemInstruction,
  extractProposedFilesAndMetadata,
  initialZeroUsage,
  type EngineRunInput,
  type EngineRunOutput,
} from './types';

/**
 * Critique & Revise Engine covering:
 *   - 05 Reflection (draft -> structured critique -> revised final)
 *   - 08 Self-correction (draft -> invariant/defect check -> self-repaired final)
 */
export async function runCritiqueReviseEngine(
  input: EngineRunInput,
): Promise<EngineRunOutput> {
  const isRepoChange =
    (input.permissionLevel === 'branch-commit' ||
      input.permissionLevel === 'pull-request') &&
    Boolean(input.githubRepo);
  const activeSecrets = input.credentials?.apiKey ? [input.credentials.apiKey] : [];

  let totalUsage = initialZeroUsage();
  let lastCredentialSource: 'byok' | 'system' | 'unknown' = input.credentials?.source ?? 'unknown';
  const decisions: string[] = [`Engine=critique-revise pattern=${input.patternId}`];

  // Step 1: Initial Draft
  input.callSequenceCounter.value += 1;
  const draftCall = await invokeModelWithBudgetAndJournal({
    taskId: input.taskId,
    userId: input.userId,
    stepNode: 'executePattern',
    branchOrRole: 'draft',
    callSequence: input.callSequenceCounter.value,
    provider: input.provider,
    model: input.model,
    credentials: input.credentials,
    systemInstruction: buildBaseSystemInstruction({
      isRepoChange,
      roleInstruction: 'Produce an initial comprehensive solution.',
      skillGuidance: input.systemSkillGuidance,
    }),
    prompt: [
      `Objective:\n${input.prompt}`,
      input.gatheredContext ? `Context:\n${input.gatheredContext}` : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
    jsonMode: isRepoChange,
    skillHashes: input.skillHashes,
    budget: input.budget,
    journal: input.journal,
    completeModel: input.completeModel,
  });
  totalUsage = accumulateUsage(totalUsage, draftCall.usage);
  if (draftCall.credentialSource !== 'unknown') {
    lastCredentialSource = draftCall.credentialSource;
  }
  let bestText = draftCall.text;

  // Step 2 & 3: Critique + Revision if budget permits (>= 2 remaining calls)
  if (input.budget.getRemaining('root').calls >= 2) {
    input.callSequenceCounter.value += 1;
    const critiqueCall = await invokeModelWithBudgetAndJournal({
      taskId: input.taskId,
      userId: input.userId,
      stepNode: 'executePattern',
      branchOrRole: input.patternId === '05' ? 'evaluator-optimizer-critique' : 'reflection-critique',
      callSequence: input.callSequenceCounter.value,
      provider: input.provider,
      model: input.model,
      credentials: input.credentials,
      systemInstruction:
        input.patternId === '05'
          ? 'Evaluate the draft against correctness, completeness, safety, and explicit acceptance criteria. Reply PASS if it meets all criteria; otherwise list concrete defects.'
          : 'Reflect critically on clarity, edge cases, completeness, and safety. List concrete improvements.',
      prompt: `Objective:\n${input.prompt}\n\nDraft:\n${draftCall.text}`,
      skillHashes: input.skillHashes,
      budget: input.budget,
      journal: input.journal,
      completeModel: input.completeModel,
    });
    totalUsage = accumulateUsage(totalUsage, critiqueCall.usage);

    if (!/^PASS\b/i.test(critiqueCall.text.trim()) && input.budget.getRemaining('root').calls >= 1) {
      input.callSequenceCounter.value += 1;
      const reviseCall = await invokeModelWithBudgetAndJournal({
        taskId: input.taskId,
        userId: input.userId,
        stepNode: 'executePattern',
        branchOrRole: 'revise',
        callSequence: input.callSequenceCounter.value,
        provider: input.provider,
        model: input.model,
        credentials: input.credentials,
        systemInstruction: buildBaseSystemInstruction({
          isRepoChange,
          roleInstruction: 'Revise the draft to resolve every point raised in the critique.',
          skillGuidance: input.systemSkillGuidance,
        }),
        prompt: `Objective:\n${input.prompt}\n\nInitial Draft:\n${draftCall.text}\n\nCritique:\n${critiqueCall.text}`,
        jsonMode: isRepoChange,
        skillHashes: input.skillHashes,
        budget: input.budget,
        journal: input.journal,
        completeModel: input.completeModel,
      });
      totalUsage = accumulateUsage(totalUsage, reviseCall.usage);
      bestText = reviseCall.text;
      decisions.push(`Pattern ${input.patternId} completed critique & revision cycle`);
    } else {
      decisions.push(`Pattern ${input.patternId} critique passed without requiring revision`);
    }
  }

  const extracted = extractProposedFilesAndMetadata({
    rawText: bestText,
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
    credentialSource: lastCredentialSource,
  };
}
