import type { StageTarget } from '@/e2e/stage-target.js'

/** The methods that never change anything, allowed in every stage. */
const READS = new Set([
	'GET',
	'HEAD',
	'OPTIONS',
])

/**
 * A write the E2E suite refused to send in `prd`. The smoke of production
 * stays at the edge: it reads, and writes only through the routes the
 * project's config lists as reversible inside the run's own tenant — signing
 * in, for one. Anything else (a global table, money, an email to the
 * outside) is proved in `stg`, never in front of real customers.
 */
export class ProductionEdgeRefusal extends Error {
	constructor(route: string) {
		super(
			`${route} refused in prd: the production smoke only reads, and writes through the routes listed in productionWriteRoutes. Run this case outside production (it.runIf(outsideProduction())) or list the route if it is reversible inside the run's tenant.`,
		)
		this.name = 'ProductionEdgeRefusal'
	}
}

/** `POST /api/v1/console/workspaces/{workspace_id}` → a matcher of the path. */
function routePattern(route: string): {
	method: string
	path: RegExp
} {
	const [method = '', path = ''] = route.trim().split(/\s+/u)
	const source = path
		.split(/\{[^}]+\}/u)
		.map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
		.join('[^/]+')

	return {
		method: method.toUpperCase(),
		path: new RegExp(`^${source}$`, 'u'),
	}
}

/**
 * Throws `ProductionEdgeRefusal` before a write leaves the suite in `prd`
 * unless its route is one of `writeRoutes` (`METHOD /path/{param}`) of the
 * target's own API: the same path of another origin is not it. Any stage but
 * `prd` lets everything through.
 */
export function assertWithinProductionEdge(
	target: Pick<StageTarget, 'apiUrl' | 'stage'>,
	request: {
		method: string
		/** A path of the target's API, or a whole URL. */
		path: string
	},
	writeRoutes: readonly string[],
): void {
	const method = request.method.toUpperCase()

	if (target.stage !== 'prd' || READS.has(method)) {
		return
	}

	const api = new URL(target.apiUrl)
	const url = new URL(request.path, api)
	const path = url.pathname

	if (url.origin !== api.origin) {
		throw new ProductionEdgeRefusal(`${method} ${url.origin}${path}`)
	}

	const listed = writeRoutes
		.map(routePattern)
		.some((route) => route.method === method && route.path.test(path))

	if (!listed) {
		throw new ProductionEdgeRefusal(`${method} ${path}`)
	}
}
