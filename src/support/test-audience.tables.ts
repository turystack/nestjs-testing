import { getTableColumns } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import {
	getTableConfig,
	type PgColumn,
	type PgTable,
} from 'drizzle-orm/pg-core'

import {
	TEST_LEDGER_COLUMNS,
	TEST_LEDGER_TABLES,
} from '@/test-audience.schema.js'
import type {
	TestAudienceModel,
	TestReleasedWith,
} from '@/test-audience.types.js'

/** The engine client the audience writes with: on the transaction in flight. */
export type TestDatabase = NodePgDatabase<Record<string, never>>

/** A column of a materialized table, by its key — or undefined when it has none. */
export function columnOf(table: PgTable, name: string): PgColumn | undefined {
	return getTableColumns(table)[name]
}

/**
 * A value as JSON carried it, as its column takes it: an ISO string into a
 * timestamp column is a `Date` — JSON has no other way to say one.
 */
export function asColumnValue(
	table: PgTable,
	column: string,
	value: unknown,
): unknown {
	const isDateColumn = columnOf(table, column)?.dataType === 'date'

	return isDateColumn && typeof value === 'string' ? new Date(value) : value
}

/** A row as JSON carried it, each value as its column takes it. */
export function asColumnValues(
	table: PgTable,
	row: Record<string, unknown>,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(row).map(([column, value]) => [
			column,
			asColumnValue(table, column, value),
		]),
	)
}

/** A column the audience cannot work without: missing is a schema error, said at boot. */
export function requiredColumnOf(
	tables: Record<string, PgTable>,
	tableName: string,
	columnName: string,
): PgColumn {
	const table = tables[tableName]

	if (!table) {
		throw new Error(
			`[TestAudience] the schema has no table "${tableName}" — known tables: ${Object.keys(tables).join(', ')}`,
		)
	}

	const column = columnOf(table, columnName)

	if (!column) {
		throw new Error(
			`[TestAudience] the table "${tableName}" has no column "${columnName}"`,
		)
	}

	return column
}

/**
 * The key of the table's single-column primary key, or undefined for a table
 * keyed by several columns (a join table): such a table is reached by its
 * owner and foreign-key columns, never by its own id.
 */
export function primaryKeyOf(table: PgTable): string | undefined {
	const columns = Object.entries(getTableColumns(table))
	const primary = columns.filter(([, column]) => column.primary)

	if (primary.length === 1) {
		return primary[0]?.[0]
	}

	return undefined
}

/**
 * The key a column is declared under in its table — the name a row is written
 * with. Matched by the database name: a foreign key's reference can hold a
 * column object other than the one the table exposes.
 */
export function keyOfColumn(table: PgTable, column: PgColumn): string {
	const found = Object.entries(getTableColumns(table)).find(
		([, candidate]) => candidate === column || candidate.name === column.name,
	)

	if (!found) {
		throw new Error(
			`[TestAudience] the column "${column.name}" does not belong to "${getTableConfig(table).name}"`,
		)
	}

	return found[0]
}

/** The product's tables: every table but the ledger's own. */
export function productTablesOf(
	tables: Record<string, PgTable>,
): Record<string, PgTable> {
	const ledger = new Set<string>(TEST_LEDGER_TABLES)

	return Object.fromEntries(
		Object.entries(tables).filter(([name]) => !ledger.has(name)),
	)
}

/**
 * Refuses, at boot, a schema without the ledger or with an old shape of it:
 * the module would otherwise start, and the first run would fail on a table
 * or a column nobody migrated.
 */
export function assertLedgerTables(tables: Record<string, PgTable>): void {
	for (const name of TEST_LEDGER_TABLES) {
		if (!tables[name]) {
			throw new Error(
				`[TestAudience] the schema has no "${name}" table — spread testAudienceTables(schema) into defineDatabaseSchema and generate the migration`,
			)
		}

		for (const column of TEST_LEDGER_COLUMNS[name]) {
			requiredColumnOf(tables, name, column)
		}
	}
}

