import type { StageTarget } from '@/e2e/stage-target.js'

/** The methods that never change anything, allowed in every stage. */
const READS = new Set([
	'GET',
	'HEAD',
	'OPTIONS',
])

/**
 * A write the E2E suite refused to send in `prd`: it did not name the run, so
 * what it wrote would be a real customer's data. Named, it is safe — the
 * database keeps a test's rows and the real ones apart.
 */
export class ProductionEdgeRefusal extends Error {
	constructor(route: string) {
		super(
			`${route} refused in prd: a write there goes to the target's API and names the run (its x-test-run-id and x-api-key), so what it writes is the run's. A case that needs an anonymous write runs outside production (it.runIf(outsideProduction())).`,
		)
		this.name = 'ProductionEdgeRefusal'
	}
}

/**
 * Throws `ProductionEdgeRefusal` before a write that is not the run's leaves
 * the suite in `prd`. Any other stage, and any read, passes.
 */
export function assertWithinProductionEdge(
	target: Pick<StageTarget, 'stage'>,
	request: {
		/** Whether the target's API receives it as the run's, or for its test audience. */
		isRun: boolean
		method: string
		url: URL
	},
): void {
	const method = request.method.toUpperCase()

	if (target.stage !== 'prd' || READS.has(method) || request.isRun) {
		return
	}

	throw new ProductionEdgeRefusal(
		`${method} ${request.url.origin}${request.url.pathname}`,
	)
}
