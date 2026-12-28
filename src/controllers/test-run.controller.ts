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
import {
	TestFactoryUnknownException,
	TestFrozenScenarioException,
	TestOperatorKeyOutsidePlatformException,
	TestOperatorKeysConflictException,
	TestOperatorKeysNotOfferedException,
	TestOperatorKeyUnknownException,
	TestOperatorsNotOfferedException,
	TestOutOfRunScopeException,
	TestRunNotFoundException,
} from '@/test-audience.exceptions.js'

import { TestRunCleanup } from '@/cleanup/test-run-cleanup.js'
import {
	type TestFactoryRequestSchema,
	type TestOperatorRequestSchema,
	type TestRunFrozenRequest,
	type TestRunLedgerRequest,
	type TestRunMessagesRequest,
	type TestRunRequest,
	type TestTenantRequestSchema,
	testFactoryBody,
	testFactoryPathParameters,
	testFactoryResponse,
	testOperatorBody,
	testOperatorResponse,
	testRunCleanupResponse,
	testRunDescriptionResponse,
	testRunFrozenBody,
	testRunFrozenResponse,
	testRunLedgerBody,
	testRunLedgerResponse,
	testRunMessagesQuery,
	testRunMessagesResponse,
	testRunOpenedResponse,
	testRunPathParameters,
	testTenantBody,
	testTenantResponse,
} from '@/controllers/test-audience.contract.js'
import { TestFactories } from '@/factory/test-factories.js'
import { TestRunLedger } from '@/ledger/test-run-ledger.js'
import { TestMessageSources } from '@/messages/test-message-sources.js'
import { TestOperators } from '@/operator/test-operators.js'
import { TestRunScope } from '@/scope/test-run-scope.js'
import { TEST_PHONE_COUNTRY } from '@/support/test-run-phones.js'
import { TestTenants } from '@/tenant/test-tenants.js'

const runRequest: TestRunRequest = createRequestSchema({
	pathParameters: testRunPathParameters,
})

const ledgerRequest: TestRunLedgerRequest = createRequestSchema({
	body: testRunLedgerBody,
	pathParameters: testRunPathParameters,
})

const messagesRequest: TestRunMessagesRequest = createRequestSchema({
	pathParameters: testRunPathParameters,
	query: testRunMessagesQuery,
})

const tenantRequest: TestTenantRequestSchema = createRequestSchema({
	body: testTenantBody,
	pathParameters: testRunPathParameters,
})

const frozenRequest: TestRunFrozenRequest = createRequestSchema({
	body: testRunFrozenBody,
	pathParameters: testRunPathParameters,
})

const factoryRequest: TestFactoryRequestSchema = createRequestSchema({
	body: testFactoryBody,
	pathParameters: testFactoryPathParameters,
})

const operatorRequest: TestOperatorRequestSchema = createRequestSchema({
	body: testOperatorBody,
	pathParameters: testRunPathParameters,
})

/**
 * `/test/runs`: a run is opened by the E2E suite's global setup, holds what the
 * suite creates, and is cleaned by its teardown.
 */
@ApiKeyAuth(TEST_AUDIENCE_API_KEY)
@Controller({
	path: 'runs',
	prefix: TEST_AUDIENCE_PREFIX,
	tag: 'Test runs',
})
export class TestRunController {
	constructor(
		@Inject(TestRunLedger)
		private readonly testRunLedger: TestRunLedger,
		@Inject(TestRunCleanup)
		private readonly testRunCleanup: TestRunCleanup,
		@Inject(TestTenants)
		private readonly testTenants: TestTenants,
		@Inject(TestRunScope)
		private readonly testRunScope: TestRunScope,
		@Inject(TestMessageSources)
		private readonly testMessageSources: TestMessageSources,
		@Inject(TestOperators)
		private readonly testOperators: TestOperators,
		@Inject(TestFactories)
		private readonly testFactories: TestFactories,
	) {}

	@Route({
		description:
			'Opens a run; every request that touches its data names it. Answers the address its people live at, and its phone range: numbers reserved for fiction, each prefix followed by two digits, with those of it a person already holds.',
		method: 'POST',
		responses: {
			201: testRunOpenedResponse,
		},
		summary: 'Open a test run',
	})
	async openTestRun() {
		const run = await this.testTenants.openRun()

		return {
			...run,
			address_domain: this.testTenants.emailDomain,
			address_prefix: this.testTenants.addressPrefixOf(run.run_id),
			phone_country: TEST_PHONE_COUNTRY,
			phone_prefixes: this.testTenants.phonePrefixesOf(run.run_id),
			phone_taken: await this.testTenants.takenPhonesOf(run.run_id),
		}
	}

