import { existsSync, mkdirSync, symlinkSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	TestAudienceClient,
	type TestRunHandle,
} from '@/e2e/test-audience.client.js'
import { testPhonePrefixesOfRange } from '@/support/test-run-phones.js'

const audience = new TestAudienceClient({
	apiKey: 'key',
	apiUrl: 'https://api.dev.acme.com',
})

function handleOf(
	runId: string,
	prefixes: string[] = testPhonePrefixesOfRange(7),
): TestRunHandle {
	return {
		address_domain: 'e2e.acme.dev',
		address_prefix: `e2e+dev-${runId}-`,
		phone_country: 'us',
		phone_prefixes: prefixes,
		run_id: runId,
	}
}

function freshRunId(): string {
	return `e2e-202611231200-${Math.floor(Math.random() * 0xffffffff)
		.toString(16)
		.padStart(8, '0')}`
}

/**
 * Uma faixa só deste teste: as marcas de número são da máquina, e uma faixa
 * real seria dividida com um e2e rodando ao lado.
 */
function freshPrefixes(): string[] {
	return [
		`+10${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`,
	]
}

/** A limpeza do run, com a API respondendo que removeu tudo. */
async function cleanUp(run: ReturnType<typeof audience.run>, runId: string) {
	vi.stubGlobal(
		'fetch',
		vi.fn(async () =>
			Response.json({
				ledger_removed: true,
				providers: [],
				refused_organization_ids: [],
				run_id: runId,
				tables: {},
			}),
		),
	)
	await run.cleanup()
}

afterEach(() => {
	vi.unstubAllGlobals()
})

describe("the run's phones", () => {
	it('answers the n-th number of the range, and its country', () => {
		const run = audience.run(handleOf(freshRunId()))

		expect(run.phoneCountry).toBe('us')
		expect(run.phoneCount).toBe(4000)
		expect(run.phoneAt(0)).toBe(`${testPhonePrefixesOfRange(7)[0]}00`)
	})

	it('never hands the same number twice in one execution, across clients of the run, and frees them on cleanup', async () => {
		const runId = freshRunId()
		const prefixes = freshPrefixes()
		const first = audience.run(handleOf(runId, prefixes))
		// Another file of the suite: its own client, the same run.
		const second = audience.run(handleOf(runId, prefixes))
		const handed = [
			first.phone(),
			second.phone(),
			first.phone(),
			second.phone(),
		]

		expect(new Set(handed).size).toBe(4)
		expect(handed).toEqual([
			first.phoneAt(0),
			first.phoneAt(1),
			first.phoneAt(2),
			first.phoneAt(3),
		])

		await cleanUp(first, runId)

		expect(
			existsSync(
				join(tmpdir(), 'turystack-e2e-phones', 'numbers', handed[0] ?? ''),
			),
		).toBe(false)
		const again = audience.run(handleOf(runId, prefixes))

		expect(again.phone()).toBe(first.phoneAt(0))

		await cleanUp(again, runId)
	})

	it("never hands a number another run open on this machine handed, though both share the range, and keeps its claims on this run's cleanup", async () => {
		const prefixes = freshPrefixes()
		const oneRunId = freshRunId()
		const otherRunId = freshRunId()
		const one = audience.run(handleOf(oneRunId, prefixes))
		const other = audience.run(handleOf(otherRunId, prefixes))
		const handed = [
			one.phone(),
			other.phone(),
			one.phone(),
			other.phone(),
		]

		expect(new Set(handed).size).toBe(4)

		await cleanUp(one, oneRunId)

		// Os números do outro run seguem marcados; os deste voltam a valer.
		const next = audience.run(handleOf(freshRunId(), prefixes))
		const reused = [
			next.phone(),
			next.phone(),
		]

		expect(reused.sort()).toEqual(
			[
				handed[0],
				handed[2],
			].sort(),
		)

		await cleanUp(next, next.runId)
		await cleanUp(other, otherRunId)
	})

	it('never hands a number a person already held when the run opened', async () => {
		const runId = freshRunId()
		const prefixes = freshPrefixes()
		const probe = audience.run(handleOf(runId, prefixes))
		const run = audience.run({
			...handleOf(runId, prefixes),
			phone_taken: [
				probe.phoneAt(0),
				probe.phoneAt(2),
			],
		})

		expect([
			run.phone(),
			run.phone(),
			run.phone(),
		]).toEqual([
			probe.phoneAt(1),
			probe.phoneAt(3),
			probe.phoneAt(4),
		])

		await cleanUp(run, runId)
	})

	it('hands again a number an aborted run claimed more than six hours ago', async () => {
		const prefixes = freshPrefixes()
		const abortedRunId = freshRunId()
		const runId = freshRunId()
		const aborted = audience.run(handleOf(abortedRunId, prefixes))
		const run = audience.run(handleOf(runId, prefixes))
		const left = aborted.phone()
		const sevenHoursAgo = new Date(Date.now() - 7 * 60 * 60 * 1000)

		utimesSync(
			join(tmpdir(), 'turystack-e2e-phones', 'numbers', left),
			sevenHoursAgo,
			sevenHoursAgo,
		)

		expect(run.phone()).toBe(left)

		await cleanUp(run, runId)
	})

	it('hands a number another run frees while this one looks at its claim', async () => {
		const prefixes = freshPrefixes()
		const runId = freshRunId()
		const run = audience.run(handleOf(runId, prefixes))
		const directory = join(tmpdir(), 'turystack-e2e-phones', 'numbers')

		mkdirSync(directory, {
			recursive: true,
		})
		// A link to nothing: there when the claim is written, gone when it is read.
		symlinkSync(
			join(directory, `freed-${runId}`),
			join(directory, run.phoneAt(0)),
		)

		expect(run.phone()).toBe(run.phoneAt(0))

		await cleanUp(run, runId)
	})

	it('says so when every number of the range is held', () => {
		const runId = freshRunId()
		const prefixes = freshPrefixes()
		const probe = audience.run(handleOf(runId, prefixes))
		const run = audience.run({
			...handleOf(runId, prefixes),
			phone_taken: Array.from(
				{
					length: probe.phoneCount,
				},
				(_, index) => probe.phoneAt(index),
			),
		})

		expect(() => run.phone()).toThrow(/handed every number/u)
	})

	it('refuses a run opened by an API without the range', () => {
		const run = audience.run({
			address_domain: 'e2e.acme.dev',
			address_prefix: 'e2e+dev-e2e-202611231200-00000000-',
			run_id: 'e2e-202611231200-00000000',
		})

		expect(run.phoneCountry).toBe('us')
		expect(run.phoneCount).toBe(0)
		expect(() => run.phoneAt(0)).toThrow(/no phone range/u)
	})
})

