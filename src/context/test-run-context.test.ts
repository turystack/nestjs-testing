import { isInTest } from '@turystack/nestjs-context'
import { describe, expect, it, vi } from 'vitest'

import { TEST_CLIENT_IP_HEADER } from '@/test-audience.constants.js'
import { TestRunNotProvenException } from '@/test-audience.exceptions.js'

import { currentTestRunId, runInTestRun } from '@/context/test-run-context.js'
import { TestRunContextMiddleware } from '@/context/test-run-context.middleware.js'
import type { TestRunLedger } from '@/ledger/test-run-ledger.js'
import { isDocumentationIp, testClientIp } from '@/support/test-client-ip.js'

const KEY = 'k'.repeat(40)
const OPEN_RUN = 'e2e-202611231200-1a2b3c4d'
const CLOSED_RUN = 'e2e-202611231200-ffffffff'

function middleware(apiKey = KEY, find = vi.fn()) {
	find.mockImplementation(async (runId: string) =>
		runId === OPEN_RUN
			? {
					created_at: new Date(),
					run_id: runId,
				}
			: undefined,
	)

	return {
		find,
		middleware: new TestRunContextMiddleware(apiKey, {
			find,
		} as unknown as TestRunLedger),
	}
}

/** What the rest of the request sees: the run, the test context, an error. */
function pass(
	subject: TestRunContextMiddleware,
	headers: Record<string, string | string[] | undefined>,
	answered: Record<string, string> = {},
) {
	return new Promise<{
		error: unknown
		isTest: boolean
		runId: string | undefined
	}>((resolve) => {
		subject.use(
			{
				headers,
			},
			{
				setHeader: (name, value) => {
					answered[name] = value
				},
			},
			(error?: unknown) => {
				resolve({
					error,
					isTest: isInTest(),
					runId: currentTestRunId(),
				})
			},
		)
	})
}

describe('runInTestRun', () => {
	it('is a test context naming the run, and nothing outside it', async () => {
		expect(currentTestRunId()).toBeUndefined()
		expect(isInTest()).toBe(false)

		await runInTestRun(OPEN_RUN, async () => {
			await Promise.resolve()

			expect(currentTestRunId()).toBe(OPEN_RUN)
			expect(isInTest()).toBe(true)
		})

		expect(currentTestRunId()).toBeUndefined()
	})
})

describe('the test run middleware', () => {
	it('runs a request naming an open run, with the stage key, inside the run', async () => {
		const { find, middleware: subject } = middleware()
		const answered: Record<string, string> = {}

		await expect(
			pass(
				subject,
				{
					'x-api-key': KEY,
					'x-test-run-id': OPEN_RUN,
				},
				answered,
			),
		).resolves.toEqual({
			error: undefined,
			isTest: true,
			runId: OPEN_RUN,
		})
		expect(find).toHaveBeenCalledWith(OPEN_RUN)
		expect(answered).toEqual({
			'x-test-run-id': OPEN_RUN,
		})
	})

	it.each([
		{
			case: 'the run without the key',
			headers: {
				'x-test-run-id': OPEN_RUN,
			},
		},
		{
			case: 'a wrong key',
			headers: {
				'x-api-key': 'w'.repeat(40),
				'x-test-run-id': OPEN_RUN,
			},
		},
		{
			case: 'a key of another length',
			headers: {
				'x-api-key': 'k',
				'x-test-run-id': OPEN_RUN,
			},
		},
		{
			case: 'a run that is not open',
			headers: {
				'x-api-key': KEY,
				'x-test-run-id': CLOSED_RUN,
			},
		},
		{
			case: 'a malformed run id',
			headers: {
				'x-api-key': KEY,
				'x-test-run-id': "e2e-1' or 1=1",
			},
		},
		{
			case: 'the run header repeated',
			headers: {
				'x-api-key': KEY,
				'x-test-run-id': [
					OPEN_RUN,
					OPEN_RUN,
				],
			},
		},
	])(
		'refuses $case: what it writes would be real data',
		async ({ headers }) => {
			const { middleware: subject } = middleware()

			await expect(pass(subject, headers)).resolves.toEqual({
				error: expect.any(TestRunNotProvenException),
				isTest: false,
				runId: undefined,
			})
		},
	)

	it.each([
		{},
		{
			'x-api-key': KEY,
		},
	])(
		'lets a request that names no run go on as anyone’s: %o',
		async (headers) => {
			const { find, middleware: subject } = middleware()

			await expect(pass(subject, headers)).resolves.toEqual({
				error: undefined,
				isTest: false,
				runId: undefined,
			})
			expect(find).not.toHaveBeenCalled()
		},
	)

	it.each([
		{
			originalUrl: '/api/v1/test/runs/e2e-1',
			refused: false,
		},
		{
			originalUrl: '/api/v1/test-run-probe',
			refused: true,
		},
		{
			originalUrl: '/api/v1/console/orders?next=/api/v1/test/runs',
			refused: true,
		},
	])(
		'leaves only the audience’s own routes to answer for a run it does not find: $originalUrl',
		async ({ originalUrl, refused }) => {
			const { middleware: subject } = middleware()
			const error = await new Promise<unknown>((resolve) => {
				subject.use(
					{
						headers: {
							'x-api-key': KEY,
							'x-test-run-id': CLOSED_RUN,
						},
						originalUrl,
					},
					{
						setHeader: () => undefined,
					},
					resolve,
				)
			})

			expect(error instanceof TestRunNotProvenException).toBe(refused)
		},
	)

	it('refuses a named run while the audience is closed (no key configured), and never reads the ledger', async () => {
		const { find, middleware: subject } = middleware('')

		await expect(
			pass(subject, {
				'x-api-key': '',
				'x-test-run-id': OPEN_RUN,
			}),
		).resolves.toMatchObject({
			error: expect.any(TestRunNotProvenException),
			isTest: false,
			runId: undefined,
		})
		expect(find).not.toHaveBeenCalled()
	})

	it('fails the request when the ledger cannot answer, instead of guessing', async () => {
		const subject = new TestRunContextMiddleware(KEY, {
			find: async () => {
				throw new Error('the database is unreachable')
			},
		} as unknown as TestRunLedger)

		await expect(
			pass(subject, {
				'x-api-key': KEY,
				'x-test-run-id': OPEN_RUN,
			}),
		).resolves.toMatchObject({
			error: new Error('the database is unreachable'),
			isTest: false,
		})
	})
})

