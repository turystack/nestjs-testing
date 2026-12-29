import { setTimeout } from 'node:timers/promises'

import { Inject, Injectable, Logger } from '@nestjs/common'
import { ClockService } from '@turystack/nestjs-context'

import {
	MINIMUM_SWEEP_IDLE_HOURS,
	PRODUCTION_STAGE,
	TEST_AUDIENCE_OPTIONS,
} from '@/test-audience.constants.js'
import { TestSweepIncompleteException } from '@/test-audience.exceptions.js'
import type {
	ResolvedTestAudienceOptions,
	TestProviderReport,
	TestRunCleanupReport,
	TestSweepReport,
} from '@/test-audience.types.js'

import { TestResourceCleaners } from '@/cleaners/test-resource-cleaners.js'
import { TestRunPurge } from '@/cleanup/test-run-purge.js'
import { TestRunLedger } from '@/ledger/test-run-ledger.js'
import { columnOf, productTablesOf } from '@/support/test-audience.tables.js'
import { TestTenants } from '@/tenant/test-tenants.js'

const HOUR_IN_MILLISECONDS = 60 * 60 * 1000
/** How many times a cleanup purges when a concurrent writer breaks a foreign key: with the waits, about 16 seconds for a queue that is behind. */
const PURGE_ATTEMPTS = 12
/** How long a purge waits for that writer before each new attempt, times the attempt. */
const PURGE_WAIT_MILLISECONDS = 250
/** What a concurrent writer makes a purge fail on: a foreign key, a deadlock. */
const CONCURRENT_WRITE_CODES = [
	'23503',
	'40P01',
]

/** A concurrent writer broke the purge, anywhere down the error's causes. */
export function isConcurrentWriteFailure(error: unknown): boolean {
	for (
		let current: unknown = error, depth = 0;
		current !== null && typeof current === 'object' && depth < 5;
		current = (
			current as {
				cause?: unknown
			}
		).cause,
			depth += 1
	) {
		const { code } = current as {
			code?: unknown
		}

		if (typeof code === 'string' && CONCURRENT_WRITE_CODES.includes(code)) {
			return true
		}
	}

	return false
}

/**
 * The cleanup of a run, and the sweeper that runs it for the runs that died.
 *
 * In order, each step idempotent:
 *
 * 1. read what the run owns, proven again, whatever the ledger says: its
 *    tenants that are marked as test, the people at its own address or phone, the
 *    tenants the product created for those people and nobody else, and —
 *    outside `prd` — the rows its seed wrote in tables no tenant owns. A
 *    ledger entry that names anything else is refused, never purged;
 * 2. purge the database down the relations, in one transaction, never across
 *    a row of another tenant (`TestRunPurge`);
 * 3. call every provider cleaner;
 * 4. remove the ledger — last, and only when every provider succeeded, so a
 *    failure leaves the run for the next cleanup or the sweeper.
 */
@Injectable()
export class TestRunCleanup {
	private readonly logger = new Logger('TestAudience')

	constructor(
		@Inject(TEST_AUDIENCE_OPTIONS)
		private readonly options: ResolvedTestAudienceOptions,
		@Inject(TestRunLedger)
		private readonly testRunLedger: TestRunLedger,
		@Inject(TestRunPurge)
		private readonly testRunPurge: TestRunPurge,
		@Inject(TestTenants)
		private readonly testTenants: TestTenants,
		@Inject(TestResourceCleaners)
		private readonly testResourceCleaners: TestResourceCleaners,
		@Inject(ClockService)
		private readonly clockService: ClockService,
	) {}

	async cleanup(runId: string): Promise<TestRunCleanupReport> {
		const { model, stage } = this.options
		const entries = await this.testRunLedger.entriesOf(runId)
		const recordedOrganizationIds = entries
			.filter((entry) => entry.table === model.tenantTable)
			.map((entry) => entry.id)
		const organizationIds = await this.testTenants.markedAsTest(
			entries
				.filter(
					(entry) =>
						entry.table === model.tenantTable && entry.source !== 'track',
				)
				.map((entry) => entry.id),
		)
		const refusedOrganizationIds = recordedOrganizationIds.filter(
			(id) => !organizationIds.includes(id),
		)
		const tables = productTablesOf(this.options.tables)
		const seededWithoutTenant =
			stage === PRODUCTION_STAGE
				? []
				: entries.filter((entry) => {
						const table = tables[entry.table]

						return (
							entry.source === 'seed' &&
							table !== undefined &&
							entry.table !== model.userTable &&
							entry.table !== model.tenantTable &&
							columnOf(table, model.tenantColumn) === undefined
						)
					})
		// And whoever signed up by phone alone into a tenant of the run.
		const people = await this.testTenants.usersOfRun(runId)
		const runOrganizationIds = [
			...new Set([
				...organizationIds,
				...(await this.testTenants.foundedBy(people)),
			]),
		]
		const userIds = [
			...new Set([
				...people,
				...(await this.testTenants.membersWithoutAddressOf(runOrganizationIds)),
			]),
		]
		// Before the rows go: a cleaner finds the run's objects by the ids they
		// hold. One that fails stops the cleanup before anything is removed, the
		// ledger with it, so the next cleanup (or the sweeper) reads them again.
		const unprepared = await this.testResourceCleaners.prepare(runId)

		if (unprepared.length > 0) {
			return {
				ledger_removed: false,
				providers: unprepared,
				refused_organization_ids: refusedOrganizationIds,
				run_id: runId,
				tables: {},
			}
		}

		const tablesRemoved = await this.purgeSettled({
			entries: seededWithoutTenant.map(({ id, table }) => ({
				id,
				table,
			})),
			organizationIds: runOrganizationIds,
			userIds,
		})
		const providers = await this.testResourceCleaners.purge(runId)
		const everyProviderPurged = providers.every(
			(provider) => provider.status === 'purged',
		)

		if (everyProviderPurged) {
			await this.testRunLedger.remove(runId)
		}

		return {
			ledger_removed: everyProviderPurged,
			providers,
			refused_organization_ids: refusedOrganizationIds,
			run_id: runId,
			tables: tablesRemoved,
		}
	}

