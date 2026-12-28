import { randomBytes } from 'node:crypto'

import { Inject, Injectable } from '@nestjs/common'
import { ClockService } from '@turystack/nestjs-context'
import { DatabaseService, generateId } from '@turystack/nestjs-database'
import { and, count, eq, inArray, lt } from 'drizzle-orm'
import type { PgTable } from 'drizzle-orm/pg-core'

import { TEST_AUDIENCE_OPTIONS } from '@/test-audience.constants.js'
import { TEST_RUN_ENTRY_ID_PREFIX } from '@/test-audience.schema.js'
import type {
	ResolvedTestAudienceOptions,
	TestRunEntry,
	TestRunEntrySource,
	TestRunRecordedEntry,
} from '@/test-audience.types.js'

import {
	requiredColumnOf,
	type TestDatabase,
} from '@/support/test-audience.tables.js'

/** A run as the ledger keeps it. */
export type TestRun = {
	run_id: string
	created_at: Date
}

/**
 * The sources a run's ownership is read from: what the audience itself wrote.
 * A tracked entry never makes a tenant the run's.
 */
const OWNING_SOURCES: TestRunEntrySource[] = [
	'seed',
	'tenant',
]

/** Of a person, the operator factory's too: the audience made whoever these name. */
const PEOPLE_SOURCES: TestRunEntrySource[] = [
	...OWNING_SOURCES,
	'operator',
]

/** How many ids `open` draws to find one with a phone range of its own. */
const RUN_ID_DRAWS = 200

/** Where a frozen row is noted: apart from the table's own entries, so the cleanup never reads it. */
export function frozenTableOf(table: string): string {
	return `frozen:${table}`
}

const pad = (value: number) => String(value).padStart(2, '0')

/** `e2e-<yyyymmddhhmm>-<random>`: sortable by when it opened, readable in a slug. */
export function newRunId(now: Date): string {
	const stamp = [
		now.getUTCFullYear(),
		pad(now.getUTCMonth() + 1),
		pad(now.getUTCDate()),
		pad(now.getUTCHours()),
		pad(now.getUTCMinutes()),
	].join('')
	const random = randomBytes(4).toString('hex')

	return `e2e-${stamp}-${random}`
}

/**
 * The ledger: which runs exist, and which rows each run is answerable for.
 *
 * It reads and writes `test_run` and `test_run_entry` through the engine
 * client, on the transaction in flight — the cleanup removes the product's
 * rows and the run's entries in one.
 */
@Injectable()
export class TestRunLedger {
	private readonly runTable: PgTable
	private readonly entryTable: PgTable

	constructor(
		@Inject(TEST_AUDIENCE_OPTIONS)
		private readonly options: ResolvedTestAudienceOptions,
		@Inject(DatabaseService)
		private readonly databaseService: DatabaseService,
		@Inject(ClockService)
		private readonly clockService: ClockService,
	) {
		this.runTable = options.tables.test_run as PgTable
		this.entryTable = options.tables.test_run_entry as PgTable
	}

	private get database(): TestDatabase {
		return this.databaseService.raw as unknown as TestDatabase
	}

	private column(table: 'test_run' | 'test_run_entry', name: string) {
		return requiredColumnOf(this.options.tables, table, name)
	}

	/** Opens a run under the first id `isFree` accepts, or the last one drawn when none is. */
	async open(isFree: (runId: string) => boolean): Promise<TestRun> {
		const now = this.clockService.now()
		const drawnIds = Array.from(
			{
				length: RUN_ID_DRAWS,
			},
			() => newRunId(now),
		)
		const run = {
			created_at: now,
			run_id: drawnIds.find(isFree) ?? (drawnIds.at(-1) as string),
		}

		await this.database.insert(this.runTable).values({
			created_at: run.created_at,
			last_activity_at: run.created_at,
			test_run_id: run.run_id,
		})

		return run
	}

	async find(runId: string): Promise<TestRun | undefined> {
		const [row] = await this.database
			.select({
				created_at: this.column('test_run', 'created_at'),
				run_id: this.column('test_run', 'test_run_id'),
			})
			.from(this.runTable)
			.where(eq(this.column('test_run', 'test_run_id'), runId))

		return row as TestRun | undefined
	}

	/** How many rows the run is answerable for, by table. */
	async countByTable(runId: string): Promise<Record<string, number>> {
		const tableName = this.column('test_run_entry', 'table_name')
		const rows = await this.database
			.select({
				rows: count(),
				table: tableName,
			})
			.from(this.entryTable)
			.where(eq(this.column('test_run_entry', 'test_run_id'), runId))
			.groupBy(tableName)

		return Object.fromEntries(
			(
				rows as {
					rows: number
					table: string
				}[]
			).map((row) => [
				row.table,
				Number(row.rows),
			]),
		)
	}

	/**
	 * Records rows the run is answerable for, and marks the run active: the
	 * sweeper leaves a run that wrote within its cut. Recording one twice is
	 * not an error.
	 */
	async record(
		runId: string,
		entries: TestRunEntry[],
		source: TestRunEntrySource,
	): Promise<void> {
		await this.touch(runId)

		if (entries.length === 0) {
			return
		}

		await this.database
			.insert(this.entryTable)
			.values(
				// A raw insert, not a repository's: it makes the table's own id.
				entries.map((entry) => ({
					row_key: entry.id,
					source,
					table_name: entry.table,
					test_run_entry_id: generateId(TEST_RUN_ENTRY_ID_PREFIX),
					test_run_id: runId,
				})),
			)
			.onConflictDoNothing()
	}

