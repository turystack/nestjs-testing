import { Inject, Injectable } from '@nestjs/common'
import { DatabaseService, Transactional } from '@turystack/nestjs-database'
import { deletionOrder } from '@turystack/nestjs-database/postgresql'
import { and, eq, inArray, isNull, or, type SQL, sql } from 'drizzle-orm'
import type { PgTable } from 'drizzle-orm/pg-core'

import { TEST_AUDIENCE_OPTIONS } from '@/test-audience.constants.js'
import type {
	ResolvedTestAudienceOptions,
	TestRunEntry,
} from '@/test-audience.types.js'

import {
	columnOf,
	foreignKeysOf,
	primaryKeyOf,
	productTablesOf,
	releasedForeignKeysOf,
	type TestDatabase,
	type TestForeignKey,
} from '@/support/test-audience.tables.js'

/**
 * Where a purge starts: the run's tenants and people — each already proven
 * the run's — and the rows the seed wrote in tables no tenant owns.
 */
export type TestPurgeOwners = {
	organizationIds: string[]
	userIds: string[]
	entries: TestRunEntry[]
}

/**
 * Removes, for good, every product row a run is answerable for — and nothing
 * else.
 *
 * - A row of a tenant table is the run's when its tenant column names one of
 *   the run's tenants, or — with an empty tenant — when its person column, or
 *   any column pointing at the people, names one of the run's people (a
 *   session outside any organization, the audit row of a person's account). A
 *   global row (empty tenant) is never the run's otherwise, save the test
 *   rows below that hang from one of the run.
 * - A row of any other tenant's table is the run's when it is a test row
 *   (`is_test`) its person or `created_by` column names one of the run's
 *   people: what an operator of the run wrote in the platform or in a
 *   customer's tenant through a marked request. A row they wrote unmarked,
 *   or anyone else's, stays — except a test row (`is_test`) that hangs, by a
 *   key that would stop the delete and is not its tenant or person column,
 *   from a row of the run: another run's event at the run's spot, a test
 *   row whose owner the run cannot name. Left behind it would stop the purge
 *   for good; an unmarked row in that place is never taken, and the purge
 *   fails on its key instead.
 * - A row of a tenant table whose tenant is of a privileged kind (the
 *   platform) is the run's only when its person column names one of the
 *   run's people — the membership and the sessions of an operator the run was
 *   handed (`POST /test/runs/{run_id}/operators`) — or when it hangs, by a
 *   key that would stop the delete, from a row of the run that is not a
 *   person: the platform's record of a run's tenant as its customer, and
 *   what hangs from that — or when a key that would stop the delete names a
 *   person of the run and every other key names the run's or nothing: what a
 *   worker recorded of them there. The platform tenant itself, and everyone
 *   else's rows in it, are never the run's.
 * - A row of a tenant table that no tenant holds, marked or not, is the run's
 *   when it hangs from a row of the run and names nobody else's row: what a
 *   worker writes outside the run (the conversation of the run's event).
 * - A person is the run's at the run's own address, or, a test person with no
 *   address at all, as a member of one of the run's tenants.
 * - A row of a table no tenant owns is the run's when its person or
 *   `created_by` column names one of the run's people, when the run's seed
 *   recorded it, or when it hangs from a row of the run (a join table like
 *   `role_permission`) — and only when every foreign key it has into a tenant
 *   table or the people points at a row of the run, or at nothing; a test row
 *   (`is_test`) is taken even when it also names another run's. The walk
 *   goes parents first, and never descends from a row the run does not own.
 *
 * The delete then goes children first (`deletionOrder`), in one transaction,
 * physically: a soft-delete column would leave the rows behind, so the engine
 * client is used, not the repositories. Removing what is already gone deletes
 * nothing and is not an error — the purge is idempotent.
 */
@Injectable()
export class TestRunPurge {
	constructor(
		@Inject(TEST_AUDIENCE_OPTIONS)
		private readonly options: ResolvedTestAudienceOptions,
		@Inject(DatabaseService)
		private readonly databaseService: DatabaseService,
	) {}

	private get database(): TestDatabase {
		return this.databaseService.raw as unknown as TestDatabase
	}

	@Transactional()
	async purge(owners: TestPurgeOwners): Promise<Record<string, number>> {
		const tables = productTablesOf(this.options.tables)
		const order = deletionOrder(tables)
		const conditions = await this.collect(tables, order, owners)
		const removed: Record<string, number> = {}

		await this.releasePeople(tables, conditions, owners)

		for (const name of order) {
			const condition = conditions.get(name)
			const table = tables[name]

			if (!condition || !table) {
				continue
			}

			const result = await this.database.delete(table).where(condition)
			const rows = result.rowCount ?? 0

			if (rows > 0) {
				removed[name] = rows
			}
		}

		return removed
	}

