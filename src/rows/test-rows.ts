import { Inject, Injectable } from '@nestjs/common'
import { ModuleRef } from '@nestjs/core'
import {
	DatabaseService,
	getRepositoryToken,
	readerKindsOf,
	Transactional,
} from '@turystack/nestjs-database'
import { and, eq, inArray } from 'drizzle-orm'
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core'

import { TEST_AUDIENCE_OPTIONS } from '@/test-audience.constants.js'
import {
	TestFrozenScenarioException,
	TestOutOfRunScopeException,
	TestRunNotFoundException,
	TestTableNotSeedableException,
} from '@/test-audience.exceptions.js'
import type { ResolvedTestAudienceOptions } from '@/test-audience.types.js'

import { TestRunLedger } from '@/ledger/test-run-ledger.js'
import { TestRunScope } from '@/scope/test-run-scope.js'
import {
	asColumnValue,
	columnOf,
	primaryKeyOf,
	productTablesOf,
	type TestDatabase,
} from '@/support/test-audience.tables.js'

type Row = Record<string, unknown>

/** The most rows one find answers: a test reads a handful. */
const FIND_LIMIT = 200

/** What a table with readers needs on every read and write by key. */
type ReaderOption = {
	reader: {
		kind: 'system'
	}
}

type RowRepository = {
	findById(id: string, options?: ReaderOption): Promise<Row | undefined | null>
	softDeleteById(id: string, options?: ReaderOption): Promise<unknown>
	updateById(
		id: string,
		changes: Row,
		options?: ReaderOption,
	): Promise<Row | undefined | null>
}

/**
 * One row of the run, read, changed or removed through its table's real
 * repository — a state the product cannot reach from the outside: an
 * account a provider created, with no password; a session last used long
 * ago; a tenant that is gone.
 *
 * The row is the run's before and after (`TestRunScope`): one of its
 * tenants, one of its people, or a row whose tenant column names one of its
 * tenants. A change never touches the primary key nor the test mark
 * (`is_test`, on any table: the repository stamps it on insert and it never
 * changes — a tenant un-marked would escape the cleanup, the sweeper and
 * `markOf`) — and the row it leaves is checked as a seed's would be — its
 * tenant, its person's address, its kind and every row it points at — and
 * written as checked. In `prd` no tenant and no person is changed.
 */
@Injectable()
export class TestRows {
	constructor(
		@Inject(TEST_AUDIENCE_OPTIONS)
		private readonly options: ResolvedTestAudienceOptions,
		@Inject(ModuleRef)
		private readonly moduleRef: ModuleRef,
		@Inject(TestRunLedger)
		private readonly testRunLedger: TestRunLedger,
		@Inject(TestRunScope)
		private readonly testRunScope: TestRunScope,
		@Inject(DatabaseService)
		private readonly databaseService: DatabaseService,
	) {}

	private get database(): TestDatabase {
		return this.databaseService.raw as unknown as TestDatabase
	}

	/**
	 * The rows whose columns hold the values asked — one value, or any of a
	 * list — that the run may see: its own, and global rows (no tenant, no
	 * person). A person's row, a tenant's row, is answered only when it is
	 * the run's; everything else is left out, not refused.
	 */
	async find(
		runId: string,
		tableName: string,
		where: Record<string, string | string[]>,
	): Promise<Row[]> {
		const run = await this.testRunLedger.find(runId)

		if (!run) {
			throw new TestRunNotFoundException()
		}

		const table = productTablesOf(this.options.tables)[tableName]
		const repository = this.repositoryOf(tableName)

		if (!table || !repository) {
			throw new TestTableNotSeedableException()
		}

		const columns = Object.keys(where)
		const known = columns.every((column) => columnOf(table, column))

		if (columns.length === 0 || !known) {
			throw new TestOutOfRunScopeException()
		}

		const found = (await this.database
			.select()
			.from(table)
			.where(
				and(
					...columns.map((column) => {
						const value = where[column]
						const field = columnOf(table, column) as PgColumn

						return Array.isArray(value)
							? inArray(field, value)
							: eq(field, value)
					}),
				),
			)
			.limit(FIND_LIMIT)) as Row[]
		const ownership = await this.testRunScope.ownershipOf(runId)

		return this.testRunScope.visible(tableName, found, ownership)
	}

	/** The row as the table stores it — every column, removed or not. */
	async read(runId: string, tableName: string, id: string): Promise<Row> {
		const { primaryKey, table } = await this.ownRow(runId, tableName, id)
		const [row] = (await this.database
			.select()
			.from(table)
			.where(eq(columnOf(table, primaryKey ?? '') as PgColumn, id))) as Row[]

		if (!row) {
			throw new TestOutOfRunScopeException()
		}

		return row
	}

