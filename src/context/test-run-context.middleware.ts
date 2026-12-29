import { createHash, timingSafeEqual } from 'node:crypto'

import { Inject, Injectable, type NestMiddleware } from '@nestjs/common'

import {
	TEST_API_KEY_HEADER,
	TEST_AUDIENCE_API_KEY,
	TEST_AUDIENCE_PATH,
	TEST_CLIENT_IP_HEADER,
	TEST_RUN_HEADER,
	TEST_RUN_ID_PATTERN,
} from '@/test-audience.constants.js'
import { TestRunNotProvenException } from '@/test-audience.exceptions.js'

import { runInTestRun } from '@/context/test-run-context.js'
import { TestRunLedger } from '@/ledger/test-run-ledger.js'
import { isDocumentationIp } from '@/support/test-client-ip.js'

/** The slice of a request the middleware reads: Express's and Fastify's raw request both have it. */
type IncomingRequest = {
	headers: Record<string, string | string[] | undefined>
	ip?: string
	/** The whole path, where a framework rewrites `url` for its middleware. */
	originalUrl?: string
	url?: string
}

/** The slice of the answer it writes: Node's own, under Express and Fastify. */
type OutgoingResponse = {
	setHeader(name: string, value: string): unknown
}

type Next = (error?: unknown) => void

/** A header's one value: a repeated header is no value at all. */
function headerOf(request: IncomingRequest, name: string): string | undefined {
	const value = request.headers[name]

	return typeof value === 'string' ? value : undefined
}

/** A key's digest: both sides have one length, so the comparison tells neither. */
function digestOf(key: string): Buffer {
	return createHash('sha256').update(key, 'utf8').digest()
}

/** Whether two keys are equal, in a time that tells nothing of them, their length included. */
function sameKey(given: string, expected: string): boolean {
	return timingSafeEqual(digestOf(given), digestOf(expected))
}

/**
 * Marks a request of the E2E suite as part of its run: a request that names
 * an open run (`x-test-run-id`) and carries the stage's `TEST_API_KEY`
 * (`x-api-key`) runs the rest of its way — guards, the controller, the use
 * cases, the hooks after the commit — inside `runInTestRun`, so every row
 * it writes is `is_test` and every email it sends carries the run.
 *
 * A request that names a run and does not prove it is refused
 * (`403 testing.run_not_proven`): no key, a wrong key, a closed audience (no
 * key configured), a malformed id, a run that is not open — one answer for
 * all, so a stranger learns nothing. Only a suite names a run, and let
 * through, what it writes would be a real customer's. With no run named, the
 * request goes on as anyone's.
 *
 * The audience's own routes (`/api/v1/test/…`) are left to answer for
 * themselves: their guard and their 404 say more.
 *
 * The answer names the run back (`x-test-run-id`): how a suite knows, before
 * its first test, that the stage's edge lets the headers through.
 *
 * A proven request may also name the client it simulates
 * (`x-test-client-ip`, an IP of a documentation range): that is its
 * `request.ip`, which the app's access log, `@Request()` and every limit per
 * IP read. On a stage the proxy in front of the API (API Gateway) rewrites
 * `X-Forwarded-For`, so a header of the client is never the address the API
 * trusts — this is how a run simulates many people from one runner without
 * any exception in the product. Any other value, or the header without a
 * proven run, is ignored: a real person's address is never replaced.
 *
 * Registered by `TestAudienceModule` for every route of the app.
 */
@Injectable()
export class TestRunContextMiddleware implements NestMiddleware {
	constructor(
		@Inject(TEST_AUDIENCE_API_KEY)
		private readonly apiKey: string,
		@Inject(TestRunLedger)
		private readonly testRunLedger: TestRunLedger,
	) {}

	use(request: IncomingRequest, response: OutgoingResponse, next: Next): void {
		this.runOf(request).then(
			(runId) => {
				if (runId === undefined) {
					next()

					return
				}

				response.setHeader(TEST_RUN_HEADER, runId)
				this.simulateClient(request)
				runInTestRun(runId, () => next())
			},
			(error: unknown) => next(error),
		)
	}

	/**
	 * The run's simulated client as the request's `ip`, shadowing Express's
	 * getter on this request only — when it names an IP of a documentation
	 * range.
	 */
	private simulateClient(request: IncomingRequest): void {
		const simulated = headerOf(request, TEST_CLIENT_IP_HEADER)?.trim()

		if (simulated === undefined || !isDocumentationIp(simulated)) {
			return
		}

		Object.defineProperty(request, 'ip', {
			configurable: true,
			enumerable: true,
			value: simulated,
		})
	}

	/** The open run the request proves it belongs to, or undefined when it names none. */
	private async runOf(request: IncomingRequest): Promise<string | undefined> {
		if (request.headers[TEST_RUN_HEADER] === undefined) {
			return undefined
		}

		const runId = headerOf(request, TEST_RUN_HEADER)
		const key = headerOf(request, TEST_API_KEY_HEADER)
		const proven =
			this.apiKey !== '' &&
			key !== undefined &&
			sameKey(key, this.apiKey) &&
			runId !== undefined &&
			TEST_RUN_ID_PATTERN.test(runId)

		const run = proven ? await this.testRunLedger.find(runId) : undefined

		if (!run) {
			if (TEST_AUDIENCE_PATH.test(request.originalUrl ?? request.url ?? '')) {
				return undefined
			}

			throw new TestRunNotProvenException()
		}

		return run.run_id
	}
}
