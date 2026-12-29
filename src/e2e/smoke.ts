import { it, type TestFunction } from 'vitest'

import { SMOKE_TAG } from '@/e2e/smoke-tag.js'

type SmokeCase = (name: string, test: TestFunction, timeout?: number) => void

/**
 * A critical case of the product — sign-up, sign-in, the operation that
 * makes money — written beside the others in the controller's E2E file. It
 * is an `it` tagged `smoke`: the only cases a Pull Request runs, on the local
 * target, and E2E Smoke after every deploy, `prd` included. The Nightly runs
 * it with everything else. Mark only the most critical flows: each one is
 * paid for in every pull request.
 *
 * It writes in `prd` too: the rows are the run's. A case whose effect no test
 * mark holds, a card charged, is `smoke.runIf(outsideProduction())(…)`.
 *
 * @example
 * ```ts
 * smoke('signs the owner in and reads who they are', async () => { … })
 * smoke.runIf(outsideProduction())('charges the card of the order', async () => { … })
 * ```
 */
export const smoke: SmokeCase & {
	runIf: (condition: boolean) => SmokeCase
	skipIf: (condition: boolean) => SmokeCase
} = Object.assign(
	(name: string, test: TestFunction, timeout?: number) => {
		it(
			name,
			{
				tags: [
					SMOKE_TAG,
				],
				timeout,
			},
			test,
		)
	},
	{
		runIf:
			(condition: boolean): SmokeCase =>
			(name, test, timeout) => {
				it.runIf(condition)(
					name,
					{
						tags: [
							SMOKE_TAG,
						],
						timeout,
					},
					test,
				)
			},
		skipIf:
			(condition: boolean): SmokeCase =>
			(name, test, timeout) => {
				it.skipIf(condition)(
					name,
					{
						tags: [
							SMOKE_TAG,
						],
						timeout,
					},
					test,
				)
			},
	},
)
