import { Injectable, Module } from '@nestjs/common'
import { DiscoveryModule } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { describe, expect, it } from 'vitest'

import type { TestResourceCleaner } from '@/test-audience.types.js'

import {
	RegisterTestResourceCleaner,
	TestResourceCleaners,
} from '@/cleaners/test-resource-cleaners.js'

@RegisterTestResourceCleaner()
@Injectable()
class PaymentsCleaner implements TestResourceCleaner {
	readonly provider = 'payments'
	readonly purged: string[] = []

	async purge(runId: string) {
		this.purged.push(runId)

		return {
			purged: 2,
		}
	}

	async sweep() {
		return {
			purged: 5,
		}
	}
}

@RegisterTestResourceCleaner()
@Injectable()
class BrokenCleaner implements TestResourceCleaner {
	readonly provider = 'broken'

	async purge(): Promise<{
		purged: number
	}> {
		throw new Error('provider unreachable')
	}

	async sweep(): Promise<{
		purged: number
	}> {
		throw new Error('provider unreachable')
	}
}

@Injectable()
class UnmarkedCleaner implements TestResourceCleaner {
	readonly provider = 'unmarked'

	async purge() {
		return {
			purged: 1,
		}
	}

	async sweep() {
		return {
			purged: 1,
		}
	}
}

@RegisterTestResourceCleaner()
@Injectable()
class LedgerCleaner implements TestResourceCleaner {
	readonly provider = 'ledger'
	readonly prepared: string[] = []
	private held: string[] = []

	async prepare(runId: string) {
		this.prepared.push(runId)
		this.held = [
			`${runId}:price_1`,
			`${runId}:price_2`,
		]
	}

	async purge() {
		const purged = this.held.length

		this.held = []

		return {
			purged,
		}
	}

	async sweep() {
		return {
			purged: 0,
		}
	}
}

@RegisterTestResourceCleaner()
@Injectable()
class UnpreparedCleaner implements TestResourceCleaner {
	readonly provider = 'unprepared'

	async prepare(): Promise<void> {
		throw new Error('rows unreadable')
	}

	async purge() {
		return {
			purged: 9,
		}
	}

	async sweep() {
		return {
			purged: 0,
		}
	}
}

/** A provider SDK that rejects with its answer, not with an `Error`. */
@RegisterTestResourceCleaner()
@Injectable()
class RejectingCleaner implements TestResourceCleaner {
	readonly provider = 'rejecting'

	purge(): Promise<{
		purged: number
	}> {
		return Promise.reject('429 too many requests')
	}

	async sweep() {
		return {
			purged: 0,
		}
	}
}

@RegisterTestResourceCleaner()
@Injectable()
class NotACleaner {}

/** Its instance is not an object at all. */
@RegisterTestResourceCleaner()
class AnswersNothing {
	constructor() {
		// biome-ignore lint/correctness/noConstructorReturn: a class whose instance is a function
		return (() => undefined) as never
	}
}

const PAYMENTS_PORT = Symbol('PAYMENTS_PORT')

async function cleanersWith(providers: unknown[]) {
	@Module({
		providers: providers as never[],
	})
	class DomainModule {}

	const moduleRef = await Test.createTestingModule({
		imports: [
			DiscoveryModule,
			DomainModule,
		],
		providers: [
			TestResourceCleaners,
		],
	}).compile()

	await moduleRef.init()

	return moduleRef
}

describe('TestResourceCleaners', () => {
	it('finds the cleaners a domain module registers, under any token, once each', async () => {
		const moduleRef = await cleanersWith([
			PaymentsCleaner,
			{
				provide: PAYMENTS_PORT,
				useExisting: PaymentsCleaner,
			},
			UnmarkedCleaner,
		])

		expect(moduleRef.get(TestResourceCleaners).providers()).toEqual([
			'payments',
		])
	})

	it('finds a cleaner registered as the adapter behind a port', async () => {
		const moduleRef = await cleanersWith([
			{
				provide: PAYMENTS_PORT,
				useClass: PaymentsCleaner,
			},
		])

		expect(moduleRef.get(TestResourceCleaners).providers()).toEqual([
			'payments',
		])
	})

	it('reports each provider, and a failure does not stop the others', async () => {
		const moduleRef = await cleanersWith([
			BrokenCleaner,
			PaymentsCleaner,
		])
		const cleaners = moduleRef.get(TestResourceCleaners)

		await expect(cleaners.purge('e2e-202611230907-1a2b3c4d')).resolves.toEqual([
			{
				error: 'provider unreachable',
				provider: 'broken',
				status: 'failed',
			},
			{
				provider: 'payments',
				purged: 2,
				status: 'purged',
			},
		])
		expect(moduleRef.get(PaymentsCleaner).purged).toEqual([
			'e2e-202611230907-1a2b3c4d',
		])
	})

	it('lets a cleaner read what the run wrote before the purge, and fails the purge of one whose preparation threw', async () => {
		const moduleRef = await cleanersWith([
			LedgerCleaner,
			UnpreparedCleaner,
			PaymentsCleaner,
		])
		const cleaners = moduleRef.get(TestResourceCleaners)

		await expect(
			cleaners.prepare('e2e-202611230907-1a2b3c4d'),
		).resolves.toEqual([
			{
				error: 'rows unreadable',
				provider: 'unprepared',
				status: 'failed',
			},
		])

		await expect(cleaners.purge('e2e-202611230907-1a2b3c4d')).resolves.toEqual([
			{
				provider: 'ledger',
				purged: 2,
				status: 'purged',
			},
			{
				error: 'rows unreadable',
				provider: 'unprepared',
				status: 'failed',
			},
			{
				provider: 'payments',
				purged: 2,
				status: 'purged',
			},
		])
		expect(moduleRef.get(LedgerCleaner).prepared).toEqual([
			'e2e-202611230907-1a2b3c4d',
		])
	})

	it('sweeps every provider with the cut', async () => {
		const moduleRef = await cleanersWith([
			PaymentsCleaner,
		])

		await expect(
			moduleRef.get(TestResourceCleaners).sweep(new Date()),
		).resolves.toEqual([
			{
				provider: 'payments',
				purged: 5,
				status: 'purged',
			},
		])
	})

	it('reports what a provider rejected with, even when it is not an error', async () => {
		const moduleRef = await cleanersWith([
			RejectingCleaner,
		])

		await expect(
			moduleRef.get(TestResourceCleaners).purge('e2e-202611230907-1a2b3c4d'),
		).resolves.toEqual([
			{
				error: '429 too many requests',
				provider: 'rejecting',
				status: 'failed',
			},
		])
	})

	it.each([
		NotACleaner,
		AnswersNothing,
	])('refuses, at boot, %o: registered, but not a cleaner', async (type) => {
		await expect(
			cleanersWith([
				type,
			]),
		).rejects.toThrow(
			`${type.name} is registered as a test resource cleaner but does not implement TestResourceCleaner`,
		)
	})
})
