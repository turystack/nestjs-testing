import { Inject, Injectable } from '@nestjs/common'
import { DatabaseService } from '@turystack/nestjs-database'
import { inArray } from 'drizzle-orm'
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core'

import {
	PRODUCTION_STAGE,
	TEST_AUDIENCE_OPTIONS,
} from '@/test-audience.constants.js'
import { TestOutOfRunScopeException } from '@/test-audience.exceptions.js'
import type {
	ResolvedTestAudienceOptions,
	TestRunEntry,
} from '@/test-audience.types.js'

import { TestRunLedger } from '@/ledger/test-run-ledger.js'
import {
	columnOf,
	foreignKeysOf,
	primaryKeyOf,
	productTablesOf,
	type TestDatabase,
	type TestForeignKey,
} from '@/support/test-audience.tables.js'
import { TestTenants } from '@/tenant/test-tenants.js'

type Row = Record<string, unknown>

/** Postgres refusing a value its column cannot hold: an id that is no id. */
const INVALID_TEXT_REPRESENTATION = '22P02'

/**
 * What a run owns, read once per request: its tenants (recorded by the run
 * and marked `is_test`, or founded by its people alone) and its people (at
 * the run's own address).
 */
export type TestRunOwnership = {
	runId: string
	organizationIds: Set<string>
	userIds: Set<string>
}

/**
 * The proof that a row is the run's, before the audience writes or records
 * it. A row is the run's when:
 *
 * - it is one of the run's tenants — recorded by the run, marked as test —
 *   or a tenant the product created for the run's people and nobody else
 *   (a sign-up at a run's address);
 * - it is a person at the run's own address, `e2e+<stage>-<run_id>-…@<domain>`;
 * - its tenant column names one of the run's tenants.
 *
 * A row with no tenant is the run's only when every person it points at is
 * one of the run's people (a person's own record, a community record), and
 * never in `prd`; any other row with no tenant — a global row, or a row of a
 * table no tenant owns — is never the run's: it may only be referenced,
 * never tracked. In `prd` the
 * seed writes only rows of the run's tenants. And in a kind table (an
 * organization, a role) the run never writes nor references a row of a
 * privileged kind: no seed hands it a platform tenant or a platform role.
 *
 * Every refusal is `testing.out_of_run_scope` (403), and nothing is written.
 */
@Injectable()
export class TestRunScope {
	private readonly tables: Record<string, PgTable>
	private readonly foreignKeys: Map<string, TestForeignKey[]>

	constructor(
		@Inject(TEST_AUDIENCE_OPTIONS)
		private readonly options: ResolvedTestAudienceOptions,
		@Inject(DatabaseService)
		private readonly databaseService: DatabaseService,
		@Inject(TestRunLedger)
		private readonly testRunLedger: TestRunLedger,
		@Inject(TestTenants)
		private readonly testTenants: TestTenants,
	) {
		this.tables = productTablesOf(options.tables)
		this.foreignKeys = foreignKeysOf(this.tables)
	}

	private get database(): TestDatabase {
		return this.databaseService.raw as unknown as TestDatabase
	}

	async ownershipOf(runId: string): Promise<TestRunOwnership> {
		const { model } = this.options
		const userIds = await this.testTenants.usersOfRun(runId)
		const organizationIds = [
			...new Set([
				...(await this.testTenants.markedAsTest(
					await this.testRunLedger.ownedIdsOf(runId, model.tenantTable),
				)),
				...(await this.testTenants.foundedBy(userIds)),
			]),
		]

		return {
			organizationIds: new Set(organizationIds),
			runId,
			userIds: new Set(userIds),
		}
	}

	/** A person is written at an address of the run or, with none, at a number of its phone range. */
	private isAtRunContact(row: Row, runId: string): boolean {
		const { userEmailColumn, userPhoneColumn } = this.options.model
		const email = userEmailColumn ? row[userEmailColumn] : undefined
		const phone = row[userPhoneColumn]

		return email == null
			? typeof phone === 'string' && this.testTenants.isRunPhone(runId, phone)
			: typeof email === 'string' && this.testTenants.isRunAddress(runId, email)
	}

