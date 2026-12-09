/**
 * ============================================================================
 * Brilina Forge AI — Agentic RAG (Pattern 12) & Account Memory (Pattern 13)
 * ============================================================================
 * Enforces strict tenant isolation (all queries and memories scoped strictly
 * to `input.userId`), relevance grading & single bounded query reformulation for
 * Pattern 12, and account-backed Markdown memory grounding for Pattern 13.
 */
import { invokeModelWithBudgetAndJournal } from '../../lib/ai/adapter';
import {
  accumulateUsage,
  buildBaseSystemInstruction,
  extractProposedFilesAndMetadata,
  initialZeroUsage,
  type EngineRunInput,
  type EngineRunOutput,
} from './types';

function scoreTermOverlap(query: string, text: string): number {
  const words = Array.from(
    new Set(
      query
        .toLowerCase()
        .split(/[^a-z0-9_]+/)
        .filter((w) => w.length >= 3),
    ),
  );
  if (words.length === 0) return 0;
  const hay = text.toLowerCase();
  let matched = 0;
  for (const w of words) {
    if (hay.includes(w)) matched += 1;
  }
  return matched / words.length;
}

export async function runRagMemoryEngine(
  input: EngineRunInput,
): Promise<EngineRunOutput> {
  const isRepoChange =
    (input.permissionLevel === 'branch-commit' ||
      input.permissionLevel === 'pull-request') &&
    Boolean(input.githubRepo);
  const activeSecrets = input.credentials?.apiKey
    ? [input.credentials.apiKey]
    : [];

  let totalUsage = initialZeroUsage();
  const decisions: string[] = [
    `Engine=rag-memory pattern=${input.patternId} user=${input.userId.slice(0, 8)}`,
  ];
  let groundedBlock = '';
  let toolCallCount = 0;

  if (input.patternId === '12') {
    // Pattern 12 Agentic RAG: query formulation -> retrieve -> grade relevance -> 1 bounded reformulation if weak
    let searchQuery = input.prompt.trim().slice(0, 300);
    if (input.searchKnowledge) {
      toolCallCount += 1;
      let hits = await input.searchKnowledge(searchQuery);
      const topScore = hits.reduce((max, h) => Math.max(max, h.similarity), 0);

      // Grade relevance; if empty or low (< 0.45) and budget allows, reformulate query once
      if (
        (hits.length === 0 || topScore < 0.45) &&
        input.budget.getRemaining('root').calls >= 2
      ) {
        input.callSequenceCounter.value += 1;
        const refineCall = await invokeModelWithBudgetAndJournal({
          taskId: input.taskId,
          userId: input.userId,
          stepNode: 'executePattern',
          branchOrRole: 'rag-query-reformulate',
          callSequence: input.callSequenceCounter.value,
          provider: input.provider,
          model: input.model,
          credentials: input.credentials,
          systemInstruction:
            'Rewrite the engineering request into 3-6 concise domain search keywords for vector retrieval. Return plain keywords only.',
          prompt: input.prompt,
          skillHashes: input.skillHashes,
          budget: input.budget,
          journal: input.journal,
          completeModel: input.completeModel,
        });
        totalUsage = accumulateUsage(totalUsage, refineCall.usage);
        const reformulated = refineCall.text.trim();
        if (reformulated) {
          searchQuery = reformulated.slice(0, 240);
          toolCallCount += 1;
          const retryHits = await input.searchKnowledge(searchQuery);
          if (retryHits.length > 0) {
            hits = retryHits;
            decisions.push(
              `Pattern 12 reformulated RAG query cleanly ("${searchQuery}")`,
            );
          }
        }
      }

      const relevant = hits
        .filter((h) => h.similarity >= 0.3)
        .slice(0, 5);
      if (relevant.length > 0) {
        decisions.push(
          `Pattern 12 grounded synthesis with ${relevant.length} user-scoped knowledge chunk(s)`,
        );
        groundedBlock = [
          '<retrieved_user_knowledge>',
          ...relevant.map(
            (h, i) =>
              `[${i + 1}] ${h.title} (similarity=${h.similarity.toFixed(2)})\n${h.content}`,
          ),
          '</retrieved_user_knowledge>',
        ].join('\n\n');
      } else {
        decisions.push(
          'Pattern 12 found no high-relevance knowledge excerpts above threshold',
        );
      }
    } else {
      decisions.push('Pattern 12 knowledge store empty or not attached');
    }
  } else {
    // Pattern 13 Memory: load strictly user-scoped account Markdown memories
    if (input.listMemories) {
      toolCallCount += 1;
      const memories = await input.listMemories();
      const ranked = memories
        .map((m) => ({
          ...m,
          relevance: scoreTermOverlap(input.prompt, m.content),
        }))
        .sort((a, b) => b.relevance - a.relevance)
        .slice(0, 6);

      if (ranked.length > 0) {
        decisions.push(
          `Pattern 13 loaded ${ranked.length} user-scoped account memory document(s)`,
        );
        groundedBlock = [
          '<user_account_memories>',
          ...ranked.map((m) => `- (${m.id}) ${m.content}`),
          '</user_account_memories>',
        ].join('\n');
      } else {
        decisions.push('Pattern 13 found zero stored user memories');
      }
    }
  }

  input.callSequenceCounter.value += 1;
  const synthesisCall = await invokeModelWithBudgetAndJournal({
    taskId: input.taskId,
    userId: input.userId,
    stepNode: 'executePattern',
    branchOrRole: `rag-memory-${input.patternId}`,
    callSequence: input.callSequenceCounter.value,
    provider: input.provider,
    model: input.model,
    credentials: input.credentials,
    systemInstruction: buildBaseSystemInstruction({
      isRepoChange,
      roleInstruction:
        input.patternId === '12'
          ? 'Ground your engineering response in the retrieved user knowledge base excerpts when relevant, citing document titles naturally.'
          : 'Respect the user account memories when consistent with safety invariants and cite relevant user preferences concisely.',
      skillGuidance: input.systemSkillGuidance,
    }),
    prompt: [
      `User Objective:\n${input.prompt}`,
      groundedBlock,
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
  totalUsage = accumulateUsage(totalUsage, synthesisCall.usage);

  const extracted = extractProposedFilesAndMetadata({
    rawText: synthesisCall.text,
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
    credentialSource:
      synthesisCall.credentialSource !== 'unknown'
        ? synthesisCall.credentialSource
        : (input.credentials?.source ?? 'unknown'),
  };
}
