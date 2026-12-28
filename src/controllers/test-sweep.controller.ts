import { Inject } from '@nestjs/common'
import {
	ApiKeyAuth,
	Controller,
	createRequestSchema,
	Request,
	type RequestInput,
	Route,
} from '@turystack/nestjs-server'

import {
	TEST_AUDIENCE_API_KEY,
	TEST_AUDIENCE_PREFIX,
} from '@/test-audience.constants.js'
import { TestSweepIncompleteException } from '@/test-audience.exceptions.js'

import { TestRunCleanup } from '@/cleanup/test-run-cleanup.js'
import {
	type TestSweepRequest,
	testSweepBody,
	testSweepResponse,
} from '@/controllers/test-audience.contract.js'

const sweepRequest: TestSweepRequest = createRequestSchema({
	body: testSweepBody,
})

type SweepOperation = Pick<TestRunCleanup, 'sweep'>

/**
 * `/test/sweeps`: the Test Sweeper, a scheduled job of each stage, cleans
 * every run older than the cut (24 h by default) — the runs that died without
 * their teardown — and sweeps every provider by its mark.
 *
 * `200` with the report when nothing is left behind. When anything is — a
 * run that failed or kept its ledger, orphans not purged, a provider not
 * swept — the sweep still runs to the end, and answers `500
 * testing.sweep_incomplete` with the same report beside the code: the
 * scheduled job fails (`curl --fail-with-body`) and prints what the next
 * sweep retries.
 */
@ApiKeyAuth(TEST_AUDIENCE_API_KEY)
@Controller({
	path: 'sweeps',
	prefix: TEST_AUDIENCE_PREFIX,
	tag: 'Test sweeps',
})
export class TestSweepController {
	constructor(
		@Inject(TestRunCleanup)
		private readonly testRunCleanup: SweepOperation,
	) {}

	@Route({
		description:
			'Cleans every run opened before the cut and every provider object marked before it.',
		method: 'POST',
		parameters: {
			body: testSweepBody,
		},
		responses: {
			200: testSweepResponse,
			exceptions: [
				TestSweepIncompleteException,
			],
		},
		summary: 'Sweep abandoned test runs',
	})
	sweepTestRuns(
		@Request(sweepRequest) request: RequestInput<TestSweepRequest>,
	) {
		return this.testRunCleanup.sweep(request.body.older_than_hours)
	}
}
