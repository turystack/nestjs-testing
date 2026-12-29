import process, { env } from 'node:process'
import { fileURLToPath } from 'node:url'

import { contractDocument } from '@turystack/nestjs-server/contract'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TestProject } from 'vitest/node'

import { contract } from '@/e2e/__fixtures__/contract.fixture.js'
import setup, {
	assertApiIsTheContract,
	assertNoDeadLetters,
	type DeadLetterQueueSource,
	type DeadLetterSqsModule,
	deadLetterReport,
	filesOutsideOneProject,
	isDeadLetterQueue,
} from '@/e2e/test-run-global-setup.js'

const CONTRACT_MODULE = fileURLToPath(
	new URL('./__fixtures__/contract.fixture.ts', import.meta.url),
)

const STAGE = {
	API_URL: 'https://api.dev.acme.com',
	STAGE: 'dev',
	TEST_API_KEY: 'key',
}

beforeEach(() => {
	Object.assign(env, STAGE)
	vi.spyOn(console, 'info').mockImplementation(() => undefined)
})

afterEach(() => {
	for (const name of Object.keys(STAGE)) {
		delete env[name]
	}

	vi.unstubAllGlobals()
})

/** The run named back, as the API answers a proven request. */
const NAMED = {
	headers: {
		'x-test-run-id': 'e2e-202611231200-0a1b2c3d',
	},
}

