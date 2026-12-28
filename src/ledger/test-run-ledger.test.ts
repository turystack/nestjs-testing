import type { ClockService } from '@turystack/nestjs-context'
import type { DatabaseService } from '@turystack/nestjs-database'
import {
	createSchemaBuilder,
	materializeSchema,
} from '@turystack/nestjs-database/postgresql'
import { describe, expect, it } from 'vitest'

import { testAudienceTables } from '@/test-audience.schema.js'
import type { ResolvedTestAudienceOptions } from '@/test-audience.types.js'

import { newRunId, TestRunLedger } from '@/ledger/test-run-ledger.js'

describe('newRunId', () => {
	it('stamps the minute the run opened, in UTC, and a random suffix', () => {
		const runId = newRunId(new Date('2026-11-23T09:07:45.000Z'))

		expect(runId).toMatch(/^e2e-202611230907-[a-f0-9]{8}$/u)
	})

	it('never repeats within the same minute', () => {
		const now = new Date('2026-11-23T09:07:45.000Z')

		expect(newRunId(now)).not.toBe(newRunId(now))
	})
})

describe('TestRunLedger.record', () => {
	it("writes each entry under the table's own prefixed id, made by the ledger", async () => {
		const tables = materializeSchema(testAudienceTables(createSchemaBuilder()))
		const inserted: Record<string, unknown>[][] = []
		const raw = {
			insert: () => ({
				values: (rows: Record<string, unknown> | Record<string, unknown>[]) => {
					const list = Array.isArray(rows)
						? rows
						: [
								rows,
							]
					inserted.push(list)

					return {
						onConflictDoNothing: async () => undefined,
					}
				},
			}),
			update: () => ({
				set: () => ({
					where: async () => undefined,
				}),
			}),
		}
		const ledger = new TestRunLedger(
			{
				tables,
			} as unknown as ResolvedTestAudienceOptions,
			{
				raw,
			} as unknown as DatabaseService,
			{
				now: () => new Date('2026-11-23T09:07:45.000Z'),
			} as unknown as ClockService,
		)

		await ledger.record(
			'e2e-202611230907-0a1b2c3d',
			[
				{
					id: 'org_00VdE0G3f7Yzw6kp2G4xX0k4',
					table: 'organization',
				},
				{
					id: 'usr_00VdE0G3dfqGMeKg0JaM0PDl',
					table: 'user',
				},
			],
			'tenant',
		)

		const entries = inserted.at(-1) ?? []
		expect(entries).toHaveLength(2)
		for (const entry of entries) {
			expect(entry.test_run_entry_id).toMatch(/^tre_[0-9A-Za-z]{24}$/u)
			expect(entry.test_run_id).toBe('e2e-202611230907-0a1b2c3d')
		}
		expect(entries[0]?.test_run_entry_id).not.toBe(
			entries[1]?.test_run_entry_id,
		)
	})
})

describe('TestRunLedger', () => {
	/** A ledger over a database that keeps what it was asked to write. */
	function ledgerOver() {
		const inserted: unknown[] = []
		const updated: unknown[] = []
		const ledger = new TestRunLedger(
			{
				tables: materializeSchema(testAudienceTables(createSchemaBuilder())),
			} as unknown as ResolvedTestAudienceOptions,
			{
				raw: {
					insert: () => ({
						values: async (row: unknown) => {
							inserted.push(row)
						},
					}),
					update: () => ({
						set: (row: unknown) => ({
							where: async () => {
								updated.push(row)
							},
						}),
					}),
				},
			} as unknown as DatabaseService,
			{
				now: () => new Date('2026-11-23T09:07:45.000Z'),
			} as unknown as ClockService,
		)

		return {
			inserted,
			ledger,
			updated,
		}
	}

	it('opens the run under the first id that is free, and under the last one drawn when none is', async () => {
		const { inserted, ledger } = ledgerOver()
		const refused: string[] = []
		const free = await ledger.open((runId) => {
			refused.push(runId)

			return refused.length === 3
		})

		expect(free.run_id).toBe(refused[2])

		const drawn: string[] = []
		const last = await ledger.open((runId) => {
			drawn.push(runId)

			return false
		})

		expect(last.run_id).toBe(drawn.at(-1))
		expect(inserted).toEqual([
			expect.objectContaining({
				test_run_id: free.run_id,
			}),
			expect.objectContaining({
				test_run_id: last.run_id,
			}),
		])
	})

	it('marks the run active when it records nothing, writing no entry', async () => {
		const { inserted, ledger, updated } = ledgerOver()

		await ledger.record('e2e-202611230907-0a1b2c3d', [], 'track')

		expect(updated).toEqual([
			{
				last_activity_at: new Date('2026-11-23T09:07:45.000Z'),
			},
		])
		expect(inserted).toEqual([])
	})

	it('answers no frozen row for no id, asking the database nothing', async () => {
		await expect(
			ledgerOver().ledger.frozenOf(
				'e2e-202611230907-0a1b2c3d',
				'organization',
				[
					'',
				],
			),
		).resolves.toEqual([])
	})
})
