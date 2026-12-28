import {
	createSchemaBuilder,
	materializeSchema,
} from '@turystack/nestjs-database/postgresql'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'

import {
	TEST_RUN_ENTRY_ID_PREFIX,
	testAudienceTables,
} from '@/test-audience.schema.js'

const columnOf = (table: Parameters<typeof getTableConfig>[0], name: string) =>
	getTableConfig(table).columns.find((column) => column.name === name)

describe('testAudienceTables', () => {
	it('keys an entry by the prefix nestjs-database reserves for it, and a run by its slug', () => {
		const tables = materializeSchema(testAudienceTables(createSchemaBuilder()))
		const entryId = columnOf(tables.test_run_entry, 'test_run_entry_id')
		const runId = columnOf(tables.test_run, 'test_run_id')

		expect(TEST_RUN_ENTRY_ID_PREFIX).toBe('tre')
		expect(entryId?.primary).toBe(true)
		expect(entryId?.getSQLType()).toBe('text COLLATE "C"')
		// the run's key stays natural text, written by the ledger
		expect(runId?.primary).toBe(true)
		expect(runId?.getSQLType()).toBe('text')
	})

	it('keeps its prefix to itself: a project table claiming tre is refused', () => {
		const builder = createSchemaBuilder()

		expect(() =>
			materializeSchema({
				...testAudienceTables(builder),
				treaty: builder.table({
					treaty_id: builder.id(TEST_RUN_ENTRY_ID_PREFIX),
				}),
			}),
		).toThrow(/reserved for "test_run_entry" of @turystack\/nestjs-testing/u)
	})
})
