import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env } from 'node:process'

import { afterEach, describe, expect, it } from 'vitest'

import {
	builtPackages,
	defaultMaxWorkers,
	E2E_EXTERNAL,
	E2eProjectsReporter,
	e2eConfig,
} from '@/e2e/vitest.js'

const directories: string[] = []

afterEach(() => {
	for (const directory of directories.splice(0)) {
		rmSync(directory, {
			force: true,
			recursive: true,
		})
	}

	delete env.E2E_CONFIG_PROBE_FROM_FILE
	delete env.E2E_CONFIG_PROBE_FROM_SHELL
	delete env.E2E_ATTACH
	delete env.AWS_ENDPOINT_URL
})

describe('e2eConfig', () => {
	it('runs one suite of files beside the controllers on both targets: the local one starts the app before the run', () => {
		const local = e2eConfig({
			localSetup: './vitest.e2e.local.ts',
			productionWriteRoutes: [],
			root: '/repository/apps/api',
			suite: 'full',
			target: 'local',
		}).test
		const smoke = e2eConfig({
			productionWriteRoutes: [
				'POST /api/v1/auth/sign-in',
			],
			root: '/repository/apps/api',
			suite: 'smoke',
			target: 'stage',
		}).test
		const full = e2eConfig({
			productionWriteRoutes: [],
			root: '/repository/apps/api',
			suite: 'full',
			target: 'stage',
		}).test

		expect(local).toMatchObject({
			fileParallelism: true,
			include: [
				'e2e/**/*.e2e.test.ts',
			],
			maxWorkers: defaultMaxWorkers(),
			outputFile: {
				junit: '/repository/apps/api/e2e-results/local.junit.xml',
			},
			passWithNoTests: false,
			retry: 0,
		})
		expect(local?.globalSetup).toEqual([
			'/repository/apps/api/vitest.e2e.local.ts',
			expect.stringMatching(/test-run-global-setup\.js$/u),
		])
		expect(local).not.toHaveProperty('tagsFilter')
		expect(smoke).toMatchObject({
			include: [
				'e2e/**/*.e2e.test.ts',
			],
			outputFile: {
				junit: '/repository/apps/api/e2e-results/smoke.junit.xml',
			},
			provide: {
				productionWriteRoutes: [
					'POST /api/v1/auth/sign-in',
				],
			},
			retry: 0,
			tagsFilter: [
				'smoke',
			],
		})
		expect(smoke?.globalSetup).toEqual([
			expect.stringMatching(/test-run-global-setup\.js$/u),
		])
		expect(full).toMatchObject({
			include: [
				'e2e/**/*.e2e.test.ts',
			],
			retry: 1,
		})
		expect(full).not.toHaveProperty('tagsFilter')
	})

	it('runs the files side by side, as many as the config asks', () => {
		const asked = e2eConfig({
			localSetup: './vitest.e2e.local.ts',
			maxWorkers: 3,
			productionWriteRoutes: [],
			root: '/repository/apps/api',
			suite: 'full',
			target: 'local',
		}).test

		expect(asked).toMatchObject({
			fileParallelism: true,
			maxWorkers: 3,
		})
	})

	it('takes every core but one, or the VITEST_MAX_WORKERS the run sets', () => {
		expect(defaultMaxWorkers({}, 10)).toBe(9)
		expect(defaultMaxWorkers({}, 1)).toBe(1)
		expect(
			defaultMaxWorkers(
				{
					VITEST_MAX_WORKERS: '4',
				},
				10,
			),
		).toBe(4)
		expect(
			defaultMaxWorkers(
				{
					VITEST_MAX_WORKERS: '0',
				},
				10,
			),
		).toBe(9)
		expect(
			defaultMaxWorkers(
				{
					VITEST_MAX_WORKERS: 'many',
				},
				10,
			),
		).toBe(9)
	})

	it('refuses a local target that names no setup to start the app', () => {
		expect(() =>
			e2eConfig({
				productionWriteRoutes: [],
				root: '/repository/apps/api',
				suite: 'full',
				target: 'local',
			}),
		).toThrow(/localSetup/u)
	})

	it('refuses, before anything starts, a suite of the emulator pointed at an AWS account', () => {
		const config = {
			emulatorOnly: true,
			localSetup: './vitest.e2e.local.ts',
			productionWriteRoutes: [],
			root: '/repository/apps/workers',
			suite: 'full' as const,
			target: 'local' as const,
		}

		env.AWS_ENDPOINT_URL = 'https://sqs.us-east-1.amazonaws.com'

		expect(() => e2eConfig(config)).toThrow(/only on the local emulator/u)
	})

	it('reads the .env under the shell: what the shell exported wins', () => {
		const root = mkdtempSync(join(tmpdir(), 'e2e-config-'))

		directories.push(root)
		writeFileSync(
			join(root, '.env'),
			'E2E_CONFIG_PROBE_FROM_FILE=file\nE2E_CONFIG_PROBE_FROM_SHELL=file\n',
		)
		env.E2E_CONFIG_PROBE_FROM_SHELL = 'shell'

		e2eConfig({
			environmentFile: '.env',
			productionWriteRoutes: [],
			root,
			suite: 'smoke',
			target: 'stage',
		})

		expect(env.E2E_CONFIG_PROBE_FROM_FILE).toBe('file')
		expect(env.E2E_CONFIG_PROBE_FROM_SHELL).toBe('shell')
	})

	it('splits the suite by domain: one project each, run one after the other with their own workers, after the root’s single setup', () => {
		const config = e2eConfig({
			localSetup: './vitest.e2e.local.ts',
			maxWorkers: 2,
			productionWriteRoutes: [],
			projects: [
				{
					include: [
						'e2e/*/iam/**/*.e2e.test.ts',
					],
					name: 'iam',
				},
				{
					exclude: [
						'e2e/webhooks/**',
					],
					include: [
						'e2e/*/billing/**/*.e2e.test.ts',
					],
					maxWorkers: 1,
					name: 'billing',
				},
				{
					env: {
						WORKERS_STAGE: 'e2e',
					},
					include: [
						'e2e/**/*.e2e.test.ts',
					],
					name: 'workers',
					root: '../workers',
					setupFiles: [
						'./e2e/guard.ts',
					],
				},
			],
			root: '/repository/apps/api',
			suite: 'full',
			target: 'local',
			vite: {
				resolve: {
					tsconfigPaths: true,
				},
			},
		})
		const projects = config.test?.projects as {
			resolve?: unknown
			plugins?: unknown
			test: Record<string, unknown>
		}[]

		expect(config.resolve).toEqual({
			tsconfigPaths: true,
		})
		expect(config.test?.globalSetup).toEqual([
			'/repository/apps/api/vitest.e2e.local.ts',
			expect.stringMatching(/test-run-global-setup\.js$/u),
		])
		expect(projects.map((project) => project.test.name)).toEqual([
			'iam',
			'billing',
			'workers',
		])
		expect(projects.map((project) => project.test.sequence)).toEqual([
			{
				groupOrder: 0,
			},
			{
				groupOrder: 1,
			},
			{
				groupOrder: 2,
			},
		])
		expect(projects.map((project) => project.test.maxWorkers)).toEqual([
			2,
			1,
			2,
		])
		expect(projects[1]?.test.exclude).toContain('e2e/webhooks/**')
		expect(projects[2]?.test).toMatchObject({
			env: {
				WORKERS_STAGE: 'e2e',
			},
			root: '/repository/apps/workers',
			setupFiles: [
				'./e2e/guard.ts',
			],
		})

		for (const project of projects) {
			// A project inherits nothing: no setup of its own (the root's runs
			// once), and the root's timeouts, retry, tags and Vite options.
			expect(project.test).not.toHaveProperty('globalSetup')
			expect(project.test).toMatchObject({
				fileParallelism: true,
				hookTimeout: 60_000,
				retry: 0,
				tags: [
					expect.objectContaining({
						name: 'smoke',
					}),
				],
				testTimeout: 60_000,
			})
			expect(project.resolve).toEqual({
				tsconfigPaths: true,
			})
		}

		// The files of a project share their worker's modules, on the root and
		// on every project alike; the built packages are Node's to load.
		for (const test of [
			config.test,
			...projects.map((project) => project.test),
		]) {
			expect(test).toMatchObject({
				isolate: false,
				server: {
					deps: {
						external: E2E_EXTERNAL,
					},
				},
			})
		}

		for (const { plugins } of [
			config,
			...projects,
		]) {
			expect(plugins).toEqual([
				expect.objectContaining({
					name: 'turystack:built-packages',
				}),
			])
		}

		expect(config.test?.experimental).toEqual({
			fsModuleCache: true,
		})
		expect(
			E2E_EXTERNAL.some((pattern) =>
				pattern.test('/repository/domains/iam/dist/index.js'),
			),
		).toBe(true)
		expect(
			E2E_EXTERNAL.some((pattern) =>
				pattern.test('/repository/apps/api/e2e/support/harness.ts'),
			),
		).toBe(false)

		expect(
			((config.test?.reporters ?? []) as unknown[]).some(
				(reporter) => reporter instanceof E2eProjectsReporter,
			),
		).toBe(true)
	})

	it('reads the build of a linked package, never the source its development condition names', () => {
		const config = {
			environments: {
				ssr: {
					resolve: {
						conditions: [
							'node',
							'development|production',
						],
					},
				},
			},
			resolve: {
				conditions: [
					'node',
					'development|production',
				],
			},
		}
		const { config: hook } = builtPackages() as unknown as {
			config: {
				handler: (config: unknown) => void
			}
		}

		hook.handler(config)

		expect(config.resolve.conditions).toEqual([
			'node',
		])
		expect(config.environments.ssr.resolve.conditions).toEqual([
			'node',
		])
	})

	it('runs the smoke on the local target, with a report of its own', () => {
		const config = e2eConfig({
			localSetup: './vitest.e2e.local.ts',
			productionWriteRoutes: [],
			root: '/repository/apps/api',
			suite: 'smoke',
			target: 'local',
		}).test

		expect(config).toMatchObject({
			outputFile: {
				junit: '/repository/apps/api/e2e-results/local-smoke.junit.xml',
			},
			retry: 0,
			tagsFilter: [
				'smoke',
			],
		})
		expect(config?.globalSetup).toContain(
			'/repository/apps/api/vitest.e2e.local.ts',
		)
	})

	it('a smoke split by domain filters every project by the smoke tag', () => {
		const config = e2eConfig({
			productionWriteRoutes: [],
			projects: [
				{
					include: [
						'e2e/*/iam/**/*.e2e.test.ts',
					],
					name: 'iam',
				},
			],
			root: '/repository/apps/api',
			suite: 'smoke',
			target: 'stage',
		})
		const projects = config.test?.projects as {
			test: Record<string, unknown>
		}[]

		expect(projects[0]?.test.tagsFilter).toEqual([
			'smoke',
		])
	})

	it('attached (E2E_ATTACH=1) to the standing environment: no local setup, the state file handed to the attach setup', () => {
		env.E2E_ATTACH = '1'

		const attached = e2eConfig({
			localSetup: './vitest.e2e.local.ts',
			productionWriteRoutes: [],
			root: '/repository/apps/api',
			suite: 'full',
			target: 'local',
		}).test
		const asked = e2eConfig({
			attach: false,
			localSetup: './vitest.e2e.local.ts',
			productionWriteRoutes: [],
			root: '/repository/apps/api',
			suite: 'full',
			target: 'local',
		}).test
		const stage = e2eConfig({
			productionWriteRoutes: [],
			root: '/repository/apps/api',
			suite: 'full',
			target: 'stage',
		}).test

		expect(attached?.globalSetup).toEqual([
			expect.stringMatching(/attach-global-setup\.js$/u),
			expect.stringMatching(/test-run-global-setup\.js$/u),
		])
		expect(attached?.provide).toMatchObject({
			standingEnvironmentFile:
				'/repository/apps/api/node_modules/.cache/turystack-e2e/standing.json',
		})
		expect(asked?.globalSetup).toEqual([
			'/repository/apps/api/vitest.e2e.local.ts',
			expect.stringMatching(/test-run-global-setup\.js$/u),
		])
		expect(asked?.provide).toMatchObject({
			standingEnvironmentFile: '',
		})
		// A stage is never attached: it has no local app to stand.
		expect(stage?.globalSetup).toEqual([
			expect.stringMatching(/test-run-global-setup\.js$/u),
		])
	})

	it('an attached run readies the standing environment with the project’s attach setup, after the attach and before the run opens', () => {
		const attached = e2eConfig({
			attach: true,
			attachSetup: './e2e/support/attach-setup.ts',
			localSetup: './vitest.e2e.local.ts',
			productionWriteRoutes: [],
			root: '/repository/apps/api',
			suite: 'full',
			target: 'local',
		}).test
		const fresh = e2eConfig({
			attach: false,
			attachSetup: './e2e/support/attach-setup.ts',
			localSetup: './vitest.e2e.local.ts',
			productionWriteRoutes: [],
			root: '/repository/apps/api',
			suite: 'full',
			target: 'local',
		}).test

		expect(attached?.globalSetup).toEqual([
			expect.stringMatching(/attach-global-setup\.js$/u),
			'/repository/apps/api/e2e/support/attach-setup.ts',
			expect.stringMatching(/test-run-global-setup\.js$/u),
		])
		expect(fresh?.globalSetup).toEqual([
			'/repository/apps/api/vitest.e2e.local.ts',
			expect.stringMatching(/test-run-global-setup\.js$/u),
		])
	})

	it('an attached run needs no localSetup', () => {
		expect(() =>
			e2eConfig({
				attach: true,
				productionWriteRoutes: [],
				root: '/repository/apps/api',
				suite: 'full',
				target: 'local',
			}),
		).not.toThrow()
	})

	it('runs projects of one wave together, sharing its workers, and a serial lane one file at a time', () => {
		const projects = e2eConfig({
			localSetup: './vitest.e2e.local.ts',
			maxWorkers: 5,
			productionWriteRoutes: [],
			projects: [
				{
					group: 0,
					include: [
						'e2e/*/iam/**/*.e2e.test.ts',
					],
					name: 'iam',
				},
				{
					group: 0,
					include: [
						'e2e/*/spot/**/*.e2e.test.ts',
					],
					name: 'spot',
				},
				{
					fileParallelism: false,
					group: 1,
					include: [
						'e2e/*/billing/stripe*.e2e.test.ts',
					],
					name: 'billing-stripe',
				},
			],
			root: '/repository/apps/api',
			suite: 'full',
			target: 'local',
		}).test?.projects as {
			test: Record<string, unknown>
		}[]

		expect(
			projects.map((project) => [
				project.test.name,
				project.test.sequence,
				project.test.maxWorkers,
				project.test.fileParallelism,
			]),
		).toEqual([
			[
				'iam',
				{
					groupOrder: 0,
				},
				5,
				true,
			],
			[
				'spot',
				{
					groupOrder: 0,
				},
				5,
				true,
			],
			[
				'billing-stripe',
				{
					groupOrder: 1,
				},
				1,
				false,
			],
		])
	})

	it('refuses a wave whose projects ask different workers: Vitest shares one pool per wave', () => {
		expect(() =>
			e2eConfig({
				localSetup: './vitest.e2e.local.ts',
				productionWriteRoutes: [],
				projects: [
					{
						group: 0,
						include: [
							'a/**',
						],
						maxWorkers: 2,
						name: 'iam',
					},
					{
						group: 0,
						include: [
							'b/**',
						],
						maxWorkers: 3,
						name: 'spot',
					},
				],
				root: '/repository/apps/api',
				suite: 'full',
				target: 'local',
			}),
		).toThrow(/iam and spot share wave 0 with different workers \(2 and 3\)/u)
	})
})