	/**
	 * Refuses a tracked entry the run cannot prove is its own: one of its
	 * tenants, one of its people, or a row whose tenant column names one of
	 * its tenants. A table with no tenant column is never tracked — the
	 * cleanup reaches its rows through the run's people.
	 */
	async assertTrackable(runId: string, entries: TestRunEntry[]): Promise<void> {
		const { model } = this.options
		const ownership = await this.ownershipOf(runId)
		const idsByTable = new Map<string, Set<string>>()

		for (const entry of entries) {
			idsByTable.set(
				entry.table,
				new Set([
					...(idsByTable.get(entry.table) ?? []),
					entry.id,
				]),
			)
		}

		for (const [tableName, ids] of idsByTable) {
			const table = this.tables[tableName]
			const values = [
				...ids,
			]

			if (!table) {
				throw new TestOutOfRunScopeException()
			}

			if (tableName === model.tenantTable) {
				refuseUnless(values.every((id) => ownership.organizationIds.has(id)))
				continue
			}

			if (tableName === model.userTable) {
				refuseUnless(values.every((id) => ownership.userIds.has(id)))
				continue
			}

			const primaryKey = primaryKeyOf(table)
			const tenant = columnOf(table, model.tenantColumn)

			refuseUnless(primaryKey !== undefined && tenant !== undefined)

			const people = this.personColumnsOf(tableName)
			const rows = await this.rowsOf(table, primaryKey as string, values, {
				tenant: tenant as PgColumn,
				...Object.fromEntries(
					people.map((column) => [
						column,
						columnOf(table, column) as PgColumn,
					]),
				),
			})

			refuseUnless(
				rows.length === values.length &&
					rows.every((row) => {
						const ofRunTenant = ownership.organizationIds.has(
							String(row.tenant),
						)
						const tenantless = row.tenant == null

						return (
							ofRunTenant ||
							(tenantless && this.ownedByRunPerson(tableName, row, ownership))
						)
					}),
			)
		}
	}

	/**
	 * Of the rows read, the ones the run may see: a tenant or a person only
	 * when it is the run's, a row of a tenant only when the tenant is the
	 * run's, a row of a person only when the person is the run's — and any
	 * global row, with no tenant and no person.
	 */
	visible(tableName: string, rows: Row[], ownership: TestRunOwnership): Row[] {
		const { model } = this.options
		const table = this.tables[tableName]

		if (!table) {
			return []
		}

		const primaryKey = primaryKeyOf(table)
		const tenant =
			tableName === model.tenantTable
				? undefined
				: columnOf(table, model.tenantColumn)
		const person =
			tableName === model.userTable
				? undefined
				: columnOf(table, model.userColumn)

		return rows.filter((row) => {
			const key = primaryKey === undefined ? undefined : row[primaryKey]

			if (tableName === model.tenantTable) {
				return ownership.organizationIds.has(String(key))
			}

			if (tableName === model.userTable) {
				return ownership.userIds.has(String(key))
			}

			const tenantValue = tenant ? row[model.tenantColumn] : null
			const personValue = person ? row[model.userColumn] : null
			const tenantVisible =
				tenantValue === null ||
				tenantValue === undefined ||
				ownership.organizationIds.has(String(tenantValue))
			const personVisible =
				personValue === null ||
				personValue === undefined ||
				ownership.userIds.has(String(personValue))

			return tenantVisible && personVisible
		})
	}

	/**
	 * The rows the seed writes, or a refusal: a person lives at the run's
	 * address, a row of a tenant table belongs to a tenant of the run, every
	 * foreign key points at a row the run owns or at a global row, and no row
	 * is of a kind the run's tenants are not. In `prd` only rows of the run's
	 * tenants: never a tenant, a person, or a table no tenant owns.
	 *
	 * The test mark is never the caller's: the seed writes inside the run,
	 * and the repository stamps `is_test` on insert (`nestjs-database`).
	 */
	async seedable(
		tableName: string,
		rows: Row[],
		ownership: TestRunOwnership,
	): Promise<Row[]> {
		const { model, stage } = this.options
		const table = this.tables[tableName]
		const isTenantTable = tableName === model.tenantTable
		const isUserTable = tableName === model.userTable
		const tenant =
			table && !isTenantTable ? columnOf(table, model.tenantColumn) : undefined
		const production = stage === PRODUCTION_STAGE

		refuseUnless(table !== undefined)
		refuseUnless(
			!production || (!isTenantTable && !isUserTable && tenant !== undefined),
		)

		for (const row of rows) {
			if (isUserTable) {
				refuseUnless(this.isAtRunContact(row, ownership.runId))
			}

			if (tenant) {
				const ofRunTenant = ownership.organizationIds.has(
					String(row[model.tenantColumn]),
				)
				const tenantless = row[model.tenantColumn] == null

				refuseUnless(
					ofRunTenant ||
						(!production &&
							tenantless &&
							this.ownedByRunPerson(tableName, row, ownership)),
				)
			}
		}

		this.assertKinds(tableName, rows, {
			absentAllowed: true,
		})
		await this.assertReferences(tableName, rows, ownership)

		return rows
	}

	/** The columns of a table that point at a person. */
	private personColumnsOf(tableName: string): string[] {
		const { model } = this.options

		return (this.foreignKeys.get(tableName) ?? [])
			.filter((foreignKey) => foreignKey.parentTable === model.userTable)
			.map((foreignKey) => foreignKey.childColumn)
	}

