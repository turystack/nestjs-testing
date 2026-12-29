import { existsSync, readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join, resolve } from 'node:path'
import { env as processEnvironment } from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'

import {
	configDefaults,
	defineConfig,
	type Plugin,
	type ViteUserConfig,
} from 'vitest/config'

import { refuseOutsideEmulator } from '@/e2e/emulator-only.js'
import {
	E2E_RESULTS_DIRECTORY,
	FlakyTestReporter,
} from '@/e2e/flaky-test-reporter.js'
import { E2eProjectsReporter } from '@/e2e/projects-reporter.js'
import { SMOKE_TAG } from '@/e2e/smoke-tag.js'
import {
	isAttached,
	standingEnvironmentFile,
} from '@/e2e/standing-environment.js'

export {
	BUILD_STAMP_IGNORED,
	type BuildStampOptions,
	buildUnlessCurrent,
	contentHash,
	type DistBuildOptions,
	distBuildInvocation,
} from '@/e2e/build-stamp.js'
export {
	type E2eProjectSummary,
	E2eProjectsReporter,
	type E2eWaveSummary,
	formatDuration,
	projectJunit,
	summaryTable,
	wavesOf,
} from '@/e2e/projects-reporter.js'
export {
	attachToStandingEnvironment,
	clearStandingEnvironment,
	E2E_ATTACH_VARIABLE,
	E2E_STANDING_FILE_VARIABLE,
	E2E_STANDING_PREVIOUS_VARIABLE,
	environmentDelta,
	isAttached,
	isProcessAlive,
	readStandingEnvironment,
	runStandingCommand,
	type ServeStandingOptions,
	type StandingCommandOptions,
	type StandingEnvironment,
	type StandingTarget,
	serveStanding,
	standingEnvironmentFile,
	standingLogFile,
	vitestArgsOf,
	writeStandingEnvironment,
} from '@/e2e/standing-environment.js'
/**
 * Where the suite runs: `local` — the app started by the project's own
 * setup against a disposable database, what runs before any deploy — or
 * `stage` — a deployed stage, at the `API_URL` of its environment.
 */
/** What `./e2e/contract.pending.ts` exports as `pendingOperations`. */
export type {
	DeadLetterQueue,
	DeadLetterQueueSource,
	DeadLetterSqsModule,
	PendingOperations,
	StageQueuesReport,
} from '@/e2e/test-run-global-setup.js'

export type E2eTarget = 'local' | 'stage'

/** `smoke`: only the cases written `smoke(…)`; `full`: every case, the smoke included. */
export type E2eSuite = 'full' | 'smoke'

/**
 * The suite's files: under `e2e/`, outside what ships — one per controller
 * and one per queue handler, the same files whatever the target. The smoke
 * is not a file of its own: it is the cases tagged `smoke`.
 */
export const E2E_FILES = [
	'e2e/**/*.e2e.test.ts',
]

/**
 * A case that fails is retried this many times. The local target and the
 * smoke never: a test that needs a second try there is a bug, not noise. The
 * full suite against a stage once, and what passed only then is reported as
 * flaky.
 */
export function e2eRetries(target: E2eTarget, suite: E2eSuite): number {
	return target === 'stage' && suite === 'full' ? 1 : 0
}

/**
 * What Node loads by itself, untransformed: the built output of the
 * repository's own packages. They are linked, so Vitest sees them outside
 * `node_modules` and would transform every file of every domain a test
 * reaches; the build is what production runs, and needs nothing from Vite.
 */
export const E2E_EXTERNAL = [
	/\/dist\/.+\.js$/u,
]

type Resolving = {
	resolve?: {
		conditions?: string[]
	}
}

/**
 * Drops the `development` export condition, which some packages point at
 * their TypeScript source: the suite reads their build, as production does.
 * A plugin, last in line, because Vitest adds its own conditions to whatever
 * the config asks for.
 */
export function builtPackages(): Plugin {
	return {
		config: {
			handler(config) {
				const resolving: (Resolving | undefined)[] = [
					config,
					config.ssr,
					...Object.values(config.environments ?? {}),
				]

				for (const options of resolving) {
					if (options?.resolve?.conditions) {
						options.resolve.conditions = options.resolve.conditions.filter(
							(condition) => !condition.startsWith('development'),
						)
					}
				}
			},
			order: 'post',
		},
		enforce: 'post',
		name: 'turystack:built-packages',
	}
}

