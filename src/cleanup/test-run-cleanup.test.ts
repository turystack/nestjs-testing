import { setTimeout } from 'node:timers/promises'

import type { ClockService } from '@turystack/nestjs-context'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ResolvedTestAudienceOptions } from '@/test-audience.types.js'

import type { TestResourceCleaners } from '@/cleaners/test-resource-cleaners.js'
import {
	isConcurrentWriteFailure,
	TestRunCleanup,
} from '@/cleanup/test-run-cleanup.js'
import type { TestRunPurge } from '@/cleanup/test-run-purge.js'
import type { TestRunLedger } from '@/ledger/test-run-ledger.js'
import type { TestTenants } from '@/tenant/test-tenants.js'

vi.mock('node:timers/promises', () => ({
	setTimeout: vi.fn(async () => undefined),
}))

/** What drizzle throws: the query failed, Postgres' error as its cause. */
function foreignKeyFailure(): Error {
	return new Error('Failed query: delete from "iam_user"', {
		cause: Object.assign(
			new Error(
				'update or delete on table "iam_user" violates foreign key constraint "audit_event_actor_user_fk"',
			),
			{
				code: '23503',
			},
		),
	})
}

function cleanupWith(purge: TestRunPurge['purge']) {
	const ledger = {
		entriesOf: vi.fn(async () => []),
		remove: vi.fn(async () => undefined),
	}
	const cleanup = new TestRunCleanup(
		{
			model: {
				tenantColumn: 'organization_id',
				tenantTable: 'iam_organization',
				userTable: 'iam_user',
			},
			stage: 'e2e',
			tables: {},
		} as unknown as ResolvedTestAudienceOptions,
		ledger as unknown as TestRunLedger,
		{
			purge,
		} as unknown as TestRunPurge,
		{
			foundedBy: vi.fn(async () => []),
			markedAsTest: vi.fn(async () => []),
			membersWithoutAddressOf: vi.fn(async () => []),
			usersOfRun: vi.fn(async () => [
				'usr_1',
			]),
		} as unknown as TestTenants,
		{
			prepare: vi.fn(async () => []),
			purge: vi.fn(async () => []),
		} as unknown as TestResourceCleaners,
		{} as ClockService,
	)

	return {
		cleanup,
		ledger,
	}
}

describe('the cleanup of a run', () => {
	beforeEach(() => {
		vi.mocked(setTimeout).mockClear()
	})

	it('reads a foreign key refusal and a deadlock down the causes, and nothing else as one', () => {
		expect(isConcurrentWriteFailure(foreignKeyFailure())).toBe(true)
		expect(
			isConcurrentWriteFailure(
				new Error('Failed query', {
					cause: Object.assign(new Error('deadlock detected'), {
						code: '40P01',
					}),
				}),
			),
		).toBe(true)
		expect(
			isConcurrentWriteFailure(
				Object.assign(new Error('unique'), {
					code: '23505',
				}),
			),
		).toBe(false)
		expect(isConcurrentWriteFailure(undefined)).toBe(false)
	})

	it('purges again when a worker wrote a row naming the run between finding its rows and removing them', async () => {
		const purge = vi
			.fn<TestRunPurge['purge']>()
			.mockRejectedValueOnce(foreignKeyFailure())
			.mockResolvedValueOnce({
				audit_event: 2,
				iam_user: 1,
			})
		const { cleanup, ledger } = cleanupWith(purge)

		await expect(cleanup.cleanup('e2e-run')).resolves.toMatchObject({
			ledger_removed: true,
			tables: {
				audit_event: 2,
				iam_user: 1,
			},
		})
		expect(purge).toHaveBeenCalledTimes(2)
		expect(ledger.remove).toHaveBeenCalledWith('e2e-run')
	})

	it('gives up after the twelfth refusal, each wait longer, the ledger kept', async () => {
		const purge = vi
			.fn<TestRunPurge['purge']>()
			.mockRejectedValue(foreignKeyFailure())
		const { cleanup, ledger } = cleanupWith(purge)

		await expect(cleanup.cleanup('e2e-run')).rejects.toThrow(/Failed query/u)
		expect(purge).toHaveBeenCalledTimes(12)
		expect(vi.mocked(setTimeout).mock.calls).toEqual(
			Array.from(
				{
					length: 11,
				},
				(_, index) => [
					(index + 1) * 250,
				],
			),
		)
		expect(ledger.remove).not.toHaveBeenCalled()
	})

	it('never tries again a failure no concurrent writer causes', async () => {
		const purge = vi
			.fn<TestRunPurge['purge']>()
			.mockRejectedValue(new Error('connection lost'))
		const { cleanup } = cleanupWith(purge)

		await expect(cleanup.cleanup('e2e-run')).rejects.toThrow('connection lost')
		expect(purge).toHaveBeenCalledOnce()
	})
})
