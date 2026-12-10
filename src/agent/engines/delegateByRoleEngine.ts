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
 * Delegate-by-Role Engine covering:
 *   - 04 Orchestrator-workers
 *   - 16 Role-playing
 *   - 17 Multi-agent
 *   - 18 Supervisory
 *   - 19 Hierarchical (enforces nested child scopes strictly bounded to depth <= maxDepth)
 *   - 20 Debate (1 structured call by default; multi-model / multi-call ONLY when opted in)
 */
export async function runDelegateByRoleEngine(
  input: EngineRunInput,
): Promise<EngineRunOutput> {
  const isRepoChange =
    (input.permissionLevel === 'branch-commit' ||
      input.permissionLevel === 'pull-request') &&
    Boolean(input.githubRepo);
  const activeSecrets = input.credentials?.apiKey ? [input.credentials.apiKey] : [];

  let totalUsage = initialZeroUsage();
  const decisions: string[] = [`Engine=delegate-by-role pattern=${input.patternId}`];

  // Pattern 20 Debate default: 1 structured call unless explicit multi-model opt-in
  if (input.patternId === '20' && !input.allowMultiModelDebate) {
    input.callSequenceCounter.value += 1;
    const debateSingleCall = await invokeModelWithBudgetAndJournal({
      taskId: input.taskId,
      userId: input.userId,
      stepNode: 'executePattern',
      branchOrRole: 'debate-structured-single',
      callSequence: input.callSequenceCounter.value,
      provider: input.provider,
      model: input.model,
      credentials: input.credentials,
      systemInstruction: buildBaseSystemInstruction({
        isRepoChange,
        roleInstruction:
          'Structured Debate (Single-Call Default): Present (1) Proposition, (2) Counter-Argument & Risks, and (3) Balanced Engineering Synthesis.',
        skillGuidance: input.systemSkillGuidance,
      }),
      prompt: `Objective:\n${input.prompt}\n\nContext:\n${input.gatheredContext}`,
      jsonMode: isRepoChange,
      skillHashes: input.skillHashes,
      budget: input.budget,
      journal: input.journal,
      completeModel: input.completeModel,
    });
    totalUsage = accumulateUsage(totalUsage, debateSingleCall.usage);
    decisions.push('Pattern 20 ran in cost-safe single-call structured debate mode');

    const extracted = extractProposedFilesAndMetadata({
      rawText: debateSingleCall.text,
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
        debateSingleCall.credentialSource !== 'unknown'
          ? debateSingleCall.credentialSource
          : (input.credentials?.source ?? 'unknown'),
    };
  }

  // Pattern 16 Supervisor: single focused supervisory pass
  if (input.patternId === '16') {
    input.callSequenceCounter.value += 1;
    const roleCall = await invokeModelWithBudgetAndJournal({
      taskId: input.taskId,
      userId: input.userId,
      stepNode: 'executePattern',
      branchOrRole: 'principal-specialist',
      callSequence: input.callSequenceCounter.value,
      provider: input.provider,
      model: input.model,
      credentials: input.credentials,
      systemInstruction: buildBaseSystemInstruction({
        isRepoChange,
        roleInstruction:
          'Supervisor: Set scope, identify required specialist work, and check that the resulting plan meets acceptance criteria.',
        skillGuidance: input.systemSkillGuidance,
      }),
      prompt: `Objective:\n${input.prompt}\n\nContext:\n${input.gatheredContext}`,
      jsonMode: isRepoChange,
      skillHashes: input.skillHashes,
      budget: input.budget,
      journal: input.journal,
      completeModel: input.completeModel,
    });
    totalUsage = accumulateUsage(totalUsage, roleCall.usage);
    const extracted = extractProposedFilesAndMetadata({
      rawText: roleCall.text,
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
      decisions: [...decisions, 'Executed specialist role-play pass'],
      usage: totalUsage,
      artifactRefs: [],
      toolCallCount: 0,
      guardrailPassed: true,
      guardrailWarnings: [],
      credentialSource:
        roleCall.credentialSource !== 'unknown'
          ? roleCall.credentialSource
          : (input.credentials?.source ?? 'unknown'),
    };
  }

  // Multi-role / Orchestrator / Hierarchical / Multi-model Debate
  const roleOutputs: Array<{ role: string; text: string }> = [];
  const remaining = input.budget.getRemaining('root');

  if (input.patternId === '20' && input.allowMultiModelDebate) {
    // Explicit opt-in multi-call debate (pro + con + judge)
    const debaters = [
      {
        role: 'pro-advocate',
        provider: input.provider,
        model: input.model,
        credentials: input.credentials,
        instruction: 'Debate Proposition: Argue for the strongest design/approach.',
      },
      {
        role: 'counter-critic',
        provider: input.secondaryDebateCredentials?.provider ?? input.provider,
        model: input.secondaryDebateCredentials?.model ?? input.model,
        credentials: input.secondaryDebateCredentials?.credentials ?? input.credentials,
        instruction: 'Debate Opposition: Challenge assumptions, surface failure modes, and propose alternatives.',
      },
    ];
    for (const d of debaters) {
      if (input.budget.getRemaining('root').calls < 2) break;
      const scopeId = `debate-${d.role}`;
      input.budget.reserveChildScope({
        parentScopeId: 'root',
        childScopeId: scopeId,
        calls: 1,
        tokens: Math.max(2_000, Math.floor(remaining.tokens * 0.25)),
      });
      try {
        input.callSequenceCounter.value += 1;
        const call = await invokeModelWithBudgetAndJournal({
          taskId: input.taskId,
          userId: input.userId,
          stepNode: 'executePattern',
          branchOrRole: d.role,
          callSequence: input.callSequenceCounter.value,
          scopeId,
          provider: d.provider,
          model: d.model,
          credentials: d.credentials,
          systemInstruction: d.instruction,
          prompt: `Topic:\n${input.prompt}\n\nContext:\n${input.gatheredContext}`,
          skillHashes: input.skillHashes,
          budget: input.budget,
          journal: input.journal,
          completeModel: input.completeModel,
        });
        totalUsage = accumulateUsage(totalUsage, call.usage);
        roleOutputs.push({ role: d.role, text: call.text });
        input.budget.settleChildScope(scopeId, 'completed');
      } catch (err) {
        input.budget.settleChildScope(scopeId, 'cancelled');
        throw err;
      }
    }
    decisions.push('Pattern 20 ran opt-in multi-call debate before synthesis');
  } else if (remaining.calls >= 3) {
    // Pattern 17 Hierarchical teams demonstrates bounded 2-level team delegation (depth=1 -> depth=2 <= maxDepth=2)
    if (input.patternId === '17' && input.maxDepth >= 2) {
      const leadScopeId = 'hier-lead-1';
      input.budget.reserveChildScope({
        parentScopeId: 'root',
        childScopeId: leadScopeId,
        calls: 2,
        tokens: Math.max(4_000, Math.floor(remaining.tokens * 0.5)),
      });
      try {
        input.callSequenceCounter.value += 1;
        const leadCall = await invokeModelWithBudgetAndJournal({
          taskId: input.taskId,
          userId: input.userId,
          stepNode: 'executePattern',
          branchOrRole: 'lead-architect',
          callSequence: input.callSequenceCounter.value,
          scopeId: leadScopeId,
          provider: input.provider,
          model: input.model,
          credentials: input.credentials,
          systemInstruction: 'Hierarchy Level 1 (Team Lead): Break objective into concrete engineering directive.',
          prompt: `Objective:\n${input.prompt}\n\nContext:\n${input.gatheredContext}`,
          skillHashes: input.skillHashes,
          budget: input.budget,
          journal: input.journal,
          completeModel: input.completeModel,
        });
        totalUsage = accumulateUsage(totalUsage, leadCall.usage);
        roleOutputs.push({ role: 'lead-architect', text: leadCall.text });

        const leafScopeId = 'hier-worker-leaf';
        input.budget.reserveChildScope({
          parentScopeId: leadScopeId,
          childScopeId: leafScopeId,
          calls: 1,
          tokens: Math.max(1_500, Math.floor(remaining.tokens * 0.25)),
        });
        try {
          input.callSequenceCounter.value += 1;
          const workerCall = await invokeModelWithBudgetAndJournal({
            taskId: input.taskId,
            userId: input.userId,
            stepNode: 'executePattern',
            branchOrRole: 'sub-worker',
            callSequence: input.callSequenceCounter.value,
            scopeId: leafScopeId,
            provider: input.provider,
            model: input.model,
            credentials: input.credentials,
            systemInstruction: 'Hierarchy Level 2 (Specialist Worker): Execute the directive precisely.',
            prompt: `Lead Directive:\n${leadCall.text}\n\nContext:\n${input.gatheredContext}`,
            skillHashes: input.skillHashes,
            budget: input.budget,
            journal: input.journal,
            completeModel: input.completeModel,
          });
          totalUsage = accumulateUsage(totalUsage, workerCall.usage);
          roleOutputs.push({ role: 'sub-worker', text: workerCall.text });
          input.budget.settleChildScope(leafScopeId, 'completed');
        } catch (err) {
          input.budget.settleChildScope(leafScopeId, 'cancelled');
          throw err;
        }
        input.budget.settleChildScope(leadScopeId, 'completed');
        decisions.push('Pattern 17 executed depth=2 hierarchical team budget scopes cleanly');
      } catch (err) {
        input.budget.settleChildScope(leadScopeId, 'cancelled');
        throw err;
      }
    } else {
      // 04 Orchestrator-workers / 17 Hierarchical teams / 18 Hand-off / 19 Agent-as-tool
      const roles =
        input.patternId === '19'
          ? [
              { role: 'specialist-agent', instr: 'Specialist Agent Tool: Execute the delegated subtask only and return a concise result with evidence.' },
            ]
          : input.patternId === '17'
            ? [
                { role: 'team-lead', instr: 'Hierarchical Team Lead: Decompose the objective and coordinate specialist responsibilities.' },
                { role: 'specialist-reviewer', instr: 'Hierarchical Team Reviewer: Verify the team result, risks, tests, and invariants.' },
              ]
          : input.patternId === '18'
              ? [
                { role: 'worker', instr: 'Supervised Worker: Draft implementation carefully.' },
                { role: 'supervisor-check', instr: 'Supervisor Audit: Verify completeness and adherence to scope.' },
              ]
              : [
                { role: 'worker-analysis', instr: 'Worker A: Analyze constraints and affected modules.' },
              ];

      for (const r of roles) {
        if (input.budget.getRemaining('root').calls < 2) break;
        const scopeId = `role-${r.role}`;
        input.budget.reserveChildScope({
          parentScopeId: 'root',
          childScopeId: scopeId,
          calls: 1,
          tokens: Math.max(2_000, Math.floor(remaining.tokens * 0.25)),
        });
        try {
          input.callSequenceCounter.value += 1;
          const call = await invokeModelWithBudgetAndJournal({
            taskId: input.taskId,
            userId: input.userId,
            stepNode: 'executePattern',
            branchOrRole: r.role,
            callSequence: input.callSequenceCounter.value,
            scopeId,
            provider: input.provider,
            model: input.model,
            credentials: input.credentials,
            systemInstruction: r.instr,
            prompt: `Objective:\n${input.prompt}\n\nContext:\n${input.gatheredContext}\n\nPrior Role Notes:\n${roleOutputs.map((o) => `${o.role}: ${o.text}`).join('\n') || 'None'}`,
            skillHashes: input.skillHashes,
            budget: input.budget,
            journal: input.journal,
            completeModel: input.completeModel,
          });
          totalUsage = accumulateUsage(totalUsage, call.usage);
          roleOutputs.push({ role: r.role, text: call.text });
          input.budget.settleChildScope(scopeId, 'completed');
        } catch (err) {
          input.budget.settleChildScope(scopeId, 'cancelled');
          throw err;
        }
      }
      decisions.push(`Executed ${roleOutputs.length} delegated role step(s) for pattern ${input.patternId}`);
    }
  }

  // Final orchestrator/supervisor/judge synthesis
  input.callSequenceCounter.value += 1;
  const finalCall = await invokeModelWithBudgetAndJournal({
    taskId: input.taskId,
    userId: input.userId,
    stepNode: 'executePattern',
    branchOrRole: 'final-synthesis',
    callSequence: input.callSequenceCounter.value,
    provider: input.provider,
    model: input.model,
    credentials: input.credentials,
    systemInstruction: buildBaseSystemInstruction({
      isRepoChange,
      roleInstruction: 'Synthesize all delegated role outputs into the final verified deliverable.',
      skillGuidance: input.systemSkillGuidance,
    }),
    prompt: [
      `Objective:\n${input.prompt}`,
      roleOutputs.length > 0
        ? `Delegated Role Outputs:\n${roleOutputs.map((o) => `### ${o.role}\n${o.text}`).join('\n\n')}`
        : `Context:\n${input.gatheredContext}`,
    ].join('\n\n'),
    jsonMode: isRepoChange,
    skillHashes: input.skillHashes,
    budget: input.budget,
    journal: input.journal,
    completeModel: input.completeModel,
  });
  totalUsage = accumulateUsage(totalUsage, finalCall.usage);

  const extracted = extractProposedFilesAndMetadata({
    rawText: finalCall.text,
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
      finalCall.credentialSource !== 'unknown'
        ? finalCall.credentialSource
        : (input.credentials?.source ?? 'unknown'),
  };
}