/** The variable a run sets to choose how many files run side by side. */
export const MAX_WORKERS_VARIABLE = 'VITEST_MAX_WORKERS'

/**
 * How many test files run side by side: `VITEST_MAX_WORKERS` when it is a
 * positive whole number, else every core the machine offers but one — the
 * one left keeps the process that runs the suite (and, on the local target,
 * the app) responsive. Never fewer than one.
 */
export function defaultMaxWorkers(
	environment: Record<string, string | undefined> = processEnvironment,
	cores: number = availableParallelism(),
): number {
	const asked = Number(environment[MAX_WORKERS_VARIABLE])

	if (Number.isInteger(asked) && asked > 0) {
		return asked
	}

	return Math.max(1, cores - 1)
}

/**
 * One project of a suite split by domain: its files, run in their wave —
 * the waves run one after the other, lowest `group` first, with the run's
 * single setup in front of all of them; the projects of one wave run
 * together and share its workers.
 */
export type E2eProject = {
	/** Variables its files read beside the run's (the workers' emulator keys, their stage). */
	env?: Record<string, string>
	/** Files under `include` it leaves to another project. */
	exclude?: readonly string[]
	/**
	 * `false`: its files one at a time — the files that share one outside
	 * resource (a provider's test account). Give it a wave of its own.
	 */
	fileParallelism?: boolean
	/**
	 * Its wave (`sequence.groupOrder`): projects with the same number run
	 * together. Default: its position in the list — one project per wave.
	 */
	group?: number
	/** Globs, from its `root`. */
	include: readonly string[]
	/**
	 * Files side by side in its wave — the wave's workers are shared by its
	 * projects, so every project of a wave asks the same number. Default:
	 * the config's `maxWorkers`.
	 */
	maxWorkers?: number
	/** What `--project` and the summary call it: the domain. */
	name: string
	/** Its folder, from the config's `root`: another app of the repository. Default: the config's. */
	root?: string
	/** Setup files of its own, from its `root`. */
	setupFiles?: readonly string[]
}

/** The Vite options every project shares with the root: the projects inherit nothing on their own. */
export type E2eViteOptions = Pick<ViteUserConfig, 'plugins' | 'resolve'>