/** A single-column foreign key between two of the given tables, by its keys. */
export type TestForeignKey = {
	childColumn: string
	parentTable: string
	parentColumn: string
	/** Whether the key stops its parent's delete (`restrict` or `no action`). */
	blocksDelete: boolean
}

/** Single-column foreign keys between the given tables, by child table. */
export function foreignKeysOf(
	tables: Record<string, PgTable>,
): Map<string, TestForeignKey[]> {
	const names = new Map<PgTable, string>(
		Object.entries(tables).map(([name, table]) => [
			table,
			name,
		]),
	)
	const keys = new Map<string, TestForeignKey[]>()

	for (const [name, table] of Object.entries(tables)) {
		for (const foreignKey of getTableConfig(table).foreignKeys) {
			const reference = foreignKey.reference()
			const parentTable = names.get(reference.foreignTable)
			const [childColumn] = reference.columns
			const [parentColumn] = reference.foreignColumns
			const singleColumn = reference.columns.length === 1

			if (!parentTable || !childColumn || !parentColumn || !singleColumn) {
				continue
			}

			const parent = tables[parentTable] as PgTable

			keys.set(name, [
				...(keys.get(name) ?? []),
				{
					blocksDelete:
						foreignKey.onDelete === undefined ||
						foreignKey.onDelete === 'restrict' ||
						foreignKey.onDelete === 'no action',
					childColumn: keyOfColumn(table, childColumn),
					parentColumn: keyOfColumn(parent, parentColumn),
					parentTable,
				},
			])
		}
	}

	return keys
}

/**
 * The optional foreign keys to a person a purge clears in each table's test
 * rows: they would stop the person's delete, and are not the person column.
 */
export function releasedForeignKeysOf(
	tables: Record<string, PgTable>,
	model: TestAudienceModel,
): Map<string, TestForeignKey[]> {
	const released = new Map<string, TestForeignKey[]>()

	for (const [name, keys] of foreignKeysOf(tables)) {
		const table = tables[name]

		if (
			!table ||
			name === model.userTable ||
			!columnOf(table, model.testMarkerColumn)
		) {
			continue
		}

		const optional = keys.filter(
			(foreignKey) =>
				foreignKey.parentTable === model.userTable &&
				foreignKey.blocksDelete &&
				foreignKey.childColumn !== model.userColumn &&
				columnOf(table, foreignKey.childColumn)?.notNull === false,
		)

		if (optional.length > 0) {
			released.set(name, optional)
		}
	}

	return released
}

/**
 * Refuses, at boot, a `releasedWith` the purge could not honor: it would
 * otherwise be ignored, or fail in the middle of a cleanup.
 */
export function assertReleasedWith(
	tables: Record<string, PgTable>,
	model: TestAudienceModel,
	releasedWith: TestReleasedWith,
): void {
	const released = releasedForeignKeysOf(productTablesOf(tables), model)

	for (const [tableName, keys] of Object.entries(releasedWith)) {
		for (const [keyColumn, companions] of Object.entries(keys)) {
			requiredColumnOf(tables, tableName, keyColumn)

			const isReleased = released
				.get(tableName)
				?.some((foreignKey) => foreignKey.childColumn === keyColumn)

			if (!isReleased) {
				throw new Error(
					`[TestAudience] releasedWith names "${tableName}.${keyColumn}", which the purge never clears — only an optional foreign key to "${model.userTable}" that stops its delete, other than "${model.userColumn}", in a table with "${model.testMarkerColumn}"`,
				)
			}

			for (const companion of companions) {
				const column = requiredColumnOf(tables, tableName, companion)

				if (column.notNull || companion === model.tenantColumn) {
					throw new Error(
						`[TestAudience] releasedWith cannot clear "${tableName}.${companion}" with "${keyColumn}": it is ${column.notNull ? 'not null' : 'the tenant column'}`,
					)
				}
			}
		}
	}
}

/**
 * A value matched literally inside a `like` pattern: `%`, `_` and the escape
 * character itself lose their meaning (`like … escape '\\'`).
 */
export function escapeLikePattern(value: string): string {
	return value.replace(/[\\%_]/gu, (character) => `\\${character}`)
}