	/**
	 * Linha de teste fora do run que aponta para uma pessoa do run por uma
	 * chave opcional (não a coluna da pessoa) que travaria o delete: a
	 * referência é limpa, como o produto faz quando a conta some, e a linha
	 * fica (o membro de outro run proposto a uma pessoa deste). Linha sem a
	 * marca de teste nunca é tocada; o purge falha na chave.
	 * As colunas que o projeto declara em `releasedWith` são limpas junto.
	 */
	private async releasePeople(
		tables: Record<string, PgTable>,
		conditions: Map<string, SQL>,
		owners: TestPurgeOwners,
	): Promise<void> {
		const { model, releasedWith } = this.options

		if (owners.userIds.length === 0) {
			return
		}

		for (const [name, optional] of releasedForeignKeysOf(tables, model)) {
			const table = tables[name]
			const mark = table ? columnOf(table, model.testMarkerColumn) : undefined

			if (!table || !mark) {
				continue
			}

			const owned = conditions.get(name)

			for (const foreignKey of optional) {
				const column = columnOf(table, foreignKey.childColumn)

				if (!column) {
					continue
				}

				const held = and(eq(mark, true), inArray(column, owners.userIds)) as SQL

				await this.database
					.update(table)
					.set(
						Object.fromEntries(
							[
								foreignKey.childColumn,
								...(releasedWith?.[name]?.[foreignKey.childColumn] ?? []),
							].map((columnName) => [
								columnName,
								null,
							]),
						),
					)
					// Um NULL na condição do run não conta como dele.
					.where(
						owned
							? (and(held, sql`not coalesce(${owned}, false)`) as SQL)
							: held,
					)
			}
		}
	}

	/** The condition that selects the run's rows in each table, parents first. */
	private async collect(
		tables: Record<string, PgTable>,
		order: string[],
		owners: TestPurgeOwners,
	): Promise<Map<string, SQL>> {
		const foreignKeys = foreignKeysOf(tables)
		const referenced = referencedColumnsOf(foreignKeys)
		const privilegedTenantIds =
			owners.userIds.length > 0 || owners.organizationIds.length > 0
				? await this.privilegedTenantIds(tables)
				: []
		const found = new Map<string, Map<string, Set<string>>>()
		const conditions = new Map<string, SQL>()

		for (const name of [
			...order,
		].reverse()) {
			const table = tables[name]

			if (!table) {
				continue
			}

			const condition = this.conditionOf(
				name,
				table,
				owners,
				(foreignKeys.get(name) ?? []).filter(
					(foreignKey) => foreignKey.parentTable !== name,
				),
				found,
				tables,
				privilegedTenantIds,
			)

			if (!condition) {
				continue
			}

			conditions.set(name, condition)

			const columns = referenced.get(name)

			if (columns && columns.size > 0) {
				found.set(name, await this.read(table, columns, condition))
			}
		}

		return conditions
	}

