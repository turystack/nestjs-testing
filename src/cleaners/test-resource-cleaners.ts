import {
	Inject,
	Injectable,
	type OnApplicationBootstrap,
	SetMetadata,
} from '@nestjs/common'
import { DiscoveryService } from '@nestjs/core'

import { TEST_RESOURCE_CLEANER_METADATA } from '@/test-audience.constants.js'
import type {
	TestProviderReport,
	TestResourceCleaner,
	TestResourcePurge,
} from '@/test-audience.types.js'

/**
 * Marks a provider as a `TestResourceCleaner`. The class stays a provider of
 * the domain module that owns the adapter — the test audience finds it there,
 * so registering a cleaner is one decorator and no wiring in the API.
 *
 * @example
 * ```ts
 * @RegisterTestResourceCleaner()
 * @Injectable()
 * export class StripeTestResourceCleaner implements TestResourceCleaner {
 *   readonly provider = 'stripe'
 *   async purge(runId: string) { … search metadata['e2e_run_id'] and cancel … }
 *   async sweep({ createdBefore }) { … }
 * }
 * ```
 */
export const RegisterTestResourceCleaner = () =>
	SetMetadata(TEST_RESOURCE_CLEANER_METADATA, true)

function isCleaner(instance: unknown): instance is TestResourceCleaner {
	if (typeof instance !== 'object' || instance === null) {
		return false
	}

	const candidate = instance as Partial<TestResourceCleaner>

	return (
		typeof candidate.provider === 'string' &&
		typeof candidate.purge === 'function' &&
		typeof candidate.sweep === 'function'
	)
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

/**
 * Every registered cleaner, called one by one. A provider that fails does not
 * stop the others: its failure is reported, and the caller keeps the ledger so
 * the next cleanup or the sweeper tries it again.
 */
@Injectable()
export class TestResourceCleaners implements OnApplicationBootstrap {
	private cleaners: TestResourceCleaner[] = []
	private readonly unprepared = new Map<TestResourceCleaner, unknown>()

	constructor(
		@Inject(DiscoveryService)
		private readonly discoveryService: DiscoveryService,
	) {}

	onApplicationBootstrap(): void {
		const found = new Set<TestResourceCleaner>()

		for (const wrapper of this.discoveryService.getProviders()) {
			const metatype = wrapper.metatype as object | undefined | null
			const marked =
				typeof metatype === 'function' &&
				Reflect.getMetadata(TEST_RESOURCE_CLEANER_METADATA, metatype) === true

			if (!marked) {
				continue
			}

			if (!isCleaner(wrapper.instance)) {
				throw new Error(
					`[TestAudience] ${
						(
							metatype as {
								name: string
							}
						).name
					} is registered as a test resource cleaner but does not implement TestResourceCleaner (provider, purge, sweep)`,
				)
			}

			found.add(wrapper.instance)
		}

		this.cleaners = [
			...found,
		]
	}

	/** The providers registered, by name. */
	providers(): string[] {
		return this.cleaners.map((cleaner) => cleaner.provider)
	}

	/**
	 * Lets each cleaner read what the run wrote before the database is
	 * purged (`TestResourceCleaner.prepare`). A cleaner whose preparation
	 * threw is reported failed by the `purge` that follows, with that error.
	 */
	async prepare(runId: string): Promise<TestProviderReport[]> {
		const failed: TestProviderReport[] = []

		for (const cleaner of this.cleaners) {
			try {
				await cleaner.prepare?.(runId)
				this.unprepared.delete(cleaner)
			} catch (error) {
				this.unprepared.set(cleaner, error)
				failed.push({
					error: messageOf(error),
					provider: cleaner.provider,
					status: 'failed',
				})
			}
		}

		return failed
	}

	purge(runId: string): Promise<TestProviderReport[]> {
		return this.each((cleaner) => {
			if (this.unprepared.has(cleaner)) {
				const error = this.unprepared.get(cleaner)

				this.unprepared.delete(cleaner)

				return Promise.reject(error)
			}

			return cleaner.purge(runId)
		})
	}

	sweep(createdBefore: Date): Promise<TestProviderReport[]> {
		return this.each((cleaner) =>
			cleaner.sweep({
				createdBefore,
			}),
		)
	}

	private async each(
		work: (cleaner: TestResourceCleaner) => Promise<TestResourcePurge>,
	): Promise<TestProviderReport[]> {
		const reports: TestProviderReport[] = []

		for (const cleaner of this.cleaners) {
			try {
				const { purged } = await work(cleaner)

				reports.push({
					provider: cleaner.provider,
					purged,
					status: 'purged',
				})
			} catch (error) {
				reports.push({
					error: messageOf(error),
					provider: cleaner.provider,
					status: 'failed',
				})
			}
		}

		return reports
	}
}
