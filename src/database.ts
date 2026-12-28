/**
 * The database cases of a backend test file: `withDatabase`, the `test` whose
 * cases run on the real repositories and roll back, and `testDatabase`, the
 * vitest global setup that creates and migrates the run's database. Imported
 * by test files and the vitest config only — it needs `vitest`.
 */
export {
	type IntegrationDatabaseOptions as TestDatabaseOptions,
	integrationDatabase as testDatabase,
} from '@turystack/nestjs-database/integration'

export {
	type DatabaseCase,
	type WithDatabaseOptions,
	withDatabase,
} from '@/database/with-database.js'