	/**
	 * A row with no tenant (a person's own row, a community record) is the
	 * run's when one of its people is: every column pointing at a person is
	 * empty or one of the run's people, and at least one names one.
	 */
	private ownedByRunPerson(
		tableName: string,
		row: Row,
		ownership: TestRunOwnership,
	): boolean {
		const people = this.personColumnsOf(tableName)
			.map((column) => row[column])
			.filter((value) => value !== null && value !== undefined)
			.map(String)

		return (
			people.length > 0 &&
			people.every((person) => ownership.userIds.has(person))
		)
	}

	/**
	 * Refuses rows of a kind table whose kind is a privileged one. Before the
	 * insert an absent kind is the column default, read back after it.
	 */
	assertKinds(
		tableName: string,
		rows: Row[],
		options: {
			absentAllowed: boolean
		},
	): void {
		const { model } = this.options
		const table = this.tables[tableName]

		if (
			!table ||
			!model.kindTables.includes(tableName) ||
			!columnOf(table, model.kindColumn)
		) {
			return
		}

		for (const row of rows) {
			const kind = row[model.kindColumn]

			if (kind === undefined && options.absentAllowed) {
				continue
			}

			refuseUnless(
				typeof kind === 'string' && !model.privilegedKinds.includes(kind),
			)
		}
	}

	/** Every foreign key of the rows points at a row the run may reference. */
	private async assertReferences(
		tableName: string,
		rows: Row[],
		ownership: TestRunOwnership,
	): Promise<void> {
		for (const foreignKey of this.foreignKeys.get(tableName) ?? []) {
			const values = [
				...new Set(
					rows
						.map((row) => row[foreignKey.childColumn])
						.filter((value) => value !== null && value !== undefined)
						.map(String),
				),
			]

			if (values.length > 0) {
				await this.assertReferenceable(foreignKey, values, ownership)
			}
		}
	}

	/**
	 * A row the run may point at: one of its tenants, one of its people, a row
	 * of one of its tenants, or a global row — no tenant column, or an empty
	 * one — of a kind its tenants are. Never a row of another tenant, another
	 * person, or a platform row.
	 */
	private async assertReferenceable(
		foreignKey: TestForeignKey,
		values: string[],
		ownership: TestRunOwnership,
	): Promise<void> {
		const { model } = this.options
		const parent = this.tables[foreignKey.parentTable] as PgTable
		const primaryKey = primaryKeyOf(parent)
		const tenant =
			foreignKey.parentTable === model.tenantTable
				? undefined
				: columnOf(parent, model.tenantColumn)
		const kind = model.kindTables.includes(foreignKey.parentTable)
			? columnOf(parent, model.kindColumn)
			: undefined
		const rows = await this.rowsOf(parent, foreignKey.parentColumn, values, {
			...(primaryKey
				? {
						key: columnOf(parent, primaryKey) as PgColumn,
					}
				: {}),
			...(tenant
				? {
						tenant,
					}
				: {}),
			...(kind
				? {
						kind,
					}
				: {}),
		})

		refuseUnless(
			new Set(rows.map((row) => String(row.reference))).size === values.length,
		)

		for (const row of rows) {
			if (foreignKey.parentTable === model.tenantTable) {
				refuseUnless(ownership.organizationIds.has(String(row.key)))
			} else if (foreignKey.parentTable === model.userTable) {
				refuseUnless(ownership.userIds.has(String(row.key)))
			} else if (tenant && row.tenant !== null) {
				refuseUnless(ownership.organizationIds.has(String(row.tenant)))
			}

			if (kind) {
				refuseUnless(!model.privilegedKinds.includes(String(row.kind)))
			}
		}
	}

	/**
	 * The rows whose `keyName` is one of the values, with the columns asked
	 * for and the matched value as `reference`. A value its column cannot
	 * hold matches no row, so it is refused, not a 500.
	 */
	private async rowsOf(
		table: PgTable,
		keyName: string,
		values: string[],
		columns: Record<string, PgColumn>,
	): Promise<Row[]> {
		const reference = columnOf(table, keyName) as PgColumn

		try {
			return (await this.database
				.select({
					...columns,
					reference,
				})
				.from(table)
				.where(inArray(reference, values))) as Row[]
		} catch (error) {
			if (isInvalidValue(error)) {
				throw new TestOutOfRunScopeException()
			}

			throw error
		}
	}
}

function refuseUnless(condition: boolean): void {
	if (!condition) {
		throw new TestOutOfRunScopeException()
	}
}

function isInvalidValue(error: unknown): boolean {
	const code = (candidate: unknown) =>
		(
			candidate as
				| {
						code?: unknown
				  }
				| undefined
		)?.code

	return (
		code(error) === INVALID_TEXT_REPRESENTATION ||
		code(
			(
				error as
					| {
							cause?: unknown
					  }
					| undefined
			)?.cause,
		) === INVALID_TEXT_REPRESENTATION
	)
}