describe('the global setup of the E2E suite', () => {
	it('opens one run, hands it and the target to every file, and cleans the run when the execution ends', async () => {
		const fetch = vi.fn(async (_url: string, init: RequestInit) =>
			init.method === 'POST'
				? Response.json(
						{
							address_domain: 'e2e.acme.dev',
							address_prefix: 'e2e+dev-e2e-202611231200-0a1b2c3d-',
							created_at: '2026-11-23T12:00:00.000Z',
							phone_country: 'us',
							phone_prefixes: [
								'+120055501',
							],
							run_id: 'e2e-202611231200-0a1b2c3d',
						},
						NAMED,
					)
				: Response.json({
						ledger_removed: true,
						providers: [],
						refused_organization_ids: [],
						run_id: 'e2e-202611231200-0a1b2c3d',
						tables: {
							organization: 1,
						},
					}),
		)
		const provide = vi.fn()

		vi.stubGlobal('fetch', fetch)

		const teardown = await setup({
			config: {
				provide: {},
			},
			provide,
		} as unknown as TestProject)

		expect(provide.mock.calls).toEqual([
			[
				'e2eTarget',
				{
					apiKey: 'key',
					apiUrl: 'https://api.dev.acme.com',
					origins: {},
					stage: 'dev',
				},
			],
			[
				'testRun',
				{
					address_domain: 'e2e.acme.dev',
					address_prefix: 'e2e+dev-e2e-202611231200-0a1b2c3d-',
					phone_country: 'us',
					phone_prefixes: [
						'+120055501',
					],
					run_id: 'e2e-202611231200-0a1b2c3d',
				},
			],
		])
		expect(fetch).toHaveBeenCalledTimes(2)

		await teardown()

		expect(
			fetch.mock.calls.map(([url, init]) => [
				init.method,
				url,
			]),
		).toEqual([
			[
				'POST',
				'https://api.dev.acme.com/api/v1/test/runs',
			],
			[
				'POST',
				'https://api.dev.acme.com/api/v1/test-run-probe',
			],
			[
				'DELETE',
				'https://api.dev.acme.com/api/v1/test/runs/e2e-202611231200-0a1b2c3d',
			],
		])
	})

	it('cleans the run up when the product routes do not see it', async () => {
		const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
			Response.json({
				run_id: 'e2e-202611231200-0a1b2c3d',
			}),
		)

		vi.stubGlobal('fetch', fetch)

		await expect(
			setup({
				config: {
					provide: {},
				},
				provide: vi.fn(),
			} as unknown as TestProject),
		).rejects.toThrow('does not see the run a request names')
		expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual([
			'POST',
			'POST',
			'DELETE',
		])
	})

	it('refuses to open a run against an API whose published OpenAPI is not its contract, and opens one when it is', async () => {
		const published = contractDocument(contract, 'console') as {
			paths: Record<string, unknown>
		}
		const drifted = {
			...published,
			paths: {},
		}
		let answered: unknown = drifted
		const fetch = vi.fn(async (url: string) =>
			String(url).endsWith('/openapi')
				? Response.json(answered)
				: Response.json(
						{
							address_domain: 'e2e.acme.dev',
							address_prefix: 'e2e+dev-e2e-202611231200-0a1b2c3d-',
							run_id: 'e2e-202611231200-0a1b2c3d',
						},
						NAMED,
					),
		)
		const project = {
			config: {
				provide: {
					contractModule: CONTRACT_MODULE,
				},
			},
			import: (moduleId: string) => import(moduleId),
			provide: vi.fn(),
		} as unknown as TestProject

		vi.stubGlobal('fetch', fetch)

		await expect(setup(project)).rejects.toThrow(
			/is not its contract — 1 difference/u,
		)
		expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
			'https://api.dev.acme.com/api/v1/console/openapi',
		])

		answered = published

		await expect(setup(project)).resolves.toBeTypeOf('function')
	})

	it('refuses a module that does not export what the config says it does, before any request', async () => {
		const fetch = vi.fn()

		vi.stubGlobal('fetch', fetch)

		const projectWith = (modules: Record<string, unknown>) =>
			({
				config: {
					provide: {
						contractModule: 'contract.ts',
						contractPendingModule: 'pending.ts',
					},
				},
				import: async (moduleId: string) => modules[moduleId],
				provide: vi.fn(),
			}) as unknown as TestProject

		await expect(
			setup(
				projectWith({
					'contract.ts': {},
				}),
			),
		).rejects.toThrow('contract.ts exports no contract')
		await expect(
			setup(
				projectWith({
					'contract.ts': {
						contract,
					},
					'pending.ts': {},
				}),
			),
		).rejects.toThrow('pending.ts exports no pendingOperations')
		expect(fetch).not.toHaveBeenCalled()
	})

	it('opens the run on an API that misses only what the pending module names', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) =>
				String(url).endsWith('/openapi')
					? Response.json({
							...contractDocument(contract, 'console'),
							paths: {},
						})
					: Response.json(
							{
								address_domain: 'e2e.acme.dev',
								address_prefix: 'e2e+dev-e2e-202611231200-0a1b2c3d-',
								run_id: 'e2e-202611231200-0a1b2c3d',
							},
							NAMED,
						),
			),
		)

		await expect(
			setup({
				config: {
					provide: {
						contractModule: 'contract.ts',
						contractPendingModule: 'pending.ts',
					},
				},
				import: async (moduleId: string) =>
					moduleId === 'contract.ts'
						? {
								contract,
							}
						: {
								pendingOperations: {
									'@console.getProfile':
										'the profile ships with the next group',
								},
							},
				provide: vi.fn(),
			} as unknown as TestProject),
		).resolves.toBeTypeOf('function')
	})

	it('says the API publishes no OpenAPI for an audience of the contract', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(
				async () =>
					new Response('', {
						status: 404,
					}),
			),
		)

		await expect(
			assertApiIsTheContract(
				{
					apiUrl: 'https://api.dev.acme.com',
				},
				contract,
			),
		).rejects.toThrow(
			'https://api.dev.acme.com publishes no OpenAPI for console (404)',
		)
	})

	it('names the one cause when the API is guarded and the contract was not told who may call it', async () => {
		const guarded = contractDocument(contract, 'console') as {
			paths: Record<string, Record<string, Record<string, unknown>>>
		}

		for (const operations of Object.values(guarded.paths)) {
			for (const operation of Object.values(operations)) {
				operation['x-access'] = 'permission'
			}
		}

		vi.stubGlobal(
			'fetch',
			vi.fn(async () => Response.json(guarded)),
		)

		await expect(
			assertApiIsTheContract(
				{
					apiUrl: 'https://api.dev.acme.com',
				},
				contract,
			),
		).rejects.toThrow(
			/1 route\(s\) of the API are guarded: pass defineContract\(\{ access \}\)/u,
		)
	})

	describe('with operations the contract declares pending', () => {
		const target = {
			apiUrl: 'https://api.dev.acme.com',
		}
		const published = contractDocument(contract, 'console') as {
			paths: Record<string, unknown>
		}
		const serve = (document: unknown) =>
			vi.stubGlobal(
				'fetch',
				vi.fn(async () => Response.json(document)),
			)

		it('accepts the missing operation it names, and prints it with its reason', async () => {
			serve({
				...published,
				paths: {},
			})

			await expect(
				assertApiIsTheContract(target, contract, {
					'@console.getProfile': 'the profile ships with the next group',
				}),
			).resolves.toBeUndefined()
			expect(console.info).toHaveBeenCalledWith(
				expect.stringContaining(
					'@console GET /profile — the profile ships with the next group',
				),
			)
		})

		it('refuses an entry the API already serves: the list only shrinks', async () => {
			serve(published)

			await expect(
				assertApiIsTheContract(target, contract, {
					'@console.getProfile': 'the profile ships with the next group',
				}),
			).rejects.toThrow(/@console\.getProfile .* is served by the API now/u)
		})

		it('refuses an entry that names no route of the contract, or gives no reason', async () => {
			serve(published)

			await expect(
				assertApiIsTheContract(target, contract, {
					'@console.listProfiles': 'never declared',
				}),
			).rejects.toThrow(/names no route of the contract/u)
			await expect(
				assertApiIsTheContract(target, contract, {
					'@console.getProfile': ' ',
				}),
			).rejects.toThrow(/gives no reason/u)
		})

		it('still refuses every other difference', async () => {
			serve({
				...published,
				paths: {
					...published.paths,
					'/api/v1/console/extra': {
						get: {
							responses: {},
						},
					},
				},
			})

			await expect(
				assertApiIsTheContract(target, contract, {}),
			).rejects.toThrow(/missing-in-contract/u)
		})
	})
})

