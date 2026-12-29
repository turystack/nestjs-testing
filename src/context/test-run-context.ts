import { currentTest, runInTest } from '@turystack/nestjs-context'

/**
 * Runs `work` as part of one test run (`runInTest` of `nestjs-context`): the
 * repositories write test rows and reach no real one, the events it publishes
 * carry the run to the worker, and {@link currentTestRunId} answers it — what
 * the test inbox's email headers carry, so a message the product sends inside
 * it is the run's.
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
	return runInTest(
		{
			runId,
		},
		work,
	)
}

/** The run the operation in flight belongs to, or undefined outside one. */
export function currentTestRunId(): string | undefined {
	return currentTest()?.runId
}
