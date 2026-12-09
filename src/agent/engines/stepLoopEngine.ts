import {
  invokeModelWithBudgetAndJournal,
  parseJsonActionEnvelope,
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
 * Step Loop Engine covering:
 *   - 01 Prompt chaining
 *   - 06 Planning (plan -> execute milestones)
 *   - 07 Tool use (JSON action envelope tool-execution loop gated by allowlist)
 *   - 11 Goal-oriented loops (draft -> goal criteria evaluation -> refine if incomplete)
 */
export async function runStepLoopEngine(input: EngineRunInput): Promise<EngineRunOutput> {
  const isRepoChange =
    (input.permissionLevel === 'branch-commit' ||
      input.permissionLevel === 'pull-request') &&
    Boolean(input.githubRepo);
  const activeSecrets = input.credentials?.apiKey ? [input.credentials.apiKey] : [];

  let totalUsage = initialZeroUsage();
  let lastCredentialSource: 'byok' | 'system' | 'unknown' = input.credentials?.source ?? 'unknown';
  const decisions: string[] = [`Engine=step-loop pattern=${input.patternId}`];
  let toolCallCount = 0;
  let workingContext = input.gatheredContext;
  let planOutline = '';

  // Stage A for 06 Planning: produce explicit milestone & dependency plan first
  if (input.patternId === '06' && input.budget.getRemaining('root').calls >= 2) {
    input.callSequenceCounter.value += 1;
    const planCall = await invokeModelWithBudgetAndJournal({
      taskId: input.taskId,
      userId: input.userId,
      stepNode: 'executePattern',
      branchOrRole: 'planning-outline',
      callSequence: input.callSequenceCounter.value,
      provider: input.provider,
      model: input.model,
      credentials: input.credentials,
      systemInstruction: buildBaseSystemInstruction({
        isRepoChange: false,
        roleInstruction:
          'Phase 1 (Planning): Produce a concise ordered engineering implementation plan identifying touched files, invariants, and edge cases.',
        skillGuidance: input.systemSkillGuidance,
      }),
      prompt: `Objective:\n${input.prompt}\n\nContext:\n${workingContext}`,
      skillHashes: input.skillHashes,
      budget: input.budget,
      journal: input.journal,
      completeModel: input.completeModel,
    });
    totalUsage = accumulateUsage(totalUsage, planCall.usage);
    planOutline = planCall.text;
    decisions.push('Pattern 06 generated explicit dependency plan before synthesis');
  }

  // Tool loop for 07 Tool use (strictly bounded & allowlist-enforced)
  if (input.patternId === '07') {
    const toolObservations: string[] = [];
    for (let step = 0; step < 2; step += 1) {
      if (input.budget.getRemaining('root').calls < 2) break;
      input.callSequenceCounter.value += 1;
      const toolDecision = await invokeModelWithBudgetAndJournal({
        taskId: input.taskId,
        userId: input.userId,
        stepNode: 'executePattern',
        branchOrRole: `tool-step-${step + 1}`,
        callSequence: input.callSequenceCounter.value,
        provider: input.provider,
        model: input.model,
        credentials: input.credentials,
        systemInstruction: `Return ONLY valid JSON: either {"type":"tool_call","tool":"<allowed_tool>","args":{...}} or {"type":"final","output":"ready"}.\nAllowed read tools: ${input.allowedTools.join(', ') || 'none'}.`,
        prompt: `Objective:\n${input.prompt}\n\nContext:\n${workingContext}\n\nObservations:\n${toolObservations.join('\n') || 'None yet'}`,
        jsonMode: true,
        skillHashes: input.skillHashes,
        budget: input.budget,
        journal: input.journal,
        completeModel: input.completeModel,
      });
      totalUsage = accumulateUsage(totalUsage, toolDecision.usage);
      const envelope = parseJsonActionEnvelope(toolDecision.text);
      if (!envelope || envelope.type === 'final') break;

      const requestedTool = envelope.tool || '';
      if (!input.allowedTools.includes(requestedTool)) {
        decisions.push(`Blocked disallowed tool request: ${requestedTool}`);
        toolObservations.push(`Tool "${requestedTool}" is outside active allowlist.`);
        continue;
      }
      toolCallCount += 1;
      if (requestedTool === 'read_repo_file' && input.readRepoFile && typeof envelope.args?.path === 'string') {
        try {
          const content = await input.readRepoFile(envelope.args.path);
          toolObservations.push(`File ${envelope.args.path}:\n${content.slice(0, 2500)}`);
        } catch (err) {
          toolObservations.push(`read_repo_file failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else if (requestedTool === 'search_repo_code' && input.searchRepoCode && typeof envelope.args?.query === 'string') {
        const hits = await input.searchRepoCode(envelope.args.query).catch(() => []);
        toolObservations.push(`Code hits: ${hits.map((h) => h.path).join(', ') || 'none'}`);
      } else if (requestedTool === 'search_knowledge' && input.searchKnowledge && typeof envelope.args?.query === 'string') {
        const docs = await input.searchKnowledge(envelope.args.query).catch(() => []);
        toolObservations.push(docs.map((d) => `[${d.title}] ${d.content}`).join('\n') || 'No matching knowledge.');
      }
    }
    if (toolObservations.length > 0) {
      workingContext = `${workingContext}\n\nTool Observations:\n${toolObservations.join('\n\n')}`;
    }
  }

  // Primary synthesis call
  input.callSequenceCounter.value += 1;
  const primaryCall = await invokeModelWithBudgetAndJournal({
    taskId: input.taskId,
    userId: input.userId,
    stepNode: 'executePattern',
    branchOrRole: `step-loop-${input.patternId}`,
    callSequence: input.callSequenceCounter.value,
    provider: input.provider,
    model: input.model,
    credentials: input.credentials,
    systemInstruction: buildBaseSystemInstruction({
      isRepoChange,
      roleInstruction:
        input.patternId === '11'
          ? 'Verify every requirement in the prompt against your output and address all edge cases thoroughly.'
          : undefined,
      skillGuidance: input.systemSkillGuidance,
    }),
    prompt: [
      `User Objective:\n${input.prompt}`,
      planOutline ? `Approved Plan:\n${planOutline}` : '',
      workingContext ? `Context:\n${workingContext}` : '',
      input.lastError ? `Previous verification error to fix:\n${input.lastError}` : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
    jsonMode: isRepoChange,
    skillHashes: input.skillHashes,
    budget: input.budget,
    journal: input.journal,
    completeModel: input.completeModel,
  });
  totalUsage = accumulateUsage(totalUsage, primaryCall.usage);
  if (primaryCall.credentialSource !== 'unknown') {
    lastCredentialSource = primaryCall.credentialSource;
  }

  let latestText = primaryCall.text;

  // Goal-oriented follow-up pass for 11 if criteria unmet & non-repo-change draft mentions TODO/incomplete
  if (
    input.patternId === '11' &&
    !isRepoChange &&
    /\b(todo|tbd|placeholder|unfinished)\b/i.test(latestText) &&
    input.budget.getRemaining('root').calls >= 1
  ) {
    input.callSequenceCounter.value += 1;
    const goalPass = await invokeModelWithBudgetAndJournal({
      taskId: input.taskId,
      userId: input.userId,
      stepNode: 'executePattern',
      branchOrRole: 'goal-loop-refine',
      callSequence: input.callSequenceCounter.value,
      provider: input.provider,
      model: input.model,
      credentials: input.credentials,
      systemInstruction: buildBaseSystemInstruction({
        isRepoChange: false,
        roleInstruction: 'Resolve every remaining TODO or gap so the deliverable satisfies all acceptance criteria.',
      }),
      prompt: `Objective:\n${input.prompt}\n\nCurrent Draft:\n${latestText}`,
      skillHashes: input.skillHashes,
      budget: input.budget,
      journal: input.journal,
      completeModel: input.completeModel,
    });
    totalUsage = accumulateUsage(totalUsage, goalPass.usage);
    latestText = goalPass.text;
    decisions.push('Pattern 11 goal-loop refined incomplete draft markers');
  }

  const extracted = extractProposedFilesAndMetadata({
    rawText: latestText,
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
    toolCallCount,
    guardrailPassed: true,
    guardrailWarnings: [],
    credentialSource: lastCredentialSource,
  };
}
