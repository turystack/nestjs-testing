import { Inject, Injectable, Optional } from '@nestjs/common'
import { DatabaseService, Transactional } from '@turystack/nestjs-database'
import { eq } from 'drizzle-orm'
import type { PgTable } from 'drizzle-orm/pg-core'

import {
	TEST_AUDIENCE_OPTIONS,
	TEST_OPERATOR_FACTORY,
} from '@/test-audience.constants.js'
import {
	TestOperatorKeyOutsidePlatformException,
	TestOperatorKeysConflictException,
	TestOperatorKeysNotOfferedException,
	TestOperatorKeyUnknownException,
	TestOperatorsNotOfferedException,
	TestOutOfRunScopeException,
} from '@/test-audience.exceptions.js'
import type {
	ResolvedTestAudienceOptions,
	TestOperator,
	TestOperatorFactory,
} from '@/test-audience.types.js'

import { runInTestRun } from '@/context/test-run-context.js'
import { TestRunLedger } from '@/ledger/test-run-ledger.js'
import {
	columnOf,
	primaryKeyOf,
	type TestDatabase,
} from '@/support/test-audience.tables.js'
import { testPhoneOf } from '@/support/test-run-phones.js'
import { TestTenants, tenantLabel } from '@/tenant/test-tenants.js'

/**
 * The platform operators of a run — the one privileged write the test
 * audience makes, and only through the project's `TestOperatorFactory`.
 *
 * The factory runs inside the run (every row it inserts is `is_test`) and
 * one transaction; what it returns is then proven before anything commits:
 *
 * - the person is the one asked for — at the run's own address (one of
 *   the run's people). Keep an operator's label apart from the tenants':
 *   the same label is the same address, and a tenant's owner would be the
 *   one handed the platform role;
 * - the organization is a tenant of a privileged kind (`privilegedKinds`)
 *   that is not a test one: the operator joins the platform the product
 *   seeded, the run never creates a platform tenant.
 *
 * Anything else rolls back with `403 testing.out_of_run_scope`. The person
 * is recorded in the run's ledger (`operator`); the cleanup removes them
 * with their rows in the platform tenant, never the tenant itself.
 *
 * Given `keys`, the operator is narrowed: before the factory runs, each key
 * is checked against its `catalogue` — one outside it answers
 * `400 testing.operator_key_unknown`, one no platform role may hold
 * `400 testing.operator_key_outside_platform`, a factory with no catalogue
 * `400 testing.operator_keys_not_offered`. The factory then gives the person
 * a run-scoped platform role granting exactly them (written `is_test`, with
 * the person as `created_by`, so the cleanup takes it with them), and what
 * it answers is proven too: the `keys` the person holds are the ones asked —
 * sorted, without repeats — or, asked without keys, the person holds the
 * platform's own role. The same label asked with other keys rolls back with
 * `409 testing.operator_keys_conflict`: it is the same person, who holds one
 * role in the platform; another label is another operator.
 *
 * The seed, the rows and the ledger keep refusing every privileged kind:
 * this is the only door, and it opens on `prd` too (decision 6 of roadmap
 * 31: the operator reads every tenant; the suite writes only `is_test` rows
 * or at the run's address).
 */
@Injectable()
export class TestOperators {
	constructor(
		@Inject(TEST_AUDIENCE_OPTIONS)
		private readonly options: ResolvedTestAudienceOptions,
		@Inject(DatabaseService)
		private readonly databaseService: DatabaseService,
		@Inject(TestRunLedger)
		private readonly testRunLedger: TestRunLedger,
		@Inject(TestTenants)
		private readonly testTenants: TestTenants,
		@Optional()
		@Inject(TEST_OPERATOR_FACTORY)
		private readonly testOperatorFactory: TestOperatorFactory | undefined,
	) {}

	private get database(): TestDatabase {
		return this.databaseService.raw as unknown as TestDatabase
	}

	create(
		runId: string,
		label: string,
		options: {
			keys?: readonly string[]
			transactionId?: string
		} = {},
	): Promise<TestOperator> {
		const factory = this.testOperatorFactory

		if (!factory) {
			throw new TestOperatorsNotOfferedException()
		}

		const keys =
			options.keys === undefined
				? undefined
				: platformKeysOf(factory, options.keys)

		// The run wraps the transaction: the commit hooks run inside it too.
		return runInTestRun(runId, () =>
			this.createInRun(factory, runId, label, {
				keys,
				transactionId: options.transactionId,
			}),
		)
	}