describe('a suite split by domain', () => {
	it('names the files no project runs and those more than one runs', () => {
		expect(
			filesOutsideOneProject(
				[
					'/api/e2e/console/iam/user.e2e.test.ts',
					'/api/e2e/webhooks/billing/stripe.e2e.test.ts',
					'/api/e2e/console/booking/booking.e2e.test.ts',
				],
				{
					billing: [
						'/api/e2e/webhooks/billing/stripe.e2e.test.ts',
					],
					iam: [
						'/api/e2e/console/iam/user.e2e.test.ts',
					],
					webhooks: [
						'/api/e2e/webhooks/billing/stripe.e2e.test.ts',
					],
				},
			),
		).toEqual({
			orphans: [
				'/api/e2e/console/booking/booking.e2e.test.ts',
			],
			shared: [
				'/api/e2e/webhooks/billing/stripe.e2e.test.ts (billing, webhooks)',
			],
		})
	})

	function fakeVitest(
		projects: Record<string, string[]>,
		suite: string[],
		chosen: string[] = [],
	) {
		const root = {
			globTestFiles: async () => ({
				testFiles: suite,
			}),
			isRootProject: () => true,
		}

		return {
			config: {
				project: chosen,
			},
			getRootProject: () => root,
			projects: Object.entries(projects).map(([name, files]) => ({
				globTestFiles: async () => ({
					testFiles: files,
				}),
				isRootProject: () => false,
				name,
			})),
		}
	}

	it('refuses to open the run when a file of the suite is in no project', async () => {
		const fetch = vi.fn()

		vi.stubGlobal('fetch', fetch)

		await expect(
			setup({
				config: {
					provide: {},
				},
				provide: vi.fn(),
				vitest: fakeVitest(
					{
						iam: [
							'/api/e2e/console/iam/user.e2e.test.ts',
						],
					},
					[
						'/api/e2e/console/iam/user.e2e.test.ts',
						'/api/e2e/console/booking/booking.e2e.test.ts',
					],
				),
			} as unknown as TestProject),
		).rejects.toThrow(
			/every file of the suite once:\n {2}in no project: \/api\/e2e\/console\/booking\/booking\.e2e\.test\.ts/u,
		)
		expect(fetch).not.toHaveBeenCalled()
	})

	it('does not check a run of chosen projects (--project)', async () => {
		const fetch = vi.fn(async () =>
			Response.json(
				{
					address_domain: 'e2e.acme.dev',
					address_prefix: 'e2e+dev-e2e-202611231200-0a1b2c3d-',
					run_id: 'e2e-202611231200-0a1b2c3d',
				},
				NAMED,
			),
		)

		vi.stubGlobal('fetch', fetch)

		await setup({
			config: {
				provide: {},
			},
			provide: vi.fn(),
			vitest: fakeVitest(
				{
					iam: [],
				},
				[
					'/api/e2e/console/booking/booking.e2e.test.ts',
				],
				[
					'iam',
				],
			),
		} as unknown as TestProject)

		expect(fetch).toHaveBeenCalledTimes(2)
	})
})

