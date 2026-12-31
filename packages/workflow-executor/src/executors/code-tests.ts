import type { CodeTest } from '../types/validated/step-definition';

import runCode, { CODE_TIMED_OUT } from './code-sandbox';

export type CodeTestResult = { name: string; expected: string; isPassed: boolean } & (
  | { outcome: string; reason: string }
  | { error: string }
);

export async function runCodeTest(
  code: string,
  { name, input, expected }: CodeTest,
  now: string,
): Promise<CodeTestResult> {
  const result = await runCode({ code, input, now });

  return {
    name,
    expected,
    isPassed: 'outcome' in result && result.outcome === expected,
    ...result,
  };
}

export async function runCodeTests(code: string, tests: CodeTest[]): Promise<CodeTestResult[]> {
  const now = new Date().toISOString();
  const results: CodeTestResult[] = [];

  for (const test of tests) {
    // eslint-disable-next-line no-await-in-loop
    const result = await runCodeTest(code, test, now);
    results.push(result);

    // Each run blocks the process, so code that never ends is not tried on the other tests.
    if ('error' in result && result.error === CODE_TIMED_OUT) break;
  }

  return results;
}
