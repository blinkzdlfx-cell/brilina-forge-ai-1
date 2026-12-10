import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryDurableRuntimeJournalStore } from '../lib/neon/journalStore';
import { TaskBudgetLedger, BudgetExceededError } from './budgets';
import { executeAgentPattern } from './engines';
import { AGENT_PATTERNS, getPatternDefinition } from './patterns';

function makeBaseInput(overrides: Partial<Parameters<typeof executeAgentPattern>[0]> = {}) {
  const budget = new TaskBudgetLedger('task-pattern-test', {
    maxCalls: 12,
    maxTokens: 60_000,
    maxParallelism: 2,
    maxDepth: 2,
    maxAutoRetries: 0,
  });
  return {
    taskId: 'task-pattern-test',
    userId: 'user-pattern-1',
    patternId: '01' as const,
    prompt: 'Analyze system reliability boundaries.',
    gatheredContext: 'Repo files: src/server/router.ts, src/agent/graph.ts',
    systemSkillGuidance: '',
    skillHashes: ['abc123'],
    allowedTools: ['read_repo_file', 'search_repo_code'],
    provider: 'gemini' as const,
    model: 'gemini-3.1-flash-lite' as const,
    permissionLevel: 'read-only' as const,
    attempt: 1,
    callSequenceCounter: { value: 0 },
    budget,
    journal: new InMemoryDurableRuntimeJournalStore(),
    maxParallelism: 2,
    maxDepth: 2,
    ...overrides,
  };
}

test('Phase 4: All 20 named patterns (01..20) exist and execute cleanly through executeAgentPattern', async () => {
  assert.equal(AGENT_PATTERNS.length, 20);
  for (const def of AGENT_PATTERNS) {
    assert.equal(getPatternDefinition(def.id).id, def.id);
    let calls = 0;
    const out = await executeAgentPattern(
      makeBaseInput({
        patternId: def.id,
        maxParallelism: def.defaultMaxParallelism,
        completeModel: async ({ jsonMode }) => {
          calls += 1;
          if (def.id === '11' && jsonMode && calls === 1) {
            return { text: '{"type":"final","output":"ready"}' };
          }
          if (def.id === '09' && jsonMode) {
            return { text: '{"approach":"Minimal","score":9,"details":"Clean path"}' };
          }
          if (def.id === '05' || def.id === '08') {
            return { text: calls === 2 ? 'PASS' : `Pattern ${def.id} structured output` };
          }
          return { text: `Executed pattern ${def.id}` };
        },
      }),
    );
    assert.ok(out.executionResult.length > 0);
    assert.equal(out.guardrailPassed, true);
  }
});


test('Pattern registry follows the agreed 20-pattern taxonomy and rejects unknown identifiers', () => {
  assert.deepEqual(
    AGENT_PATTERNS.map((pattern) => pattern.label),
    [
      '01 Prompt chaining',
      '02 Routing',
      '03 Parallelization',
      '04 Orchestrator-workers',
      '05 Evaluator-optimizer',
      '06 ReAct',
      '07 Plan-and-execute',
      '08 Reflection',
      '09 Tree-of-thoughts',
      '10 Self-consistency',
      '11 Tool use',
      '12 Agentic RAG',
      '13 Memory',
      '14 Human-in-the-loop',
      '15 Guardrails',
      '16 Supervisor',
      '17 Hierarchical teams',
      '18 Hand-off',
      '19 Agent-as-tool',
      '20 Debate',
    ],
  );
  assert.throws(() => getPatternDefinition('21'), /Unknown agent pattern/);
  assert.throws(() => getPatternDefinition('not-a-pattern'), /Unknown agent pattern/);
});

test('Phase 4: Pattern 02 Routing uses deterministic fast-path and escalates to LLM classifier ONLY when ambiguous', async () => {
  let detCalls = 0;
  const detOut = await executeAgentPattern(
    makeBaseInput({
      patternId: '02',
      prompt: 'Perform a security audit for XSS leaks in router.ts',
      completeModel: async () => {
        detCalls += 1;
        return { text: 'Security findings summary' };
      },
    }),
  );
  assert.equal(detCalls, 1, 'Deterministic security route should skip classifier call');
  assert.ok(detOut.decisions.some((d) => d.includes('Deterministic router')));

  let ambCalls = 0;
  const ambOut = await executeAgentPattern(
    makeBaseInput({
      patternId: '02',
      prompt: 'Help me improve this module clarity',
      completeModel: async ({ jsonMode }) => {
        ambCalls += 1;
        if (jsonMode && ambCalls === 1) {
          return { text: '{"route":"architecture-qa","rationale":"General request"}' };
        }
        return { text: 'Architecture summary' };
      },
    }),
  );
  assert.equal(ambCalls, 2, 'Ambiguous request should run hybrid classifier + specialist');
  assert.ok(ambOut.decisions.some((d) => d.includes('Hybrid LLM router')));
});