export type E2eConfigOptions = {
	/**
	 * `local` only: attach to the environment `e2e:up` left standing instead
	 * of starting the app (`localSetup` does not run; the API, database and
	 * workers' stage are already up). Default: `E2E_ATTACH=1`, what
	 * `e2e:run` sets.
	 */
	attach?: boolean
	/**
	 * `local`, attached only: the project's global setup that readies the
	 * standing environment for one more run, after the attach and before the
	 * run opens — what the local setup does before every run and must not be
	 * skipped (the workers' queues emptied of what an earlier run left).
	 */
	attachSetup?: string
	/**
	 * The module of the API's contract (`./src/contract.ts`), exporting
	 * `contract`: before the run opens, the setup reads the OpenAPI the API
	 * publishes for each audience of it and refuses to start when it is not
	 * the contract (`diffContract`) — the frontend was validated against the
	 * contract, so a suite that passed against another API proved nothing.
	 */
	contract?: string
	/**
	 * The module of the operations the contract declares and the API does not
	 * serve yet (`./e2e/contract.pending.ts`), exporting `pendingOperations`:
	 * `'@<audience>.<operationId>': 'reason'`. The setup accepts exactly their
	 * `missing-in-api`, prints them on every run, and refuses an entry the API
	 * already serves.
	 */
	contractPending?: string
	/**
	 * The module of the stage's dead-letter queues
	 * (`./e2e/support/dead-letter-queues.ts`), exporting
	 * `deadLetterQueues(): DeadLetterQueueSource`. At the run's end — `e2e:run`
	 * and the whole suite alike — every queue `<stage>-<project>-…-dlq` is read:
	 * a message there fails the run, each queue printed with its count and
	 * first bodies. An event a consumer failed on to the last retry is a defect
	 * of the suite or of the code, never noise.
	 */
	deadLetterQueues?: string
	/**
	 * The suite may only run on the local emulator, never on an AWS account —
	 * what invokes handlers or reads queues directly. The config throws when
	 * the endpoints, the keys or the profile of the shell point anywhere else.
	 */
	emulatorOnly?: boolean
	/**
	 * Files this target cannot run, beside the defaults: on a stage, the ones
	 * that need what only the local target provides. Say why where they are
	 * listed.
	 */
	exclude?: readonly string[]
	/**
	 * The repository's `.env`, read under the shell — a variable the shell
	 * exported wins — so a local run reaches the app it runs. Absent in a
	 * workflow, where the stage's values come from SSM.
	 */
	environmentFile?: string
	/**
	 * `local` only: the project's global setup that starts the app — the
	 * disposable database migrated and seeded, the API listening — and sets
	 * `API_URL`, `TEST_API_KEY` and `STAGE` for the run that follows.
	 */
	localSetup?: string
	/**
	 * How many files run side by side. Default: {@link defaultMaxWorkers}.
	 * Files are isolated by the run's data — each one creates its own people
	 * and organizations, or reads a shared scenario that refuses writes — so
	 * nothing ties them to one at a time.
	 */
	maxWorkers?: number
	/**
	 * `METHOD /path/{param}`: the only writes a `prd` smoke may send. Each one
	 * must be reversible inside the run's own tenant (a sign-in); any other
	 * write is refused there before it leaves (`ProductionEdgeRefusal`).
	 */
	productionWriteRoutes: readonly string[]
	/**
	 * The suite split by domain: one Vitest project each, run in waves
	 * (`group` → `sequence.groupOrder`; by default one project per wave, in
	 * this order), each wave's files side by side, after one setup for all;
	 * a failure in one stops none of the others, and the end prints a line
	 * per project and per wave (and a JUnit report per project in
	 * `e2e-results/projects/`). `--project <name>` runs one, still
	 * with the single setup. The setup refuses a file of the suite that no
	 * project — or more than one — runs.
	 */
	projects?: readonly E2eProject[]
	/** The folder of the config: where `e2e/` and the report live. */
	root: string
	suite: E2eSuite
	target: E2eTarget
	/** Vite options the root and every project share (`resolve.tsconfigPaths`, plugins). */
	vite?: E2eViteOptions
}

function loadEnvironmentFile(file: string | undefined): void {
	if (!file || !existsSync(file)) {
		return
	}

	const values = parseEnv(readFileSync(file, 'utf8'))

	for (const [name, value] of Object.entries(values)) {
		if (processEnvironment[name] === undefined && value !== undefined) {
			processEnvironment[name] = value
		}
	}
}

/**
 * The Vitest config of the E2E suite — one suite, two targets. HTTP only, no
 * mocks, files side by side (`maxWorkers`), around one run the global setup opens and
 * cleans, with a report in `e2e-results/` (JUnit, and the flaky cases of a
 * retried run).
 *
 * The files of a project share their worker's modules (`isolate: false`) and
 * the transformed code is kept on disk between runs (`fsModuleCache`): the
 * suite only speaks HTTP, and importing the generated SDKs again for each file
 * took longer than its tests. What a module of `e2e/support` keeps in memory
 * therefore outlives the file — key it by the run, or by the file.
 *
 * - `test:e2e` — `local`, `full`: the app started locally against a
 *   disposable database; every case, every night;
 * - `test:e2e:smoke` — `local`, `smoke`: the same app, only the cases written
 *   `smoke(…)`, what a pull request runs;
 * - `test:smoke` — `stage`, `smoke`: the cases written `smoke(…)`, after
 *   every deploy;
 * - `test:e2e:full` — `stage`, `full`: every case, every night.
 */