	@Route({
		description:
			'What the product sent to an address of the run, a number of its phone range, or the phone of one of its people, oldest first: the test mailbox, so a test reads the code or the link a person would have received.',
		method: 'GET',
		parameters: {
			pathParameters: testRunPathParameters,
			query: testRunMessagesQuery,
		},
		path: ':run_id/messages',
		responses: {
			200: testRunMessagesResponse,
			exceptions: [
				TestRunNotFoundException,
				TestOutOfRunScopeException,
			],
		},
		summary: 'Read the test mailbox',
	})
	async readTestRunMessages(
		@Request(messagesRequest) request: RequestInput<TestRunMessagesRequest>,
	) {
		const run = await this.testRunLedger.find(request.pathParameters.run_id)

		if (!run) {
			throw new TestRunNotFoundException()
		}

		const isRunContact = await this.testTenants.isRunContact(
			run.run_id,
			request.query.to,
		)

		if (!isRunContact) {
			throw new TestOutOfRunScopeException()
		}

		const messages = await this.testMessageSources.messagesTo(request.query.to)

		return {
			messages: messages.map((message) => JSON.stringify(message)),
		}
	}

	@Route({
		description: 'The run and how many rows it is answerable for, by table.',
		method: 'GET',
		parameters: {
			pathParameters: testRunPathParameters,
		},
		path: ':run_id',
		responses: {
			200: testRunDescriptionResponse,
			exceptions: [
				TestRunNotFoundException,
			],
		},
		summary: 'Describe a test run',
	})
	async describeTestRun(
		@Request(runRequest) request: RequestInput<TestRunRequest>,
	) {
		const run = await this.testRunLedger.find(request.pathParameters.run_id)

		if (!run) {
			throw new TestRunNotFoundException()
		}

		return {
			...run,
			rows: await this.testRunLedger.countByTable(run.run_id),
		}
	}

	@Route({
		description:
			'Removes, for good, everything the run created — in the database, down the relations, then in every provider — and the ledger last. Idempotent.',
		method: 'DELETE',
		parameters: {
			pathParameters: testRunPathParameters,
		},
		path: ':run_id',
		responses: {
			200: testRunCleanupResponse,
		},
		summary: 'Clean up a test run',
	})
	cleanupTestRun(@Request(runRequest) request: RequestInput<TestRunRequest>) {
		return this.testRunCleanup.cleanup(request.pathParameters.run_id)
	}

	@Route({
		description:
			"Records rows a job wrote, so the cleanup finds them: only rows of the run's own tenants, or people at the run's address.",
		method: 'POST',
		parameters: {
			body: testRunLedgerBody,
			pathParameters: testRunPathParameters,
		},
		path: ':run_id/ledger',
		responses: {
			200: testRunLedgerResponse,
			exceptions: [
				TestRunNotFoundException,
				TestOutOfRunScopeException,
			],
		},
		summary: 'Track rows in a test run',
	})
	async trackTestRunRows(
		@Request(ledgerRequest) request: RequestInput<TestRunLedgerRequest>,
	) {
		const run = await this.testRunLedger.find(request.pathParameters.run_id)

		if (!run) {
			throw new TestRunNotFoundException()
		}

		await this.testRunScope.assertTrackable(run.run_id, request.body.entries)
		await this.testRunLedger.record(run.run_id, request.body.entries, 'track')

		return {
			recorded: request.body.entries.length,
		}
	}

	@Route({
		description:
			'Creates a tenant — organization and owner — through the product, marked as test and recorded in the run.',
		method: 'POST',
		parameters: {
			body: testTenantBody,
			pathParameters: testRunPathParameters,
		},
		path: ':run_id/tenants',
		responses: {
			201: testTenantResponse,
			exceptions: [
				TestRunNotFoundException,
			],
		},
		summary: 'Create a test tenant',
	})
	async createTestTenant(
		@Request(tenantRequest) request: RequestInput<TestTenantRequestSchema>,
	) {
		const run = await this.testRunLedger.find(request.pathParameters.run_id)

		if (!run) {
			throw new TestRunNotFoundException()
		}

		return this.testTenants.create(run.run_id, request.body.label, {
			attributes: request.body.attributes,
			transaction_id: request.body.transaction_id,
		})
	}

