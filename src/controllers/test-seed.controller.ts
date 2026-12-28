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
	TEST_RUN_HEADER,
} from '@/test-audience.constants.js'
import {
	TestOutOfRunScopeException,
	TestRunNotFoundException,
	TestTableNotSeedableException,
} from '@/test-audience.exceptions.js'

import {
	type TestSeedRequest,
	testSeedBody,
	testSeedHeaders,
	testSeedPathParameters,
	testSeedResponse,
} from '@/controllers/test-audience.contract.js'
import { TestSeed } from '@/seed/test-seed.js'

const seedRequest: TestSeedRequest = createRequestSchema({
	body: testSeedBody,
	headers: testSeedHeaders,
	pathParameters: testSeedPathParameters,
})

type SeedOperation = Pick<TestSeed, 'seed'>

/** `/test/seed/{table}`: rows for a run, through the table's real repository. */
@ApiKeyAuth(TEST_AUDIENCE_API_KEY)
@Controller({
	path: 'seed',
	prefix: TEST_AUDIENCE_PREFIX,
	tag: 'Test seed',
})
export class TestSeedController {
	constructor(
		@Inject(TestSeed)
		private readonly testSeed: SeedOperation,
	) {}

	@Route({
		description:
			'Inserts rows in one table for the run named in x-test-run-id, and records them in its ledger.',
		method: 'POST',
		parameters: {
			body: testSeedBody,
			headers: testSeedHeaders,
			pathParameters: testSeedPathParameters,
		},
		path: ':table',
		responses: {
			201: testSeedResponse,
			exceptions: [
				TestRunNotFoundException,
				TestTableNotSeedableException,
				TestOutOfRunScopeException,
			],
		},
		summary: 'Seed a table',
	})
	async seedTestTable(
		@Request(seedRequest) request: RequestInput<TestSeedRequest>,
	) {
		return {
			rows: await this.testSeed.seed(
				request.headers[TEST_RUN_HEADER],
				request.pathParameters.table,
				request.body.rows,
			),
		}
	}
}
