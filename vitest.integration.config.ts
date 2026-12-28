import path from 'node:path'

import { defineConfig } from 'vitest/config'

/**
 * Integration Tests: the module against a real Postgres from this package's
 * `docker-compose.yml` (`pnpm services:up`), named by `TEST_DATABASE_URL`.
 * The suite fails loud when the database does not answer; it never skips.
 */
export default defineConfig({
	cacheDir: path.resolve(__dirname, 'node_modules/.vite'),
	resolve: {
		alias: {
			'@': path.resolve(__dirname, 'src'),
		},
		// The sibling libraries are linked from the checkout, each with its own
		// install: one Nest for all of them, or dependency injection sees two
		// `ModulesContainer` classes and fails at boot.
		dedupe: ['@nestjs/common', '@nestjs/core'],
	},
	test: {
		fileParallelism: false,
		// The run's database `withDatabase` copies for each file.
		globalSetup: [
			'./database/__fixtures__/database.global.ts',
		],
		include: [
			'**/*.integration.test.ts',
		],
		root: './src',
		setupFiles: [
			'../vitest.setup.ts',
		],
		testTimeout: 30_000,
	},
})
