import path from 'node:path'

import { testDatabase } from '@/database.js'

export const { setup, teardown } = testDatabase({
	environment: {
		TEST_DATABASE_URL: process.env.TEST_DATABASE_URL,
	},
	migrationsFolder: path.resolve(import.meta.dirname, 'drizzle'),
})
