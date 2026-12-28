import { describe, expect, it } from 'vitest'

import {
	assertWithinProductionEdge,
	ProductionEdgeRefusal,
} from '@/e2e/production-edge.js'

const WRITE_ROUTES = [
	'POST /api/v1/auth/sign-in',
	'post /api/v1/console/workspaces/{workspace_id}:archive',
]

function attempt(stage: 'dev' | 'prd' | 'stg', method: string, path: string) {
	return () =>
		assertWithinProductionEdge(
			{
				apiUrl: 'https://api.acme.com',
				stage,
			},
			{
				method,
				path,
			},
			WRITE_ROUTES,
		)
}

describe('the production edge', () => {
	it.each([
		'dev',
		'stg',
	] as const)('lets every request through in %s', (stage) => {
		expect(
			attempt(stage, 'DELETE', '/api/v1/console/organizations/1'),
		).not.toThrow()
	})

	it('reads anything in prd', () => {
		expect(attempt('prd', 'GET', '/api/v1/console/profile')).not.toThrow()
		expect(attempt('prd', 'head', '/api/v1/console/profile')).not.toThrow()
	})

	it('writes in prd only through the listed routes, parameters and query included', () => {
		expect(attempt('prd', 'POST', '/api/v1/auth/sign-in')).not.toThrow()
		expect(
			attempt('prd', 'POST', '/api/v1/console/workspaces/w_1:archive?x=1'),
		).not.toThrow()
	})

	it('refuses a listed route of another origin: the list is of the API', () => {
		expect(
			attempt('prd', 'POST', 'https://api.acme.com/api/v1/auth/sign-in'),
		).not.toThrow()
		expect(
			attempt('prd', 'POST', 'https://api.other.com/api/v1/auth/sign-in'),
		).toThrow('POST https://api.other.com/api/v1/auth/sign-in refused in prd')
		expect(
			attempt('prd', 'POST', '//api.other.com/api/v1/auth/sign-in'),
		).toThrow(ProductionEdgeRefusal)
		expect(
			attempt('prd', 'GET', 'https://api.other.com/api/v1/auth/sign-in'),
		).not.toThrow()
	})

	it('refuses any other write in prd before it is sent', () => {
		expect(attempt('prd', 'POST', '/api/v1/console/workspaces')).toThrow(
			ProductionEdgeRefusal,
		)
		expect(attempt('prd', 'PATCH', '/api/v1/auth/sign-in')).toThrow(
			'PATCH /api/v1/auth/sign-in refused in prd',
		)
		expect(
			attempt('prd', 'POST', '/api/v1/console/workspaces/w_1/x:archive'),
		).toThrow(ProductionEdgeRefusal)
	})
})