/**
 * A fake SQS: queues by name, each with its messages. Commands are the
 * input they were built with, tagged by kind; every call is recorded.
 */
function fakeSqs(
	queues: Record<string, string[]>,
	pageSize = 1000,
): {
	calls: {
		input: Record<string, unknown>
		kind: string
	}[]
	destroyed: () => number
	sqs: DeadLetterSqsModule
} {
	const calls: {
		input: Record<string, unknown>
		kind: string
	}[] = []
	let destroyed = 0
	const command = (kind: string) =>
		class {
			readonly kind = kind
			constructor(readonly input: Record<string, unknown>) {}
		}
	const base = 'http://localhost:4566/000000000000/'

	class SQSClient {
		destroy() {
			destroyed += 1
		}

		async send(sent: { input: Record<string, unknown>; kind: string }) {
			calls.push({
				input: sent.input,
				kind: sent.kind,
			})

			if (sent.kind === 'list') {
				const names = Object.keys(queues).filter((name) =>
					name.startsWith(String(sent.input.QueueNamePrefix)),
				)
				const start = Number(sent.input.NextToken ?? 0)
				const page = names.slice(start, start + pageSize)

				return {
					NextToken:
						start + pageSize < names.length
							? String(start + pageSize)
							: undefined,
					QueueUrls: page.map((name) => `${base}${name}`),
				}
			}

			const name = String(sent.input.QueueUrl).slice(base.length)
			const messages = queues[name] ?? []

			if (sent.kind === 'attributes') {
				return {
					Attributes: {
						ApproximateNumberOfMessages: String(messages.length),
						ApproximateNumberOfMessagesNotVisible: '0',
					},
				}
			}

			return {
				Messages: messages
					.slice(0, Number(sent.input.MaxNumberOfMessages))
					.map((body) => ({
						Body: body,
					})),
			}
		}
	}

	return {
		calls,
		destroyed: () => destroyed,
		sqs: {
			GetQueueAttributesCommand: command('attributes'),
			ListQueuesCommand: command('list'),
			ReceiveMessageCommand: command('receive'),
			SQSClient,
		} as unknown as DeadLetterSqsModule,
	}
}

function deadLetterSource(
	sqs: DeadLetterSqsModule,
	maxBodies?: number,
): DeadLetterQueueSource {
	return {
		client: {
			endpoint: 'http://localhost:4566',
		},
		...(maxBodies === undefined
			? {}
			: {
					maxBodies,
				}),
		project: 'acme',
		sqs,
		stage: 'e2e',
	}
}