	private conditionOf(
		name: string,
		table: PgTable,
		owners: TestPurgeOwners,
		foreignKeys: TestForeignKey[],
		found: Map<string, Map<string, Set<string>>>,
		tables: Record<string, PgTable>,
		privilegedTenantIds: string[],
	): SQL | undefined {
		const { model } = this.options
		const primaryKey = primaryKeyOf(table)
		const primaryColumn = primaryKey ? columnOf(table, primaryKey) : undefined
		const tenant = columnOf(table, model.tenantColumn)
		const person = columnOf(table, model.userColumn)

		if (name === model.userTable) {
			return primaryColumn && owners.userIds.length > 0
				? inArray(primaryColumn, owners.userIds)
				: undefined
		}

		if (tenant) {
			const parts: SQL[] = []

			if (owners.organizationIds.length > 0) {
				parts.push(inArray(tenant, owners.organizationIds))
			}

			// With an empty tenant, the row is a person's: every column that
			// points at the people counts, not only the person column.
			const personColumns = [
				...new Set([
					...(person
						? [
								model.userColumn,
							]
						: []),
					...foreignKeys
						.filter((foreignKey) => foreignKey.parentTable === model.userTable)
						.map((foreignKey) => foreignKey.childColumn),
				]),
			]
				.map((columnName) => columnOf(table, columnName))
				.filter((column) => column !== undefined)

			if (personColumns.length > 0 && owners.userIds.length > 0) {
				parts.push(
					and(
						isNull(tenant),
						or(
							...personColumns.map((column) => inArray(column, owners.userIds)),
						),
					) as SQL,
				)
			}

			const mark = columnOf(table, model.testMarkerColumn)
			const createdBy = columnOf(table, model.createdByColumn)
			const byThePeople = [
				person,
				createdBy,
			]
				.filter((column) => column !== undefined)
				.map((column) => inArray(column, owners.userIds))

			if (
				mark &&
				name !== model.tenantTable &&
				owners.userIds.length > 0 &&
				byThePeople.length > 0
			) {
				parts.push(and(eq(mark, true), or(...byThePeople)) as SQL)
			}

			// In the platform, a row that hangs from a row of the run by a key that
			// would stop its delete — the platform's buyer record of a run's
			// tenant, and what hangs from that — is the run's too; a key to the
			// people, or one that clears itself, never brings a platform row in.
			const hanging = foreignKeys
				.filter(
					(foreignKey) =>
						foreignKey.blocksDelete &&
						foreignKey.childColumn !== model.tenantColumn &&
						foreignKey.parentTable !== model.userTable,
				)
				.map((foreignKey) => this.pointsAtTheRun(table, foreignKey, found))
				.filter((condition) => condition !== undefined)

			// A test row of any tenant — another run's, or one whose owner the run
			// cannot name — that holds, by a key that stops the delete, a row of
			// the run (an event at the run's spot): left behind, it would stop the
			// purge for good. Unmarked rows (real data) are never taken; they fail
			// the purge on the key instead.
			if (mark && name !== model.tenantTable && hanging.length > 0) {
				parts.push(and(eq(mark, true), or(...hanging)) as SQL)
			}

			// A row no tenant holds, written outside the run (a worker reacting to
			// its events) and so unmarked, that hangs from a row of the run: the
			// run's, unless one of its keys names somebody else's row.
			if (name !== model.tenantTable && hanging.length > 0) {
				parts.push(
					and(
						isNull(tenant),
						or(...hanging),
						...this.boundsOf(table, foreignKeys, found, tables),
					) as SQL,
				)
			}

			if (
				name !== model.tenantTable &&
				privilegedTenantIds.length > 0 &&
				hanging.length > 0
			) {
				parts.push(
					and(inArray(tenant, privilegedTenantIds), or(...hanging)) as SQL,
				)
			}

			if (
				person &&
				name !== model.tenantTable &&
				owners.userIds.length > 0 &&
				privilegedTenantIds.length > 0
			) {
				parts.push(
					and(
						inArray(tenant, privilegedTenantIds),
						inArray(person, owners.userIds),
					) as SQL,
				)
			}

			// What a worker wrote in the platform about a person of the run (the
			// trail of whoever joined it) is unmarked, and its key would stop the
			// person's delete: the run's, unless it also names somebody else's row.
			const namingThePeople = foreignKeys
				.filter(
					(foreignKey) =>
						foreignKey.blocksDelete &&
						foreignKey.parentTable === model.userTable,
				)
				.map((foreignKey) => this.pointsAtTheRun(table, foreignKey, found))
				.filter((condition) => condition !== undefined)

			if (
				name !== model.tenantTable &&
				privilegedTenantIds.length > 0 &&
				namingThePeople.length > 0
			) {
				parts.push(
					and(
						inArray(tenant, privilegedTenantIds),
						or(...namingThePeople),
						...this.boundsOf(
							table,
							foreignKeys.filter(
								(foreignKey) => foreignKey.childColumn !== model.tenantColumn,
							),
							found,
							tables,
						),
					) as SQL,
				)
			}

			return parts.length > 0 ? (or(...parts) as SQL) : undefined
		}

		const parts: SQL[] = []

		for (const columnName of [
			model.userColumn,
			model.createdByColumn,
		]) {
			const column = columnOf(table, columnName)

			if (column && owners.userIds.length > 0) {
				parts.push(inArray(column, owners.userIds))
			}
		}

		const seededIds = owners.entries
			.filter((entry) => entry.table === name)
			.map((entry) => entry.id)

		if (primaryColumn && seededIds.length > 0) {
			parts.push(inArray(primaryColumn, seededIds))
		}

		for (const foreignKey of foreignKeys) {
			const ofTheRun = this.pointsAtTheRun(table, foreignKey, found)

			if (ofTheRun) {
				parts.push(ofTheRun)
			}
		}

		if (parts.length === 0) {
			return undefined
		}

		const owned = and(
			or(...parts),
			...this.boundsOf(table, foreignKeys, found, tables),
		) as SQL
		const mark = columnOf(table, model.testMarkerColumn)
		const hanging = foreignKeys
			.filter(
				(foreignKey) =>
					foreignKey.blocksDelete && foreignKey.parentTable !== model.userTable,
			)
			.map((foreignKey) => this.pointsAtTheRun(table, foreignKey, found))
			.filter((condition) => condition !== undefined)

		// A test row that ties a row of the run to another run's (its person's
		// gear at the run's school) stops the delete of either: it goes with the
		// first. Unmarked, it stays, and the purge fails on the key.
		return mark && hanging.length > 0
			? (or(owned, and(eq(mark, true), or(...hanging))) as SQL)
			: owned
	}

