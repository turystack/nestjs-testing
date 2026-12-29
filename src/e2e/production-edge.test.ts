import { describe, expect, it } from 'vitest'

import {
	assertWithinProductionEdge,
	ProductionEdgeRefusal,
} from '@/e2e/production-edge.js'

function attempt(stage: 'dev' | 'prd' | 'stg', method: string, isRun: boolean) {
	return () =>
		assertWithinProductionEdge(
			{
				stage,
			},
			{
				isRun,
				method,
				url: new URL('https://api.acme.com/api/v1/console/workspaces?x=1'),
			},
		)
}

describe('the production edge', () => {
	it.each([
		'dev',
		'stg',
	] as const)('lets every request through in %s', (stage) => {
		expect(attempt(stage, 'DELETE', false)).not.toThrow()
	})

	it('reads anything in prd, and writes what is the run’s', () => {
		expect(attempt('prd', 'GET', false)).not.toThrow()
		expect(attempt('prd', 'head', false)).not.toThrow()
		expect(attempt('prd', 'POST', true)).not.toThrow()
	})

	it('refuses in prd a write that does not name the run', () => {
		expect(attempt('prd', 'post', false)).toThrow(ProductionEdgeRefusal)
		expect(attempt('prd', 'PATCH', false)).toThrow(
			'PATCH https://api.acme.com/api/v1/console/workspaces refused in prd',
		)
	})
})
