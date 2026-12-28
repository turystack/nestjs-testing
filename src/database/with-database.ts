import type { INestApplicationContext, Type } from '@nestjs/common'
import {
	getRepositoryToken,
	type Repository,
	type RepositoryName,
} from '@turystack/nestjs-database'
import {
	copyDatabase,
	dropDatabase,
	truncateDatabase,
} from '@turystack/nestjs-database/integration'
import {
	createIntegrationModule,
	type IntegrationModuleOptions,
	integrationDatabaseUrl,
	rolledBackTransaction,
} from '@turystack/nestjs-database/testing'
import { afterAll, test } from 'vitest'

declare module 'vitest' {
	interface TaskMeta {
		/**
		 * The case commits instead of rolling back: what proving two
		 * operations racing on their own connections needs. The
		 * database is emptied and seeded again after it.
		 */
		committed?: boolean
	}
}

/** What a database case reaches: the providers under test and every table's repository. */
export type DatabaseCase = {
	get<TProvider>(type: Type<TProvider>): TProvider
	repository<TName extends RepositoryName>(name: TName): Repository<TName>
}

export type WithDatabaseOptions = Omit<IntegrationModuleOptions, 'url'> & {
	/**
	 * Rows every case starts from (the domain's seed), written once per
	 * `withDatabase` and kept: each case rolls back only its own writes.
	 */
	seed?: (database: DatabaseCase) => Promise<unknown>
}

function databaseCase(application: INestApplicationContext): DatabaseCase {
	return {
		get: (type) => application.get(type),
		repository: (name) => application.get(getRepositoryToken(name)),
	}
}

/**
 * The `test` of a file's database cases: each one receives `database` — the
 * providers under test booted with the real repositories on a copy of the
 * run's migrated database, this `withDatabase`'s own, booted at its first case
 * and dropped after the suite it is declared in (the file, or a `describe`) — and runs inside a transaction that
 * rolls back when it ends, so no case sees another's rows. A
 * `@Transactional()` method opens a savepoint there and keeps its own commit
 * and rollback. The unit cases of the same file keep vitest's `it`, with no
 * database. Ports that leave the process are mocks in `providers`.
 *
 * A case that races two operations on their own connections declares
 * `meta: { committed: true }`: it runs outside the rolled-back transaction,
 * and its database is emptied and seeded again after it.
 *
 * The run's database comes from the vitest config's global setup
 * (`testDatabase`); Postgres not answering fails the run, never skips it.
 *
 * @example
 * ```ts
 * const databaseTest = withDatabase({
 *   imports: [ContextModule.register()],
 *   providers: [GetRoleUseCase, SeedIam],
 *   relationsResolver: databaseRelations,
 *   schemaResolver: databaseSchema,
 *   seed: (database) => database.get(SeedIam).execute(),
 *   tables: iamTables,
 * })
 *
 * databaseTest('reads a role', async ({ database }) => {
 *   const organization = await database.repository('organization').insert({ … })
 *   await expect(database.get(GetRoleUseCase).execute({ … })).resolves.toEqual({ … })
 * })
 * ```
 */
export function withDatabase(options: WithDatabaseOptions) {
	const { seed, ...moduleOptions } = options
	let booted:
		| Promise<{
				application: INestApplicationContext
				database: DatabaseCase
				url: string
		  }>
		| undefined

	function boot() {
		booted ??= (async () => {
			const url = await copyDatabase(integrationDatabaseUrl())
			const application = await createIntegrationModule({
				...moduleOptions,
				url,
			})
			const database = databaseCase(application)

			await seed?.(database)

			return {
				application,
				database,
				url,
			}
		})()

		return booted
	}

	afterAll(async () => {
		if (!booted) {
			return
		}

		const { application, url } = await booted

		booted = undefined

		try {
			await application.close()
		} finally {
			await dropDatabase(url)
		}
	})

	const databaseTest = test.extend<{
		database: DatabaseCase
	}>({
		database: async ({}, use) => {
			const { database } = await boot()

			await use(database)
		},
	})

	databaseTest.aroundEach(async (runTest, { database, task }) => {
		if (!database) {
			await runTest()

			return
		}

		if (task.meta.committed) {
			try {
				await runTest()
			} finally {
				const { url } = await boot()

				await truncateDatabase(url)
				await seed?.(database)
			}

			return
		}

		let failure: unknown

		await rolledBackTransaction(async () => {
			try {
				await runTest()
			} catch (error) {
				failure = error
			}
		})

		if (failure !== undefined) {
			throw failure
		}
	})

	return databaseTest
}