	async entriesOf(runId: string): Promise<TestRunRecordedEntry[]> {
		const rows = await this.database
			.select({
				id: this.column('test_run_entry', 'row_key'),
				source: this.column('test_run_entry', 'source'),
				table: this.column('test_run_entry', 'table_name'),
			})
			.from(this.entryTable)
			.where(eq(this.column('test_run_entry', 'test_run_id'), runId))

		return rows as TestRunRecordedEntry[]
	}

	/**
	 * The rows the audience itself recorded for a run in one table — by the
	 * seed or the tenant factory, never by a test's tracking.
	 */
	ownedIdsOf(runId: string, table: string): Promise<string[]> {
		return this.idsRecordedBy(runId, table, OWNING_SOURCES)
	}

	/** The people the audience made for a run: its seed, its tenant factory, its operator factory. */
	peopleOf(runId: string): Promise<string[]> {
		return this.idsRecordedBy(
			runId,
			this.options.model.userTable,
			PEOPLE_SOURCES,
		)
	}

	private async idsRecordedBy(
		runId: string,
		table: string,
		sources: TestRunEntrySource[],
	): Promise<string[]> {
		const rows = await this.database
			.select({
				id: this.column('test_run_entry', 'row_key'),
			})
			.from(this.entryTable)
			.where(
				and(
					eq(this.column('test_run_entry', 'test_run_id'), runId),
					eq(this.column('test_run_entry', 'table_name'), table),
					inArray(this.column('test_run_entry', 'source'), sources),
				),
			)

		return (
			rows as {
				id: string
			}[]
		).map((row) => row.id)
	}

	/** Marks the run active now: every ledger, seed and tenant call does. */
	async touch(runId: string): Promise<void> {
		await this.database
			.update(this.runTable)
			.set({
				last_activity_at: this.clockService.now(),
			})
			.where(eq(this.column('test_run', 'test_run_id'), runId))
	}

	/** Every run whose last activity is before the cut — the sweeper's list. */
	async idleSince(cut: Date): Promise<string[]> {
		const rows = await this.database
			.select({
				run_id: this.column('test_run', 'test_run_id'),
			})
			.from(this.runTable)
			.where(lt(this.column('test_run', 'last_activity_at'), cut))

		return (
			rows as {
				run_id: string
			}[]
		).map((row) => row.run_id)
	}

	/** Every run that still exists. */
	async runIds(): Promise<string[]> {
		const rows = (await this.database
			.select({
				run_id: this.column('test_run', 'test_run_id'),
			})
			.from(this.runTable)) as {
			run_id: string
		}[]

		return rows.map((row) => row.run_id)
	}

	/** Of the given run ids, the runs that still exist. */
	async existing(runIds: string[]): Promise<string[]> {
		if (runIds.length === 0) {
			return []
		}

		const rows = await this.database
			.select({
				run_id: this.column('test_run', 'test_run_id'),
			})
			.from(this.runTable)
			.where(inArray(this.column('test_run', 'test_run_id'), runIds))

		return (
			rows as {
				run_id: string
			}[]
		).map((row) => row.run_id)
	}

	/** Every row id any run still records in a table. */
	async recordedIn(table: string): Promise<string[]> {
		const rows = await this.database
			.select({
				id: this.column('test_run_entry', 'row_key'),
			})
			.from(this.entryTable)
			.where(eq(this.column('test_run_entry', 'table_name'), table))

		return (
			rows as {
				id: string
			}[]
		).map((row) => row.id)
	}

	/** The run whose audience recorded a row — seed or tenant factory — if any still does. */
	async runRecording(table: string, id: string): Promise<string | undefined> {
		const [row] = (await this.database
			.select({
				run_id: this.column('test_run_entry', 'test_run_id'),
			})
			.from(this.entryTable)
			.where(
				and(
					eq(this.column('test_run_entry', 'table_name'), table),
					eq(this.column('test_run_entry', 'row_key'), id),
					inArray(this.column('test_run_entry', 'source'), OWNING_SOURCES),
				),
			)
			.limit(1)) as {
			run_id: string
		}[]

		return row?.run_id
	}

	/**
	 * Freezes rows of the run: a shared scenario's tenants and people, read by
	 * many files, which no write of the run may change. Kept as entries of
	 * their own (`frozen:<table>`), which the cleanup never reads — the rows
	 * themselves are already the run's, recorded by the tenant factory.
	 */
	async freeze(runId: string, entries: TestRunEntry[]): Promise<void> {
		await this.record(
			runId,
			entries.map((entry) => ({
				id: entry.id,
				table: frozenTableOf(entry.table),
			})),
			'frozen',
		)
	}

	/** Of these rows of one table, the ones the run froze. */
	async frozenOf(
		runId: string,
		table: string,
		ids: string[],
	): Promise<string[]> {
		const wanted = [
			...new Set(ids.filter((id) => id !== '')),
		]

		if (wanted.length === 0) {
			return []
		}

		const rows = (await this.database
			.select({
				id: this.column('test_run_entry', 'row_key'),
			})
			.from(this.entryTable)
			.where(
				and(
					eq(this.column('test_run_entry', 'test_run_id'), runId),
					eq(this.column('test_run_entry', 'table_name'), frozenTableOf(table)),
					inArray(this.column('test_run_entry', 'row_key'), wanted),
				),
			)) as {
			id: string
		}[]

		return rows.map((row) => row.id)
	}

	/** Removes the run and its entries. Removing a run that is gone is not an error. */
	async remove(runId: string): Promise<void> {
		await this.database
			.delete(this.entryTable)
			.where(eq(this.column('test_run_entry', 'test_run_id'), runId))
		await this.database
			.delete(this.runTable)
			.where(eq(this.column('test_run', 'test_run_id'), runId))
	}
}
