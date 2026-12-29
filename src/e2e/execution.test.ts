import { afterEach, describe, expect, it, vi } from 'vitest'

import type { StageTarget } from '@/e2e/stage-target.js'

const provided = vi.hoisted(() => ({
	e2eTarget: undefined as unknown,
	testRun: {
		run_id: 'e2e-202612211200-1a2b3c4d',
	},
}))

// What the global setup provides, as a test file of the suite receives it.
vi.mock('vitest', async (importOriginal) => ({
	...(await importOriginal<typeof import('vitest')>()),
	inject: (key: keyof typeof provided) => provided[key],
}))

const { e2eSdk, outsideProduction, testFetch, testRun, workersStage } =
	await import('@/e2e/execution.js')
const { ProductionEdgeRefusal } = await import('@/e2e/production-edge.js')

function target(stage: StageTarget['stage']): StageTarget {
	return {
		apiKey: 'key',
		apiUrl: 'https://api.dev.acme.com',
		origins: {},
		stage,
	}
}

function stubFetch() {
	const fetch = vi.fn(
		async () =>
			new Response('', {
				status: 200,
			}),
	)

	vi.stubGlobal('fetch', fetch)

	return fetch
}

afterEach(() => {
	vi.unstubAllEnvs()
	vi.unstubAllGlobals()
})

describe('e2eSdk', () => {
	it("hands an SDK the target's API, results, the session's bearer and the run's fetch", async () => {
		provided.e2eTarget = target('dev')
		const fetch = stubFetch()
		const config = e2eSdk({
			access_token: 'tok',
		})

		expect(config).toEqual({
			baseURL: 'https://api.dev.acme.com',
			fetch: testFetch,
			headers: {
				Authorization: 'Bearer tok',
			},
			returns: 'result',
		})
		expect(e2eSdk().headers).toEqual({})

		await config.fetch(`${config.baseURL}/api/v1/member/profile`, {
			headers: config.headers,
		})
		expect(
			(
				fetch.mock.calls[0] as unknown as [
					unknown,
					RequestInit,
				]
			)[1].headers,
		).toEqual({
			authorization: 'Bearer tok',
			'x-api-key': 'key',
			'x-test-run-id': 'e2e-202612211200-1a2b3c4d',
		})
	})

	it("sends through testFetch, in prd, the run's writes and no other origin's", async () => {
		provided.e2eTarget = target('prd')
		const fetch = stubFetch()

		await expect(
			testFetch('https://api.other.com/api/v1/member/orders', {
				method: 'POST',
			}),
		).rejects.toBeInstanceOf(ProductionEdgeRefusal)
		expect(fetch).not.toHaveBeenCalled()

		await testFetch('https://api.dev.acme.com/api/v1/member/orders', {
			method: 'POST',
		})
		expect(fetch).toHaveBeenCalledTimes(1)
	})
})

describe('what a test file reads of its execution', () => {
	it("is a client of the run the setup opened, on the target's API with its key", async () => {
		provided.e2eTarget = target('dev')
		const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
			Response.json({
				run_id: provided.testRun.run_id,
			}),
		)

		vi.stubGlobal('fetch', fetch)

		const run = testRun()

		expect(run.runId).toBe('e2e-202612211200-1a2b3c4d')
		await run.describe()

		const [url, init] = fetch.mock.calls[0] ?? []

		expect(url).toBe(
			'https://api.dev.acme.com/api/v1/test/runs/e2e-202612211200-1a2b3c4d',
		)
		expect(init?.headers).toMatchObject({
			'x-api-key': 'key',
		})
	})

	it('says whether the target is production, and whose workers it invokes', () => {
		vi.stubEnv('WORKERS_STAGE', '')

		provided.e2eTarget = target('dev')
		expect(outsideProduction()).toBe(true)
		expect(workersStage()).toBe('dev')

		provided.e2eTarget = target('prd')
		expect(outsideProduction()).toBe(false)
		expect(workersStage()).toBe('prd')

		vi.stubEnv('WORKERS_STAGE', 'e2e')
		expect(workersStage()).toBe('e2e')
	})
})