	/** Whether the key of a row points at a row of the run; undefined when the run has none there. */
	private pointsAtTheRun(
		table: PgTable,
		foreignKey: TestForeignKey,
		found: Map<string, Map<string, Set<string>>>,
	): SQL | undefined {
		const column = columnOf(table, foreignKey.childColumn)
		const values = found
			.get(foreignKey.parentTable)
			?.get(foreignKey.parentColumn)

		return column && values && values.size > 0
			? inArray(column, [
					...values,
				])
			: undefined
	}

	/**
	 * Never across a row of another tenant or another person: every key into a
	 * tenant table or the people points at the run's, or at nothing.
	 */
	private boundsOf(
		table: PgTable,
		foreignKeys: TestForeignKey[],
		found: Map<string, Map<string, Set<string>>>,
		tables: Record<string, PgTable>,
	): SQL[] {
		return foreignKeys
			.filter((foreignKey) => this.isScoped(foreignKey.parentTable, tables))
			.map((foreignKey) => {
				const column = columnOf(table, foreignKey.childColumn)
				const ofTheRun = this.pointsAtTheRun(table, foreignKey, found)

				if (!column) {
					return undefined
				}

				return ofTheRun ? or(isNull(column), ofTheRun) : isNull(column)
			})
			.filter((bound): bound is SQL => bound !== undefined)
	}

	/**
	 * The tenants of a privileged kind (`model.privilegedKinds`: the
	 * platform), where an operator of the run holds a membership; none when
	 * the tenant table has no kind column.
	 */
	private async privilegedTenantIds(
		tables: Record<string, PgTable>,
	): Promise<string[]> {
		const { model } = this.options
		const tenantTable = tables[model.tenantTable]
		const primaryKey = tenantTable ? primaryKeyOf(tenantTable) : undefined
		const key =
			tenantTable && primaryKey ? columnOf(tenantTable, primaryKey) : undefined
		const kind = tenantTable
			? columnOf(tenantTable, model.kindColumn)
			: undefined

		if (!tenantTable || !key || !kind || model.privilegedKinds.length === 0) {
			return []
		}

		const rows = (await this.database
			.select({
				id: key,
			})
			.from(tenantTable)
			.where(inArray(kind, model.privilegedKinds))) as {
			id: string
		}[]

		return rows.map((row) => String(row.id))
	}

	/** Whether a table's rows belong to a tenant or a person: the people, or a tenant column. */
	private isScoped(name: string, tables: Record<string, PgTable>): boolean {
		const { model } = this.options
		const table = tables[name]

		return (
			name === model.userTable ||
			(table !== undefined && columnOf(table, model.tenantColumn) !== undefined)
		)
	}

	private async read(
		table: PgTable,
		columns: Set<string>,
		condition: SQL,
	): Promise<Map<string, Set<string>>> {
		const selection = Object.fromEntries(
			[
				...columns,
			].flatMap((key) => {
				const column = columnOf(table, key)

				return column
					? [
							[
								key,
								column,
							],
						]
					: []
			}),
		)
		const rows = (await this.database
			.select(selection)
			.from(table)
			.where(condition)) as Record<string, unknown>[]
		const values = new Map<string, Set<string>>()

		for (const key of columns) {
			values.set(
				key,
				new Set(
					rows
						.map((row) => row[key])
						.filter((value) => value !== null && value !== undefined)
						.map(String),
				),
			)
		}

		return values
	}
}

/** The columns of each table some child points at: what the walk has to read. */
function referencedColumnsOf(
	foreignKeys: Map<string, TestForeignKey[]>,
): Map<string, Set<string>> {
	const referenced = new Map<string, Set<string>>()

	for (const keys of foreignKeys.values()) {
		for (const key of keys) {
			referenced.set(
				key.parentTable,
				new Set([
					...(referenced.get(key.parentTable) ?? []),
					key.parentColumn,
				]),
			)
		}
	}

	return referenced
}
