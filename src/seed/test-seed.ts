import { Inject, Injectable } from '@nestjs/common'
import { ModuleRef } from '@nestjs/core'
import { getRepositoryToken, Transactional } from '@turystack/nestjs-database'

import { TEST_AUDIENCE_OPTIONS } from '@/test-audience.constants.js'
import {
	TestFrozenScenarioException,
	TestOutOfRunScopeException,
	TestRunNotFoundException,
	TestTableNotSeedableException,
} from '@/test-audience.exceptions.js'
import type { ResolvedTestAudienceOptions } from '@/test-audience.types.js'

import { runInTestRun } from '@/context/test-run-context.js'
import { TestRunLedger } from '@/ledger/test-run-ledger.js'
import { TestRunScope } from '@/scope/test-run-scope.js'
import {
	asColumnValues,
	primaryKeyOf,
	productTablesOf,
} from '@/support/test-audience.tables.js'

type Row = Record<string, unknown>

type SeedRepository = {
	insertMany(
		rows: Row[],
		options?: {
			unscoped?: boolean
		},
	): Promise<Row[]>
}

/**
 * Writes rows for a run through the table's real repository — the same one
 * the product writes with, so ids, audit columns and the entity come out as
 * they would — and records each created row in the run's ledger.
 *
 * The seed stays inside the run (`TestRunScope`): a row of a tenant table
 * belongs to a tenant the run created, every foreign key points at a row the
 * run owns or a global row of its tenants' kind, a person lives at the run's
 * address — and in `prd` only rows of the run's tenants are written. The
 * kind is checked again on what the insert returned, so a column default
 * cannot hand the run a platform row.
 *
 * A value JSON carried as an ISO string is a `Date` in a timestamp column, as
 * a change of a row takes it.
 *
 * The insert runs inside the run (`runInTestRun`), so the repository stamps
 * every row `is_test`; a row that names the mark itself is refused (403),
 * as the repository would refuse it.
 */
@Injectable()
export class TestSeed {
	constructor(
		@Inject(TEST_AUDIENCE_OPTIONS)
		private readonly options: ResolvedTestAudienceOptions,
		@Inject(ModuleRef)
		private readonly moduleRef: ModuleRef,
		@Inject(TestRunLedger)
		private readonly testRunLedger: TestRunLedger,
		@Inject(TestRunScope)
		private readonly testRunScope: TestRunScope,
	) {}

	/** No row is seeded inside a tenant, or for a person, the run froze. */
	private async assertNotFrozen(runId: string, rows: Row[]): Promise<void> {
		const { model } = this.options
		const ids = (column: string) =>
			rows.flatMap((row) =>
				typeof row[column] === 'string'
					? [
							row[column] as string,
						]
					: [],
			)
		const [tenants, people] = await Promise.all([
			this.testRunLedger.frozenOf(
				runId,
				model.tenantTable,
				ids(model.tenantColumn),
			),
			this.testRunLedger.frozenOf(
				runId,
				model.userTable,
				ids(model.userColumn),
			),
		])

		if (tenants.length > 0 || people.length > 0) {
			throw new TestFrozenScenarioException()
		}
	}

	seed(runId: string, tableName: string, rows: Row[]): Promise<Row[]> {
		// The run wraps the transaction: the commit hooks run inside it too.
		return runInTestRun(runId, () => this.seedInRun(runId, tableName, rows))
	}

	@Transactional()
	private async seedInRun(
		runId: string,
		tableName: string,
		rows: Row[],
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

		if (rows.some((row) => this.options.model.testMarkerColumn in row)) {
			throw new TestOutOfRunScopeException()
		}

		await this.assertNotFrozen(runId, rows)

		const ownership = await this.testRunScope.ownershipOf(runId)
		const values = await this.testRunScope.seedable(
			tableName,
			rows.map((row) => asColumnValues(table, row)),
			ownership,
		)
		// A seed writes for the run itself, never as a reader: on a table that
		// declares readers the repository refuses an insert without one.
		const created = await repository.insertMany(values, {
			unscoped: true,
		})
		const primaryKey = primaryKeyOf(table)

		this.testRunScope.assertKinds(tableName, created, {
			absentAllowed: false,
		})

		await this.testRunLedger.record(
			runId,
			primaryKey
				? created.map((row) => ({
						id: String(row[primaryKey]),
						table: tableName,
					}))
				: [],
			'seed',
		)

		return created
	}

	private repositoryOf(tableName: string): SeedRepository | undefined {
		try {
			return this.moduleRef.get<SeedRepository>(getRepositoryToken(tableName), {
				strict: false,
			})
		} catch {
			return undefined
		}
	}
}
