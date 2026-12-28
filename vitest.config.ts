import path from 'node:path'

import { defineConfig } from 'vitest/config'

/**
 * Unit Tests: no database, no network. The Integration Tests have their own
 * config (`vitest.integration.config.ts`), so this suite never needs Docker.
 */
export default defineConfig({
	// Vitest's root is `src`, and Vite writes its cache to `<root>/node_modules`.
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
		coverage: {
			exclude: [
				'**/*.test.ts',
				'**/index.ts',
			],
			include: [
				'**/*.ts',
			],
			reportsDirectory: '../coverage',
		},
		exclude: [
			'**/*.integration.test.ts',
			'**/node_modules/**',
		],
		include: [
			'**/*.test.ts',
		],
		root: './src',
		setupFiles: [
			'../vitest.setup.ts',
		],
	},
})
