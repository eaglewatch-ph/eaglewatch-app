// Vitest reporter for the verify `unit` step: writes the tests that needed a retry to .verify/vitest-retried.json.
//   npx vitest run --retry=2 --reporter=default --reporter=./scripts/verify-vitest-flaky-reporter.mjs
// WHY NOT `--reporter=json`: Vitest 4's JSON reporter drops the retry count (an assertion result carries only status, title,
// duration and failure messages), so a test that failed twice and passed on the third attempt is indistinguishable from one
// that passed first time. The Reporter API's `testCase.diagnostic().retryCount` has it. scripts/verify.mjs reads the file and
// records each retried test as a warning in the verify report, so a flaky test can be filed as a follow-up instead of
// being absorbed by `--retry=2` unseen.
// The file is written on EVERY run, even with an empty list, so verify can tell "nothing was retried" from "the reporter
// never ran". Set VERIFY_RETRIED_FILE to write somewhere else.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/** Tests that were retried at least once: [{ file, name, retryCount, state }]. `testModules` is Vitest's TestModule list. */
export function retriedTests(testModules) {
  const out = [];
  for (const mod of testModules ?? []) {
    for (const test of mod.children?.allTests?.() ?? []) {
      const retryCount = test.diagnostic?.()?.retryCount ?? 0;
      if (retryCount > 0) {
        out.push({
          file: mod.relativeModuleId ?? mod.moduleId ?? '(unknown file)',
          name: test.fullName ?? test.name ?? '(unknown test)',
          retryCount,
          state: test.result?.()?.state ?? 'unknown', // 'passed' = it needed a retry to pass; 'failed' = it failed every attempt
        });
      }
    }
  }
  return out;
}

export default class VerifyRetriedTestsReporter {
  onTestRunEnd(testModules) {
    const file = resolve(process.cwd(), process.env.VERIFY_RETRIED_FILE || '.verify/vitest-retried.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ version: 1, retried: retriedTests(testModules) }, null, 2)}\n`);
  }
}