/** The request the rest of the chain sees, with Express's `ip` getter: the last trusted hop. */
function expressLike(headers: Record<string, string | string[] | undefined>) {
	const prototype = {
		get ip(): string {
			return '10.0.0.7'
		},
	}

	return Object.assign(Object.create(prototype) as typeof prototype, {
		headers,
	})
}

function ipAfter(
	subject: TestRunContextMiddleware,
	request: ReturnType<typeof expressLike>,
) {
	return new Promise<string>((resolve) => {
		subject.use(
			request,
			{
				setHeader: () => undefined,
			},
			() => resolve(request.ip),
		)
	})
}

describe('the client a run simulates (x-test-client-ip)', () => {
	it.each([
		'2001:db8::a1:b2',
		'2001:db8:1234:5678:9abc:def0:1234:5678',
		'192.0.2.10',
		'198.51.100.200',
		'203.0.113.1',
	])('is the request’s ip for a proven run: %s', async (simulated) => {
		const { middleware: subject } = middleware()

		await expect(
			ipAfter(
				subject,
				expressLike({
					'x-api-key': KEY,
					'x-test-client-ip': simulated,
					'x-test-run-id': OPEN_RUN,
				}),
			),
		).resolves.toBe(simulated)
	})

	it.each([
		'189.40.12.77',
		'2804:14c::1',
		'10.0.0.8',
		'not an ip',
		'',
	])(
		'never replaces the ip with an address outside a documentation range: %s',
		async (simulated) => {
			const { middleware: subject } = middleware()

			await expect(
				ipAfter(
					subject,
					expressLike({
						'x-api-key': KEY,
						'x-test-client-ip': simulated,
						'x-test-run-id': OPEN_RUN,
					}),
				),
			).resolves.toBe('10.0.0.7')
		},
	)

	it('is ignored without a proven run: a stranger never chooses their address', async () => {
		const { middleware: subject } = middleware()

		await expect(
			ipAfter(
				subject,
				expressLike({
					'x-test-client-ip': '2001:db8::1',
				}),
			),
		).resolves.toBe('10.0.0.7')
		await expect(
			ipAfter(
				subject,
				expressLike({
					'x-api-key': KEY,
					'x-test-client-ip': '2001:db8::1',
					'x-test-run-id': CLOSED_RUN,
				}),
			),
		).resolves.toBe('10.0.0.7')
	})

	it('hands out a different documentation address each time', () => {
		const first = testClientIp()
		const second = testClientIp()

		expect(isDocumentationIp(first)).toBe(true)
		expect(isDocumentationIp(second)).toBe(true)
		expect(first).not.toBe(second)
		expect(TEST_CLIENT_IP_HEADER).toBe('x-test-client-ip')
	})
})