	@Transactional()
	async change(
		runId: string,
		tableName: string,
		id: string,
		changes: Row,
	): Promise<Row> {
		const { asSystem, primaryKey, repository, table } = await this.ownRow(
			runId,
			tableName,
			id,
		)
		const current = await repository.findById(id, asSystem)
		const { model } = this.options

		await this.assertNotFrozen(runId, tableName, id, current)

		const touchesKey = primaryKey !== undefined && primaryKey in changes
		const touchesTestMark = model.testMarkerColumn in changes

		if (
			!current ||
			touchesKey ||
			touchesTestMark ||
			!(await this.isTestRow(table, primaryKey, id))
		) {
			throw new TestOutOfRunScopeException()
		}

		const ownership = await this.testRunScope.ownershipOf(runId)
		const [validated] = await this.testRunScope.seedable(
			tableName,
			[
				{
					...current,
					...changes,
				},
			],
			ownership,
		)

		// What is written is what was checked, column by column: never the
		// request's own value beside it.
		const changed = await repository.updateById(
			id,
			Object.fromEntries(
				Object.keys(changes).map((column) => [
					column,
					asColumnValue(table, column, validated?.[column]),
				]),
			),
			asSystem,
		)

		if (!changed) {
			throw new TestOutOfRunScopeException()
		}

		return changed
	}

	@Transactional()
	async remove(runId: string, tableName: string, id: string): Promise<void> {
		const { asSystem, primaryKey, repository, table } = await this.ownRow(
			runId,
			tableName,
			id,
		)

		const current = await repository.findById(id, asSystem)

		await this.assertNotFrozen(runId, tableName, id, current)

		if (!current || !(await this.isTestRow(table, primaryKey, id))) {
			throw new TestOutOfRunScopeException()
		}

		if (this.options.stage === 'prd') {
			const { model } = this.options

			if (tableName === model.tenantTable || tableName === model.userTable) {
				throw new TestOutOfRunScopeException()
			}
		}

		await repository.softDeleteById(id, asSystem)
	}

	/**
	 * A run reads the real rows of its people, and writes none of them. The
	 * mark is read from the table: a repository answers its entity, which does
	 * not declare the column.
	 */
	private async isTestRow(
		table: PgTable,
		primaryKey: string | undefined,
		id: string,
	): Promise<boolean> {
		const [row] = await this.database
			.select({
				mark: columnOf(table, this.options.model.testMarkerColumn) as PgColumn,
			})
			.from(table)
			.where(eq(columnOf(table, primaryKey ?? '') as PgColumn, id))

		return row?.mark === true
	}

	/**
	 * A row of a shared scenario the run froze — its tenant, one of its
	 * people, or a row of either — is never changed nor removed.
	 */
	private async assertNotFrozen(
		runId: string,
		tableName: string,
		id: string,
		row: Row | null | undefined,
	): Promise<void> {
		const { model } = this.options
		const tenantId =
			tableName === model.tenantTable ? id : row?.[model.tenantColumn]
		const userId = tableName === model.userTable ? id : row?.[model.userColumn]
		const [tenants, people] = await Promise.all([
			typeof tenantId === 'string'
				? this.testRunLedger.frozenOf(runId, model.tenantTable, [
						tenantId,
					])
				: Promise.resolve([]),
			typeof userId === 'string'
				? this.testRunLedger.frozenOf(runId, model.userTable, [
						userId,
					])
				: Promise.resolve([]),
		])

		if (tenants.length > 0 || people.length > 0) {
			throw new TestFrozenScenarioException()
		}
	}

	/** The run, the table and the row, each proven: or a refusal. */
	private async ownRow(
		runId: string,
		tableName: string,
		id: string,
	): Promise<{
		asSystem: ReaderOption | undefined
		primaryKey: string | undefined
		repository: RowRepository
		table: PgTable
	}> {
		const run = await this.testRunLedger.find(runId)

		if (!run) {
			throw new TestRunNotFoundException()
		}

		const table = productTablesOf(this.options.tables)[tableName]
		const repository = this.repositoryOf(tableName)

		if (!table || !repository) {
			throw new TestTableNotSeedableException()
		}

		await this.testRunScope.assertTrackable(runId, [
			{
				id,
				table: tableName,
			},
		])

		return {
			asSystem: this.systemReaderOf(tableName, table),
			primaryKey: primaryKeyOf(table),
			repository,
			table,
		}
	}

	/**
	 * A row of the run is read and written by the system: on a table that
	 * declares readers the repository refuses a read or a write by key
	 * without one, and the run's scope is already proven above. A table with
	 * readers but no system one cannot be reached here — said, not guessed.
	 */
	private systemReaderOf(
		tableName: string,
		table: PgTable,
	): ReaderOption | undefined {
		const kinds = readerKindsOf(table)

		if (!kinds) {
			return undefined
		}

		if (!kinds.includes('system')) {
			throw new Error(
				`[TestRows] "${tableName}" declares readers (${kinds.join(', ')}) without the system one — a test run reads and writes its rows as the system`,
			)
		}

		return {
			reader: {
				kind: 'system',
			},
		}
	}

	private repositoryOf(tableName: string): RowRepository | undefined {
		try {
			return this.moduleRef.get<RowRepository>(getRepositoryToken(tableName), {
				strict: false,
			})
		} catch {
			return undefined
		}
	}
}
