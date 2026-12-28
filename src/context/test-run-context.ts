import { AsyncLocalStorage } from 'node:async_hooks'

import { runInTestContext } from '@turystack/nestjs-database'

/** The run an operation in flight belongs to. */
type TestRunScopeStore = {
	runId: string
}

const testRunStorage = new AsyncLocalStorage<TestRunScopeStore>()

/**
 * Runs `work` as part of one test run: every row the repositories insert
 * while it runs is a test row (`runInTestContext` of `nestjs-database`), and
 * {@link currentTestRunId} answers the run — what the test inbox's email
 * headers carry, so a message the product sends inside it is the run's.
 *
 * The run must already be proven open: the request middleware checks the
 * key and the ledger first, the test audience's own routes the ledger.
 *
 * @example
 * ```ts
 * await runInTestRun(runId, () => createOrganization.execute(input))
 * ```
 */
export function runInTestRun<T>(runId: string, work: () => T): T {
	return testRunStorage.run(
		{
			runId,
		},
		() => runInTestContext(work),
	)
}

/** The run the operation in flight belongs to, or undefined outside one. */
export function currentTestRunId(): string | undefined {
	return testRunStorage.getStore()?.runId
}
