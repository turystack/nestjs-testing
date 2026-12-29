import { inject, it, type TestFunction } from 'vitest'

import '@/e2e/execution.js'

/**
 * A case only the local target can prove: what it prepares or reads back is
 * in the local database or the local AWS, and no route of the test audience
 * reaches it on a stage. The suite's config says where it runs
 * (`target: 'local'`), never a variable of the machine — so on the local
 * target it always runs, and fails when a service is down.
 *
 * It is not a critical case: one that is critical is written `smoke(…)`, and
 * proves its effect from the outside, on every target.
 *
 * @example
 * ```ts
 * localOnly('marks the invoice overdue once, however often the routine runs', async () => { … })
 * ```
 */
export function localOnly(
	name: string,
	test: TestFunction,
	timeout?: number,
): void {
	it.runIf(inject('localTarget'))(
		name,
		{
			timeout,
		},
		test,
	)
}