describe('the dead-letter gate at the run end', () => {
	it('names a queue of the stage dead letters by its stage, project and -dlq', () => {
		expect(isDeadLetterQueue('e2e-acme-bil-charge-dlq', 'e2e', 'acme')).toBe(
			true,
		)
		expect(isDeadLetterQueue('e2e-acme-bil-charge-q', 'e2e', 'acme')).toBe(
			false,
		)
		expect(isDeadLetterQueue('local-acme-bil-charge-dlq', 'e2e', 'acme')).toBe(
			false,
		)
		expect(isDeadLetterQueue('e2e-other-bil-charge-dlq', 'e2e', 'acme')).toBe(
			false,
		)
	})

	it('passes when every dead-letter queue is empty, reading only those of the stage, without moving a message', async () => {
		const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
		const fake = fakeSqs({
			'e2e-acme-bil-charge-dlq': [],
			'e2e-acme-bil-charge-q': [],
			'e2e-acme-iam-welcome-dlq': [],
			'local-acme-iam-welcome-dlq': [
				'another stage',
			],
		})

		await expect(
			assertNoDeadLetters(deadLetterSource(fake.sqs)),
		).resolves.toBeUndefined()
		expect(
			fake.calls
				.filter((call) => call.kind === 'attributes')
				.map((call) => call.input.QueueUrl),
		).toEqual([
			'http://localhost:4566/000000000000/e2e-acme-bil-charge-q',
			'http://localhost:4566/000000000000/e2e-acme-bil-charge-dlq',
			'http://localhost:4566/000000000000/e2e-acme-iam-welcome-dlq',
		])
		expect(fake.calls.some((call) => call.kind === 'receive')).toBe(false)
		expect(fake.destroyed()).toBe(1)
		expect(info).toHaveBeenCalledWith('dead-letter queues: 2 read, all empty')
	})

	it('fails naming each queue with items, its count and up to N bodies, read with no visibility change', async () => {
		const fake = fakeSqs({
			'e2e-acme-bil-charge-dlq': [
				'{"event":"a"}',
				'{"event":"b"}',
				'{"event":"c"}',
			],
			'e2e-acme-cat-mirror-dlq': [
				'{"event":"d"}',
			],
			'e2e-acme-iam-welcome-dlq': [],
		})

		await expect(
			assertNoDeadLetters(deadLetterSource(fake.sqs, 2)),
		).rejects.toThrow(
			[
				'the run left 4 message(s) in 2 dead-letter queue(s) — each is a defect of the suite or of the code, never noise:',
				'  e2e-acme-bil-charge-dlq: 3',
				'    {"event":"a"}',
				'    {"event":"b"}',
				'    … 1 more not printed',
				'  e2e-acme-cat-mirror-dlq: 1',
				'    {"event":"d"}',
			].join('\n'),
		)
		expect(
			fake.calls
				.filter((call) => call.kind === 'receive')
				.map((call) => call.input),
		).toEqual([
			{
				MaxNumberOfMessages: 2,
				QueueUrl: 'http://localhost:4566/000000000000/e2e-acme-bil-charge-dlq',
				VisibilityTimeout: 0,
				WaitTimeSeconds: 0,
			},
			{
				MaxNumberOfMessages: 2,
				QueueUrl: 'http://localhost:4566/000000000000/e2e-acme-cat-mirror-dlq',
				VisibilityTimeout: 0,
				WaitTimeSeconds: 0,
			},
		])
		expect(fake.destroyed()).toBe(1)
	})

	it('waits for the source queues to empty before it reads the dead letters, so a slow delivery is not a failure', async () => {
		vi.spyOn(console, 'info').mockImplementation(() => undefined)
		const queues: Record<string, string[]> = {
			'e2e-acme-bil-charge-dlq': [],
			'e2e-acme-bil-charge-q': [
				'{"event":"still running"}',
			],
		}
		const fake = fakeSqs(queues)
		const wait = vi.fn(async () => {
			if (wait.mock.calls.length === 3) {
				queues['e2e-acme-bil-charge-q'] = []
			}
		})

		await expect(
			assertNoDeadLetters(deadLetterSource(fake.sqs), wait),
		).resolves.toBeUndefined()
		expect(wait).toHaveBeenCalledTimes(3)
	})

	it('warns, without failing, about the source queues still holding messages once the wait runs out: behind is not a dead letter', async () => {
		vi.spyOn(console, 'info').mockImplementation(() => undefined)
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
		const fake = fakeSqs({
			'e2e-acme-bil-charge-dlq': [],
			'e2e-acme-bil-charge-q': [
				'{"event":"behind"}',
			],
			'e2e-acme-iam-welcome-q': [],
		})
		let clock = 0
		const wait = vi.fn(async (milliseconds: number) => {
			clock += milliseconds
		})

		await expect(
			assertNoDeadLetters(
				{
					...deadLetterSource(fake.sqs),
					settleSeconds: 10,
				},
				wait,
				() => clock,
			),
		).resolves.toBeUndefined()
		expect(warn).toHaveBeenCalledWith(
			[
				"1 message(s) still in 1 source queue(s) once the wait ran out — the workers fell behind the run, or a delivery is failing on its way to the dead letters (the worker's log names each failure):",
				'  e2e-acme-bil-charge-q: 1',
			].join('\n'),
		)
		// 10 s polled every 2 s; reading a source queue's body would count as a receive.
		expect(wait).toHaveBeenCalledTimes(5)
		expect(fake.calls.some((call) => call.kind === 'receive')).toBe(false)
	})

	it('counts the time each read takes against the wait, so a slow queue does not stretch it', async () => {
		vi.spyOn(console, 'info').mockImplementation(() => undefined)
		vi.spyOn(console, 'warn').mockImplementation(() => undefined)
		const fake = fakeSqs({
			'e2e-acme-adt-record-q': [
				'{"event":"deep"}',
			],
			'e2e-acme-bil-charge-dlq': [],
		})
		let clock = 0
		// Each pause plus the read after it takes 25 s, as on a queue 19k deep.
		const wait = vi.fn(async () => {
			clock += 25_000
		})

		await assertNoDeadLetters(
			{
				...deadLetterSource(fake.sqs),
				settleSeconds: 60,
			},
			wait,
			() => clock,
		)

		expect(wait).toHaveBeenCalledTimes(3)
	})

	it('reads every page of the queue listing', async () => {
		vi.spyOn(console, 'info').mockImplementation(() => undefined)
		const fake = fakeSqs(
			{
				'e2e-acme-a-dlq': [],
				'e2e-acme-b-dlq': [],
				'e2e-acme-c-dlq': [
					'{"event":"late page"}',
				],
			},
			2,
		)

		await expect(
			assertNoDeadLetters(deadLetterSource(fake.sqs)),
		).rejects.toThrow(/e2e-acme-c-dlq: 1\n {4}\{"event":"late page"\}/u)
		expect(fake.calls.filter((call) => call.kind === 'list')).toHaveLength(2)
	})

	it('prints at most the default five bodies per queue', () => {
		expect(
			deadLetterReport([
				{
					bodies: [
						'1',
						'2',
						'3',
						'4',
						'5',
					],
					count: 230,
					name: 'e2e-acme-cat-mirror-dlq',
				},
			]),
		).toContain('    … 225 more not printed')
	})

	it('fails the run after cleaning it, with the exit code set, when the project module finds dead letters', async () => {
		const fake = fakeSqs({
			'e2e-acme-bil-charge-dlq': [
				'{"event":"a"}',
			],
		})
		const fetch = vi.fn(async (_url: string, init: RequestInit) =>
			init.method === 'POST'
				? Response.json(
						{
							address_domain: 'e2e.acme.dev',
							address_prefix: 'e2e+dev-e2e-202611231200-0a1b2c3d-',
							run_id: 'e2e-202611231200-0a1b2c3d',
						},
						NAMED,
					)
				: Response.json({
						ledger_removed: true,
						providers: [],
						refused_organization_ids: [],
						run_id: 'e2e-202611231200-0a1b2c3d',
						tables: {},
					}),
		)
		const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
		const previousExitCode = process.exitCode

		vi.stubGlobal('fetch', fetch)

		try {
			const teardown = await setup({
				config: {
					provide: {
						deadLetterQueuesModule:
							'/project/e2e/support/dead-letter-queues.ts',
					},
				},
				import: async () => ({
					deadLetterQueues: () => deadLetterSource(fake.sqs),
				}),
				provide: vi.fn(),
			} as unknown as TestProject)

			await expect(teardown()).rejects.toThrow(/e2e-acme-bil-charge-dlq: 1/u)
			expect(process.exitCode).toBe(1)
			expect(error).toHaveBeenCalledWith(
				expect.stringContaining('dead-letter queue(s)'),
			)
			expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual([
				'POST',
				'POST',
				'DELETE',
			])
		} finally {
			process.exitCode = previousExitCode
		}
	})

	it('ends clean when no dead letter is left, and says the ledger stays when a provider failed', async () => {
		const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
		const fake = fakeSqs({
			'e2e-acme-bil-charge-dlq': [],
		})
		const previousExitCode = process.exitCode

		vi.stubGlobal(
			'fetch',
			vi.fn(async (_url: string, init: RequestInit) =>
				init.method === 'POST'
					? Response.json(
							{
								address_domain: 'e2e.acme.dev',
								address_prefix: 'e2e+dev-e2e-202611231200-0a1b2c3d-',
								run_id: 'e2e-202611231200-0a1b2c3d',
							},
							NAMED,
						)
					: Response.json({
							ledger_removed: false,
							providers: [],
							refused_organization_ids: [],
							run_id: 'e2e-202611231200-0a1b2c3d',
							tables: {},
						}),
			),
		)

		const teardown = await setup({
			config: {
				provide: {
					deadLetterQueuesModule: '/project/e2e/support/dead-letter-queues.ts',
				},
			},
			import: async () => ({
				deadLetterQueues: () => deadLetterSource(fake.sqs),
			}),
			provide: vi.fn(),
		} as unknown as TestProject)

		await expect(teardown()).resolves.toBeUndefined()
		expect(process.exitCode).toBe(previousExitCode)
		expect(info).toHaveBeenCalledWith(
			expect.stringContaining('the ledger stays: a provider failed'),
		)
	})

	it('takes a queue SQS answers nothing about as empty, and reads no body when asked for none', async () => {
		vi.spyOn(console, 'info').mockImplementation(() => undefined)
		const answers: Record<string, unknown> = {
			attributes: {},
			list: {
				QueueUrls: [
					'http://localhost:4566/000000000000/e2e-acme-bil-charge-dlq',
				],
			},
		}
		const fake = fakeSqs({})

		class SilentSqsClient {
			destroy() {}

			async send(sent: { kind: string }) {
				return answers[sent.kind]
			}
		}

		const silent = deadLetterSource(
			{
				...fake.sqs,
				SQSClient: SilentSqsClient,
			} as unknown as DeadLetterSqsModule,
			0,
		)

		await expect(assertNoDeadLetters(silent)).resolves.toBeUndefined()

		answers.attributes = {
			Attributes: {
				ApproximateNumberOfMessagesDelayed: '2',
			},
		}
		await expect(assertNoDeadLetters(silent)).rejects.toThrow(
			/e2e-acme-bil-charge-dlq: 2\n {4}… 2 more not printed/u,
		)

		answers.list = {}
		await expect(assertNoDeadLetters(silent)).resolves.toBeUndefined()
	})

	it('refuses to open the run when the project module exports no deadLetterQueues()', async () => {
		vi.stubGlobal('fetch', vi.fn())

		await expect(
			setup({
				config: {
					provide: {
						deadLetterQueuesModule:
							'/project/e2e/support/dead-letter-queues.ts',
					},
				},
				import: async () => ({}),
				provide: vi.fn(),
			} as unknown as TestProject),
		).rejects.toThrow(/exports no deadLetterQueues\(\)/u)
	})
})
