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
	type TestRowChangeRequest,
	type TestRowFindRequest,
	type TestRowRequest,
	testRowChangeBody,
	testRowFindQuery,
	testRowFindResponse,
	testRowPathParameters,
	testRowResponse,
	testRowTablePathParameters,
	testSeedHeaders,
} from '@/controllers/test-audience.contract.js'
import { TestRows } from '@/rows/test-rows.js'

const rowRequest: TestRowRequest = createRequestSchema({
	headers: testSeedHeaders,
	pathParameters: testRowPathParameters,
})

const rowFindRequest: TestRowFindRequest = createRequestSchema({
	headers: testSeedHeaders,
	pathParameters: testRowTablePathParameters,
	query: testRowFindQuery,
})

const rowChangeRequest: TestRowChangeRequest = createRequestSchema({
	body: testRowChangeBody,
	headers: testSeedHeaders,
	pathParameters: testRowPathParameters,
})

const EXCEPTIONS = [
	TestRunNotFoundException,
	TestTableNotSeedableException,
	TestOutOfRunScopeException,
]

type RowOperations = Pick<TestRows, 'change' | 'find' | 'read' | 'remove'>

/** `/test/rows/{table}/{row_id}`: one row of the run, through the table's real repository. */
@ApiKeyAuth(TEST_AUDIENCE_API_KEY)
@Controller({
	path: 'rows',
	prefix: TEST_AUDIENCE_PREFIX,
	tag: 'Test rows',
})
export class TestRowController {
	constructor(
		@Inject(TestRows)
		private readonly testRows: RowOperations,
	) {}

	@Route({
		description:
			'The rows of a table whose columns hold the values asked that the run named in x-test-run-id may see: its own, and global rows.',
		method: 'GET',
		parameters: {
			headers: testSeedHeaders,
			pathParameters: testRowTablePathParameters,
			query: testRowFindQuery,
		},
		path: ':table',
		responses: {
			200: testRowFindResponse,
			exceptions: EXCEPTIONS,
		},
		summary: 'Find rows for a test run',
	})
	async findTestRows(
		@Request(rowFindRequest) request: RequestInput<TestRowFindRequest>,
	) {
		return {
			rows: await this.testRows.find(
				request.headers[TEST_RUN_HEADER],
				request.pathParameters.table,
				request.query,
			),
		}
	}

	@Route({
		description: 'Reads one row of the run named in x-test-run-id.',
		method: 'GET',
		parameters: {
			headers: testSeedHeaders,
			pathParameters: testRowPathParameters,
		},
		path: ':table/:row_id',
		responses: {
			200: testRowResponse,
			exceptions: EXCEPTIONS,
		},
		summary: 'Read a row of a test run',
	})
	readTestRow(@Request(rowRequest) request: RequestInput<TestRowRequest>) {
		return this.testRows.read(
			request.headers[TEST_RUN_HEADER],
			request.pathParameters.table,
			request.pathParameters.row_id,
		)
	}

	@Route({
		description:
			'Changes one row of the run named in x-test-run-id; the row stays the run’s, checked as a seed’s.',
		method: 'PATCH',
		parameters: {
			body: testRowChangeBody,
			headers: testSeedHeaders,
			pathParameters: testRowPathParameters,
		},
		path: ':table/:row_id',
		responses: {
			200: testRowResponse,
			exceptions: EXCEPTIONS,
		},
		summary: 'Change a row of a test run',
	})
	changeTestRow(
		@Request(rowChangeRequest) request: RequestInput<TestRowChangeRequest>,
	) {
		return this.testRows.change(
			request.headers[TEST_RUN_HEADER],
			request.pathParameters.table,
			request.pathParameters.row_id,
			request.body.changes,
		)
	}

	@Route({
		description:
			'Removes one row of the run named in x-test-run-id the way the product removes it.',
		method: 'DELETE',
		parameters: {
			headers: testSeedHeaders,
			pathParameters: testRowPathParameters,
		},
		path: ':table/:row_id',
		responses: {
			204: {
				description: 'Removed',
			},
			exceptions: EXCEPTIONS,
		},
		summary: 'Remove a row of a test run',
	})
	async removeTestRow(
		@Request(rowRequest) request: RequestInput<TestRowRequest>,
	) {
		await this.testRows.remove(
			request.headers[TEST_RUN_HEADER],
			request.pathParameters.table,
			request.pathParameters.row_id,
		)
	}
}
