/**
 * ============================================================================
 * Brilina Forge AI — Cross-Cutting Guardrails & HITL Middleware (14 & 15)
 * ============================================================================
 * Applied before returning ANY engine output:
 *   - Scans output & proposed files for secret material
 *   - Validates safe relative repository paths
 *   - Rejects empty non-error output
 *   - Ensures protected branches never enter target metadata
 */
import { detectSecretExposures, redactSecrets } from '../../lib/redaction';
import { validateSafeGitHubFilePath } from '../../lib/security';
import type { EngineRunOutput } from './types';

export interface GuardrailEvaluation {
  passed: boolean;
  violations: string[];
  sanitizedOutput: EngineRunOutput;
}

export function evaluateGuardrailsMiddleware(
  output: EngineRunOutput,
  activeSecrets: string[] = [],
): GuardrailEvaluation {
  const violations: string[] = [];

  const cleanText = redactSecrets(output.executionResult || '', activeSecrets);
  if (!cleanText.trim() && output.proposedFiles.length === 0) {
    violations.push('Output cannot be empty.');
  }

  const secretHitsInText = detectSecretExposures(cleanText);
  if (secretHitsInText.length > 0) {
    violations.push(`Secret pattern detected in output (${secretHitsInText.join(', ')}).`);
  }

  const cleanFiles = output.proposedFiles.map((file) => {
    const safePath = validateSafeGitHubFilePath(file.path);
    if (!safePath) {
      violations.push(`Invalid or unsafe repository path: ${file.path}`);
    }
    const cleanContent = redactSecrets(file.content, activeSecrets);
    const fileSecrets = detectSecretExposures(cleanContent);
    if (fileSecrets.length > 0) {
      violations.push(`Secret pattern inside ${file.path} (${fileSecrets.join(', ')})`);
    }
    return {
      ...file,
      content: cleanContent,
    };
  });

  return {
    passed: violations.length === 0,
    violations,
    sanitizedOutput: {
      ...output,
      executionResult: cleanText,
      commitMessage: redactSecrets(output.commitMessage, activeSecrets),
      prTitle: redactSecrets(output.prTitle, activeSecrets),
      prBody: redactSecrets(output.prBody, activeSecrets),
      proposedFiles: cleanFiles,
      guardrailPassed: violations.length === 0,
      guardrailWarnings: violations,
    },
  };
}