	@Route({
		description:
			"Freezes tenants and people of the run that a shared scenario reads: from then on a write of the run acting as one of those people, or inside one of those tenants, is refused (409 testing.frozen_scenario), and so is a test row changed in them. Only the run's own tenants and people.",
		method: 'POST',
		parameters: {
			body: testRunFrozenBody,
			pathParameters: testRunPathParameters,
		},
		path: ':run_id/frozen',
		responses: {
			200: testRunFrozenResponse,
			exceptions: [
				TestRunNotFoundException,
				TestOutOfRunScopeException,
			],
		},
		summary: 'Freeze shared scenarios of a test run',
	})
	async freezeTestRunScenarios(
		@Request(frozenRequest) request: RequestInput<TestRunFrozenRequest>,
	) {
		const run = await this.testRunLedger.find(request.pathParameters.run_id)

		if (!run) {
			throw new TestRunNotFoundException()
		}

		const { organization_ids, user_ids } = request.body
		const owned = new Set(
			await this.testRunLedger.ownedIdsOf(
				run.run_id,
				this.testTenants.tenantTable,
			),
		)
		const people = new Set([
			...(await this.testTenants.usersOfRun(run.run_id)),
			...(await this.testRunLedger.ownedIdsOf(
				run.run_id,
				this.testTenants.userTable,
			)),
		])
		const theRuns =
			organization_ids.every((id) => owned.has(id)) &&
			user_ids.every((id) => people.has(id))

		if (!theRuns) {
			throw new TestOutOfRunScopeException()
		}

		await this.testRunLedger.freeze(run.run_id, [
			...organization_ids.map((id) => ({
				id,
				table: this.testTenants.tenantTable,
			})),
			...user_ids.map((id) => ({
				id,
				table: this.testTenants.userTable,
			})),
		])

		return {
			organization_ids,
			user_ids,
		}
	}

	@Route({
		description:
			"Hands the run a platform operator through the product: a person at the run's address with a platform role in the platform organization, is_test, removed by the cleanup. Given keys, the role is a run-scoped one granting exactly them; the same label with other keys is refused. Given an authorization in progress, completes it for the operator.",
		method: 'POST',
		parameters: {
			body: testOperatorBody,
			pathParameters: testRunPathParameters,
		},
		path: ':run_id/operators',
		responses: {
			201: testOperatorResponse,
			exceptions: [
				TestRunNotFoundException,
				TestOperatorsNotOfferedException,
				TestOperatorKeysNotOfferedException,
				TestOperatorKeyUnknownException,
				TestOperatorKeyOutsidePlatformException,
				TestOperatorKeysConflictException,
				TestOutOfRunScopeException,
			],
		},
		summary: 'Create a test operator',
	})
	async createTestOperator(
		@Request(operatorRequest) request: RequestInput<TestOperatorRequestSchema>,
	) {
		const run = await this.testRunLedger.find(request.pathParameters.run_id)

		if (!run) {
			throw new TestRunNotFoundException()
		}

		return this.testOperators.create(run.run_id, request.body.label, {
			keys: request.body.keys,
			transactionId: request.body.transaction_id,
		})
	}

	@Route({
		description:
			"Runs a factory of the project by its name: a state the project builds through its own domain operations and the run cannot reach through the product's routes or the seed. The body is the factory's input, validated by it; every organization and person it names must be the run's and not frozen. It runs inside the run and one transaction, never in prd, and answers what the factory answered.",
		method: 'POST',
		parameters: {
			body: testFactoryBody,
			pathParameters: testFactoryPathParameters,
		},
		path: ':run_id/factories/:name::run',
		responses: {
			201: testFactoryResponse,
			exceptions: [
				TestRunNotFoundException,
				TestFactoryUnknownException,
				TestOutOfRunScopeException,
				TestFrozenScenarioException,
			],
		},
		summary: 'Run a test factory',
	})
	async runTestFactory(
		@Request(factoryRequest) request: RequestInput<TestFactoryRequestSchema>,
	) {
		const run = await this.testRunLedger.find(request.pathParameters.run_id)

		if (!run) {
			throw new TestRunNotFoundException()
		}

		return this.testFactories.run(
			run.run_id,
			request.pathParameters.name,
			request.body,
		)
	}
}