	@Transactional()
	private async createInRun(
		factory: TestOperatorFactory,
		runId: string,
		label: string,
		options: {
			keys: string[] | undefined
			transactionId?: string
		},
	): Promise<TestOperator> {
		const email = this.testTenants.addressOf(runId, label)
		const operator = await factory.create({
			email,
			name: `${runId}-${tenantLabel(label)}`,
			phone: testPhoneOf(email),
			...(options.keys === undefined
				? {}
				: {
						keys: options.keys,
					}),
			...(options.transactionId
				? {
						transaction_id: options.transactionId,
					}
				: {}),
		})

		await this.assertOperatorOf(runId, email, operator)

		const held =
			operator.keys === undefined ? undefined : sortedKeys(operator.keys)

		if (!sameKeys(held, options.keys)) {
			throw new TestOperatorKeysConflictException()
		}
		await this.testRunLedger.record(
			runId,
			[
				{
					id: operator.user_id,
					table: this.options.model.userTable,
				},
			],
			'operator',
		)

		const { keys: _answered, ...rest } = operator

		return held === undefined
			? rest
			: {
					...rest,
					keys: held,
				}
	}

	/** The proof that the factory handed the run a person of its own, in the platform. */
	private async assertOperatorOf(
		runId: string,
		email: string,
		operator: TestOperator,
	): Promise<void> {
		const { model } = this.options
		const userId = String(operator.user_id)
		const people = await this.testTenants.usersOfRun(runId)
		const isPersonOfRun =
			people.includes(userId) ||
			(await this.testTenants.isTestPersonAt(userId, testPhoneOf(email)))
		const isTheRunsPerson =
			isPersonOfRun && String(operator.email).toLowerCase() === email

		if (!isTheRunsPerson) {
			throw new TestOutOfRunScopeException()
		}

		const tenantTable = this.options.tables[model.tenantTable] as PgTable
		const primaryKey = primaryKeyOf(tenantTable)
		const key = primaryKey ? columnOf(tenantTable, primaryKey) : undefined
		const kind = columnOf(tenantTable, model.kindColumn)
		const mark = columnOf(tenantTable, model.testMarkerColumn)

		if (!key || !kind || !mark) {
			throw new TestOutOfRunScopeException()
		}

		const [tenant] = (await this.database
			.select({
				is_test: mark,
				kind,
			})
			.from(tenantTable)
			.where(eq(key, String(operator.organization_id)))) as {
			is_test: boolean
			kind: string
		}[]
		const isThePlatform =
			tenant !== undefined &&
			model.privilegedKinds.includes(String(tenant.kind)) &&
			tenant.is_test === false

		if (!isThePlatform) {
			throw new TestOutOfRunScopeException()
		}
	}
}

/** Sorted, without repeats: how keys are compared and answered. */
function sortedKeys(keys: readonly string[]): string[] {
	return [
		...new Set(keys.map(String)),
	].sort()
}

/** Whether a person holds what was asked: both the platform's own role, or the same keys. */
function sameKeys(
	held: string[] | undefined,
	asked: string[] | undefined,
): boolean {
	if (held === undefined || asked === undefined) {
		return held === asked
	}

	return (
		held.length === asked.length &&
		held.every((key, index) => key === asked[index])
	)
}

/**
 * The keys asked, checked against the factory's catalogue before anything
 * is written: every one known, every one a key a platform role may hold.
 */
function platformKeysOf(
	factory: TestOperatorFactory,
	keys: readonly string[],
): string[] {
	const catalogue = factory.catalogue

	if (!catalogue) {
		throw new TestOperatorKeysNotOfferedException()
	}

	const known = new Set(catalogue.keys)
	const platform = new Set(catalogue.platformKeys)
	const asked = sortedKeys(keys)

	if (asked.some((key) => !known.has(key))) {
		throw new TestOperatorKeyUnknownException()
	}

	if (asked.some((key) => !platform.has(key))) {
		throw new TestOperatorKeyOutsidePlatformException()
	}

	return asked
}