export function e2eConfig(options: E2eConfigOptions): ViteUserConfig {
	if (options.emulatorOnly) {
		refuseOutsideEmulator(processEnvironment)
	}

	const attach = options.target === 'local' && (options.attach ?? isAttached())

	if (options.target === 'local' && !attach && !options.localSetup) {
		throw new Error(
			'[e2eConfig] the local target needs localSetup: the global setup that starts the app before the run opens',
		)
	}

	loadEnvironmentFile(
		options.environmentFile
			? resolve(options.root, options.environmentFile)
			: undefined,
	)

	const results = join(options.root, E2E_RESULTS_DIRECTORY)
	const report =
		options.target === 'stage'
			? options.suite
			: options.suite === 'smoke'
				? 'local-smoke'
				: 'local'
	const maxWorkers = options.maxWorkers ?? defaultMaxWorkers()
	const retry = e2eRetries(options.target, options.suite)
	// The projects inherit nothing from the root: both take the same.
	const vite = {
		...options.vite,
		plugins: [
			...(options.vite?.plugins ?? []),
			builtPackages(),
		],
	}
	const loading = {
		isolate: false,
		server: {
			deps: {
				external: E2E_EXTERNAL,
			},
		},
	}
	const tags = [
		{
			description:
				'A critical case: E2E Smoke runs only these after every deploy.',
			name: SMOKE_TAG,
		},
	]
	const tagsFilter =
		options.suite === 'smoke'
			? {
					tagsFilter: [
						SMOKE_TAG,
					],
				}
			: {}
	const projects = (options.projects ?? []).map((project, index) => ({
		groupOrder: project.group ?? index,
		maxWorkers:
			project.fileParallelism === false
				? 1
				: (project.maxWorkers ?? maxWorkers),
		project,
	}))

	for (const { groupOrder, maxWorkers: workers, project } of projects) {
		const other = projects.find(
			(candidate) =>
				candidate.groupOrder === groupOrder && candidate.maxWorkers !== workers,
		)

		if (other) {
			throw new Error(
				`[e2eConfig] projects ${project.name} and ${other.project.name} share wave ${groupOrder} with different workers (${workers} and ${other.maxWorkers}): a wave's workers are shared, give them the same maxWorkers or separate waves`,
			)
		}
	}

	const startTarget = attach
		? [
				fileURLToPath(new URL('./attach-global-setup.js', import.meta.url)),
				...(options.attachSetup
					? [
							resolve(options.root, options.attachSetup),
						]
					: []),
			]
		: options.target === 'local' && options.localSetup
			? [
					resolve(options.root, options.localSetup),
				]
			: []

	return defineConfig({
		...vite,
		test: {
			exclude: [
				...configDefaults.exclude,
				...(options.exclude ?? []),
			],
			...loading,
			experimental: {
				fsModuleCache: true,
			},
			fileParallelism: true,
			globalSetup: [
				...startTarget,
				fileURLToPath(new URL('./test-run-global-setup.js', import.meta.url)),
			],
			hookTimeout: 60_000,
			include: E2E_FILES,
			maxWorkers,
			outputFile: {
				junit: join(results, `${report}.junit.xml`),
			},
			passWithNoTests: false,
			...(options.projects
				? {
						projects: projects.map(
							({ groupOrder, maxWorkers: workers, project }) => ({
								...vite,
								test: {
									env: {
										...project.env,
									},
									exclude: [
										...configDefaults.exclude,
										...(options.exclude ?? []),
										...(project.exclude ?? []),
									],
									fileParallelism: project.fileParallelism ?? true,
									hookTimeout: 60_000,
									include: [
										...project.include,
									],
									...loading,
									maxWorkers: workers,
									name: project.name,
									retry,
									root: project.root
										? resolve(options.root, project.root)
										: options.root,
									sequence: {
										groupOrder,
									},
									setupFiles: [
										...(project.setupFiles ?? []),
									],
									tags,
									...tagsFilter,
									testTimeout: 60_000,
								},
							}),
						),
					}
				: {}),
			provide: {
				contractModule: options.contract
					? resolve(options.root, options.contract)
					: '',
				contractPendingModule: options.contractPending
					? resolve(options.root, options.contractPending)
					: '',
				deadLetterQueuesModule: options.deadLetterQueues
					? resolve(options.root, options.deadLetterQueues)
					: '',
				localTarget: options.target === 'local',
				productionWriteRoutes: [
					...options.productionWriteRoutes,
				],
				standingEnvironmentFile: attach
					? standingEnvironmentFile(options.root)
					: '',
			},
			reporters: [
				'default',
				'junit',
				...(processEnvironment.GITHUB_ACTIONS
					? [
							'github-actions',
						]
					: []),
				new FlakyTestReporter(options.root),
				new E2eProjectsReporter(options.root),
			],
			retry,
			root: options.root,
			tags,
			...tagsFilter,
			testTimeout: 60_000,
		},
	})
}