test('Phase 4: Pattern 11 Tool use executes allowlisted JSON envelope calls and blocks non-allowlisted tools', async () => {
  let step = 0;
  let readFilePath = '';
  const out = await executeAgentPattern(
    makeBaseInput({
      patternId: '11',
      allowedTools: ['read_repo_file'],
      readRepoFile: async (path) => {
        readFilePath = path;
        return 'export const version = 2;';
      },
      completeModel: async () => {
        step += 1;
        if (step === 1) {
          return {
            text: '{"type":"tool_call","tool":"open_pull_request","args":{"branch":"main"}}',
          };
        }
        if (step === 2) {
          return {
            text: '{"type":"tool_call","tool":"read_repo_file","args":{"path":"src/index.ts"}}',
          };
        }
        return { text: 'Inspected src/index.ts version=2 cleanly.' };
      },
    }),
  );

  assert.equal(readFilePath, 'src/index.ts');
  assert.equal(out.toolCallCount, 1);
  assert.ok(out.decisions.some((d) => d.includes('Blocked disallowed tool request: open_pull_request')));
});

test('Phase 4: Pattern 09 Tree-of-Thoughts scores branches, prunes lower-scoring branch, and selects top path', async () => {
  let idx = 0;
  const out = await executeAgentPattern(
    makeBaseInput({
      patternId: '09',
      maxParallelism: 2,
      completeModel: async ({ systemInstruction }) => {
        idx += 1;
        if (systemInstruction.includes('Branch A')) {
          return { text: '{"approach":"Minimal","score":9.5,"details":"Lowest risk"}' };
        }
        if (systemInstruction.includes('Branch B')) {
          return { text: '{"approach":"Rewrite","score":4.0,"details":"Too invasive"}' };
        }
        return { text: 'Expanded Branch A (score 9.5) cleanly.' };
      },
    }),
  );

  assert.equal(idx, 3);
  assert.ok(out.decisions.some((d) => d.includes('Branch A: Minimal Safe Change')));
});

test('Phase 4: Pattern 17 Hierarchical teams enforces nested child scopes depth <= 2 and blocks depth overflow', async () => {
  const out = await executeAgentPattern(
    makeBaseInput({
      patternId: '17',
      maxDepth: 2,
      completeModel: async ({ systemInstruction }) => ({
        text: systemInstruction.slice(0, 48),
      }),
    }),
  );
  assert.ok(out.decisions.some((d) => d.includes('depth=2')));

  const shallowLedger = new TaskBudgetLedger('t-depth-check', { maxDepth: 1 });
  shallowLedger.reserveChildScope({ childScopeId: 'lvl1', calls: 2, tokens: 1000 });
  assert.throws(
    () =>
      shallowLedger.reserveChildScope({
        parentScopeId: 'lvl1',
        childScopeId: 'lvl2',
        calls: 1,
        tokens: 500,
      }),
    BudgetExceededError,
  );
});

test('Phase 4: Pattern 20 Debate defaults to 1 structured call and only fans out when allowMultiModelDebate is true', async () => {
  let defaultCalls = 0;
  await executeAgentPattern(
    makeBaseInput({
      patternId: '20',
      allowMultiModelDebate: false,
      completeModel: async () => {
        defaultCalls += 1;
        return { text: 'Proposition, counter-argument, and synthesis in one call.' };
      },
    }),
  );
  assert.equal(defaultCalls, 1);

  let multiCalls = 0;
  await executeAgentPattern(
    makeBaseInput({
      patternId: '20',
      allowMultiModelDebate: true,
      completeModel: async () => {
        multiCalls += 1;
        return { text: `Debate turn ${multiCalls}` };
      },
    }),
  );
  assert.equal(multiCalls, 3);
});

test('Phase 4: Pattern 15 Guardrails blocks path traversal and raw secrets inside proposed repo edits', async () => {
  await assert.rejects(
    () =>
      executeAgentPattern(
        makeBaseInput({
          patternId: '15',
          permissionLevel: 'pull-request',
          githubRepo: 'blinkzdlfx-cell/brilina-forge-ai-1',
          completeModel: async () => ({
            text: JSON.stringify({
              summary: 'Unsafe file',
              commitMessage: 'chore: unsafe',
              files: [
                {
                  path: '../etc/passwd',
                  operation: 'create',
                  content: 'root:x:0:0:',
                },
              ],
            }),
          }),
        }),
      ),
    /Guardrails blocked output/i,
  );
});
