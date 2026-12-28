import { defineConfig, mergeConfig } from 'vitest/config'

import integration from './vitest.integration.config.js'

/**
 * The coverage of the package: unit and integration tests in one run. Most of
 * the test audience is SQL, which only the integration tests reach, so either
 * suite alone measures half of it. Needs `pnpm services:up`.
 */
export default mergeConfig(
	integration,
	defineConfig({
		test: {
			coverage: {
				exclude: [
					'**/*.test.ts',
					'**/__fixtures__/**',
					'**/index.ts',
				],
				include: [
					'**/*.ts',
				],
				reportsDirectory: '../coverage',
				thresholds: {
					branches: 85,
					functions: 85,
					lines: 85,
					perFile: true,
					statements: 85,
				},
			},
			include: [
				'**/*.test.ts',
			],
		},
	}),
)