describe('a test factory of the run', () => {
	it("posts the input to the factory's route of the run and answers what it answered", async () => {
		const runId = freshRunId()
		const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
			Response.json(
				{
					level: 3,
					stock_id: 'stk_1',
				},
				{
					status: 201,
				},
			),
		)

		vi.stubGlobal('fetch', fetch)

		const answered = await audience
			.run(handleOf(runId))
			.factory('stock-level.set', {
				level: 3,
				organization_id: 'org_1',
			})
		const [url, init] = fetch.mock.calls[0] ?? []

		expect(answered).toEqual({
			level: 3,
			stock_id: 'stk_1',
		})
		expect(url).toBe(
			`https://api.dev.acme.com/api/v1/test/runs/${runId}/factories/stock-level.set:run`,
		)
		expect(init?.method).toBe('POST')
		expect(JSON.parse(String(init?.body))).toEqual({
			level: 3,
			organization_id: 'org_1',
		})
	})
})

describe('what a run asks the test audience', () => {
	/** The bodies sent, by the path under the run. */
	function recorded(answer: unknown = {}) {
		const sent: {
			body: unknown
			method: string | undefined
			path: string
		}[] = []

		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init: RequestInit) => {
				sent.push({
					body:
						init.body === undefined ? undefined : JSON.parse(String(init.body)),
					method: init.method,
					path: new URL(url).pathname.replace('/api/v1/test', ''),
				})

				return Response.json(answer)
			}),
		)

		return sent
	}

	it("asks the tenant's attributes and the authorization to complete only when given", async () => {
		const runId = freshRunId()
		const run = audience.run(handleOf(runId))
		const sent = recorded()

		await run.createTenant('owner')
		await run.createTenant('guest', {
			attributes: {
				organization: false,
			},
			transactionId: 'txn_1',
		})

		expect(sent.map(({ body }) => body)).toEqual([
			{
				label: 'owner',
			},
			{
				attributes: {
					organization: false,
				},
				label: 'guest',
				transaction_id: 'txn_1',
			},
		])
	})

	it('asks an operator every key of its role, or the keys named', async () => {
		const run = audience.run(handleOf(freshRunId()))
		const sent = recorded()

		await run.createOperator('support')
		await run.createOperator('reader', {
			keys: [
				'platform:user.read',
			],
			transactionId: 'txn_2',
		})

		expect(sent.map(({ body }) => body)).toEqual([
			{
				label: 'support',
			},
			{
				keys: [
					'platform:user.read',
				],
				label: 'reader',
				transaction_id: 'txn_2',
			},
		])
	})

	it('freezes the tenants and people named, an absent list as none', async () => {
		const runId = freshRunId()
		const run = audience.run(handleOf(runId))
		const sent = recorded()

		await run.freeze({
			organization_ids: [
				'org_1',
			],
		})
		await run.freeze({
			user_ids: [
				'usr_1',
			],
		})

		expect(sent).toEqual([
			{
				body: {
					organization_ids: [
						'org_1',
					],
					user_ids: [],
				},
				method: 'POST',
				path: `/runs/${runId}/frozen`,
			},
			{
				body: {
					organization_ids: [],
					user_ids: [
						'usr_1',
					],
				},
				method: 'POST',
				path: `/runs/${runId}/frozen`,
			},
		])
	})

	it('answers the last message to an address, of one template when named', async () => {
		const run = audience.run(handleOf(freshRunId()))

		recorded({
			messages: [
				JSON.stringify({
					code: '111111',
					template: 'iam.code',
					to: 'a@acme.dev',
				}),
				JSON.stringify({
					template: 'iam.welcome',
					to: 'a@acme.dev',
				}),
			],
		})

		await expect(run.lastMessage('a@acme.dev')).resolves.toMatchObject({
			template: 'iam.welcome',
		})
		await expect(
			run.lastMessage('a@acme.dev', 'iam.code'),
		).resolves.toMatchObject({
			code: '111111',
		})
		await expect(
			run.lastMessage('a@acme.dev', 'iam.reset'),
		).resolves.toBeUndefined()
	})

	it('names a person whose label has no letter or digit', () => {
		const runId = freshRunId()

		expect(audience.run(handleOf(runId)).address('***')).toBe(
			`e2e+dev-${runId}-person@e2e.acme.dev`,
		)
	})
})