	/**
	 * The purge, tried again when a row arrived between finding the run's rows
	 * and removing them: a worker reacting to the run's last events (the
	 * trail recording a sign-in) inserts a row that names a person or an
	 * organization the purge is removing, and the delete of that parent fails
	 * on the foreign key (`23503`), or the two lock each other out (`40P01`).
	 * The failed attempt rolled back whole; the next one, after a wait the
	 * worker finishes in, finds the new row with the rest. Any other failure,
	 * or the same one past the last attempt, is thrown.
	 */
	private async purgeSettled(
		owners: Parameters<TestRunPurge['purge']>[0],
	): Promise<Record<string, number>> {
		for (let attempt = 1; ; attempt += 1) {
			try {
				return await this.testRunPurge.purge(owners)
			} catch (error) {
				if (attempt >= PURGE_ATTEMPTS || !isConcurrentWriteFailure(error)) {
					throw error
				}

				this.logger.warn(
					`a row arrived while the run's rows were removed; purging again (${attempt + 1}/${PURGE_ATTEMPTS})`,
				)
				await setTimeout(attempt * PURGE_WAIT_MILLISECONDS)
			}
		}
	}

	/**
	 * Cleans every run idle since before the cut, the test tenants no ledger
	 * names any more and the people of runs that no longer exist, and every
	 * provider's marked objects older than the cut. The cut is 24 hours at
	 * least: a shorter one could clean a suite that is still running.
	 *
	 * A failure stops nothing else. A run whose cleanup throws is logged and
	 * named in `failed_run_ids` — its purge rolled back, its ledger kept, so
	 * the next sweep tries it again; orphans whose purge throws are logged and
	 * answer `orphans_purged: false`. When anything is left behind the sweep
	 * still runs to the end, then throws `TestSweepIncompleteException` (`500
	 * testing.sweep_incomplete`) carrying the whole report.
	 */
	async sweep(
		olderThanHours = MINIMUM_SWEEP_IDLE_HOURS,
	): Promise<TestSweepReport> {
		if (olderThanHours < MINIMUM_SWEEP_IDLE_HOURS) {
			throw new RangeError(
				`[TestAudience] the sweeper takes runs idle for ${MINIMUM_SWEEP_IDLE_HOURS} hours at least, not ${olderThanHours}`,
			)
		}

		const cut = new Date(
			this.clockService.now().getTime() - olderThanHours * HOUR_IN_MILLISECONDS,
		)
		const runs: TestRunCleanupReport[] = []
		const failedRunIds: string[] = []

		for (const runId of await this.testRunLedger.idleSince(cut)) {
			try {
				runs.push(await this.cleanup(runId))
			} catch (error) {
				failedRunIds.push(runId)
				this.logger.error(
					`the sweep could not clean run ${runId}; its ledger stays for the next sweep`,
					stackOf(error),
				)
			}
		}

		const orphanOrganizations = await this.testTenants.orphansCreatedBefore(cut)
		const orphanUsers = await this.testTenants.orphanUsersCreatedBefore(cut)
		const orphansPurged = await this.purgeOrphans(
			orphanOrganizations,
			orphanUsers,
		)

		const report: TestSweepReport = {
			created_before: cut.toISOString(),
			failed_run_ids: failedRunIds,
			orphan_organizations: orphanOrganizations.length,
			orphan_users: orphanUsers.length,
			orphans_purged: orphansPurged,
			providers: await this.testResourceCleaners.sweep(cut),
			runs,
		}

		if (!isSweepComplete(report)) {
			throw new TestSweepIncompleteException(report)
		}

		return report
	}

	/** Purges the orphans, and answers whether they are gone. */
	private async purgeOrphans(
		organizationIds: string[],
		userIds: string[],
	): Promise<boolean> {
		if (organizationIds.length === 0 && userIds.length === 0) {
			return true
		}

		try {
			const orphanOrganizationIds = [
				...new Set([
					...organizationIds,
					...(await this.testTenants.foundedBy(userIds)),
				]),
			]

			await this.testRunPurge.purge({
				entries: [],
				organizationIds: orphanOrganizationIds,
				userIds: [
					...new Set([
						...userIds,
						...(await this.testTenants.membersWithoutAddressOf(
							orphanOrganizationIds,
						)),
					]),
				],
			})

			return true
		} catch (error) {
			this.logger.error(
				'the sweep could not purge the orphan test tenants and people; the next sweep finds them again',
				stackOf(error),
			)

			return false
		}
	}
}

/**
 * Whether a sweep left nothing for the next one: every run cleaned and its
 * ledger gone, the orphans purged, every provider swept.
 */
function isSweepComplete(report: TestSweepReport): boolean {
	const purged = (provider: TestProviderReport) => provider.status === 'purged'

	return (
		report.failed_run_ids.length === 0 &&
		report.orphans_purged &&
		report.runs.every((run) => run.ledger_removed) &&
		report.providers.every(purged)
	)
}

function stackOf(error: unknown): string {
	return error instanceof Error ? (error.stack ?? error.message) : String(error)
}
