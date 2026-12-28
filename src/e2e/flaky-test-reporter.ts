import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Reporter, TestCase } from 'vitest/node'

/** Where the report of an E2E execution goes, beside the config: the workflow uploads it. */
export const E2E_RESULTS_DIRECTORY = 'e2e-results'

export type FlakyTest = {
	file: string
	name: string
	retries: number
}

/**
 * The cases that failed and then passed on a retry. The full suite retries
 * once, and what passed only then is reported as flaky — in the log and in
 * `e2e-results/flaky.json` — never counted as a plain pass. The smoke
 * retries nothing: a case that needs a second try there is a bug.
 */
export class FlakyTestReporter implements Reporter {
	private readonly flaky: FlakyTest[] = []

	constructor(private readonly root: string) {}

	onTestCaseResult(testCase: TestCase): void {
		const diagnostic = testCase.diagnostic()

		if (diagnostic?.flaky) {
			this.flaky.push({
				file: testCase.module.relativeModuleId,
				name: testCase.fullName,
				retries: diagnostic.retryCount,
			})
		}
	}

	onTestRunEnd(): void {
		const directory = join(this.root, E2E_RESULTS_DIRECTORY)

		mkdirSync(directory, {
			recursive: true,
		})
		writeFileSync(
			join(directory, 'flaky.json'),
			`${JSON.stringify(this.flaky, null, 2)}\n`,
		)

		for (const test of this.flaky) {
			console.warn(
				`flaky: ${test.file} › ${test.name} passed only after ${test.retries} retr${test.retries === 1 ? 'y' : 'ies'}`,
			)
		}
	}
}
