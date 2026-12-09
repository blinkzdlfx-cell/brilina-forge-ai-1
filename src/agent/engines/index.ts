import { getPatternDefinition } from '../patterns';
import { runCritiqueReviseEngine } from './critiqueReviseEngine';
import { runDelegateByRoleEngine } from './delegateByRoleEngine';
import { runFanOutAggregateEngine } from './fanOutAggregateEngine';
import { evaluateGuardrailsMiddleware } from './middleware';
import { runRagMemoryEngine } from './ragMemoryController';
import { runRoutingEngine } from './routingEngine';
import { runStepLoopEngine } from './stepLoopEngine';
import type { EngineRunInput, EngineRunOutput } from './types';

export type { EngineRunInput, EngineRunOutput, ProposedRepoFile } from './types';
export { evaluateGuardrailsMiddleware } from './middleware';
export { runRagMemoryEngine } from './ragMemoryController';

export type RagMemoryControllerFn = (input: EngineRunInput) => Promise<EngineRunOutput>;

let registeredRagMemoryController: RagMemoryControllerFn | null = null;

export function registerRagMemoryController(fn: RagMemoryControllerFn): void {
  registeredRagMemoryController = fn;
}

export async function executeAgentPattern(input: EngineRunInput): Promise<EngineRunOutput> {
  const def = getPatternDefinition(input.patternId);
  const activeSecrets = input.credentials?.apiKey ? [input.credentials.apiKey] : [];

  let rawOutput: EngineRunOutput;
  switch (def.engine) {
    case 'routing':
      rawOutput = await runRoutingEngine(input);
      break;
    case 'critique-revise':
      rawOutput = await runCritiqueReviseEngine(input);
      break;
    case 'fan-out-aggregate':
      rawOutput = await runFanOutAggregateEngine(input);
      break;
    case 'delegate-by-role':
      rawOutput = await runDelegateByRoleEngine(input);
      break;
    case 'rag-memory':
      rawOutput = registeredRagMemoryController
        ? await registeredRagMemoryController(input)
        : await runRagMemoryEngine(input);
      break;
    case 'middleware':
    case 'step-loop':
    default:
      rawOutput = await runStepLoopEngine(input);
      break;
  }

  const guarded = evaluateGuardrailsMiddleware(rawOutput, activeSecrets);
  if (!guarded.passed && def.id === '15') {
    throw new Error(`Guardrails blocked output: ${guarded.violations.join('; ')}`);
  }
  return guarded.sanitizedOutput;
}
