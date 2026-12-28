import { spawn } from 'node:child_process'
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import process, { env as processEnvironment } from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseEnv } from 'node:util'

/**
 * A local target left standing between runs: the app the project's setup
 * started — database migrated and seeded, workers' stage provisioned, API
 * listening — kept up by a process of its own, so a run attaches to it
 * instead of paying the setup again. What a run needs to reach it lives in
 * one file beside the config's `node_modules` (`.cache`, ignored by git),
 * never in the repository.
 */
export type StandingEnvironment = {
	/** The API's origin: `http://127.0.0.1:<port>`. */
	apiUrl: string
	/**
	 * What the setup added to the environment, over the shell and the
	 * project's `.env`: a run attaching to it applies these on top of the
	 * same two, so its files read what the setup's own run would.
	 */
	environment: Record<string, string>
	/** The process that keeps the app up. */
	pid: number
	startedAt: string
}

/** Set by `e2e:run`: the config attaches to the standing environment instead of starting the app. */
export const E2E_ATTACH_VARIABLE = 'E2E_ATTACH'

/** Where the serving process writes the state: handed to it by `up` and `refresh`. */
export const E2E_STANDING_FILE_VARIABLE = 'E2E_STANDING_FILE'

/** `refresh --api`: the file with the environment of the process being replaced. */
export const E2E_STANDING_PREVIOUS_VARIABLE = 'E2E_STANDING_PREVIOUS'

/** Whether this run attaches to a standing environment (`E2E_ATTACH=1`). */
export function isAttached(
	environment: Record<string, string | undefined> = processEnvironment,
): boolean {
	return environment[E2E_ATTACH_VARIABLE] === '1'
}

/** The state file of the standing environment of a config's folder. */
export function standingEnvironmentFile(root: string): string {
	return join(root, 'node_modules/.cache/turystack-e2e/standing.json')
}

/** The log of the process that keeps the environment up. */
export function standingLogFile(root: string): string {
	return join(dirname(standingEnvironmentFile(root)), 'standing.log')
}

function writePrivate(file: string, content: string): void {
	mkdirSync(dirname(file), {
		recursive: true,
	})

	const partial = `${file}.${process.pid}.tmp`

	// Only the owner reads it: the environment carries the run's keys.
	writeFileSync(partial, content, {
		mode: 0o600,
	})
	renameSync(partial, file)
}

export function writeStandingEnvironment(
	file: string,
	state: StandingEnvironment,
): void {
	writePrivate(file, `${JSON.stringify(state, null, 2)}\n`)
}

export function readStandingEnvironment(
	file: string,
): StandingEnvironment | undefined {
	if (!existsSync(file)) {
		return undefined
	}

	const state = JSON.parse(readFileSync(file, 'utf8')) as StandingEnvironment
	const complete =
		typeof state.apiUrl === 'string' &&
		Number.isInteger(state.pid) &&
		typeof state.environment === 'object'

	if (!complete) {
		throw new Error(
			`${file} is not a standing environment: remove it, or run e2e:down`,
		)
	}

	return state
}

export function clearStandingEnvironment(file: string): void {
	rmSync(file, {
		force: true,
	})
}

/** Whether the process still runs (signal 0 only asks). */
export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)

		return true
	} catch (error) {
		// EPERM: it runs, under another user.
		return (error as NodeJS.ErrnoException).code === 'EPERM'
	}
}

/**
 * What `after` sets that `before` does not, or sets to another value: the
 * part of the environment the setup made.
 */
export function environmentDelta(
	before: Record<string, string | undefined>,
	after: Record<string, string | undefined>,
): Record<string, string> {
	const delta: Record<string, string> = {}

	for (const [name, value] of Object.entries(after)) {
		if (value !== undefined && before[name] !== value) {
			delta[name] = value
		}
	}

	return delta
}

/**
 * The global setup of a run attached to a standing environment, in place of
 * the project's local setup: refuses when nothing stands (or its process
 * died, or its API does not answer), then hands the run the setup's
 * environment and `API_URL`. It stops nothing at the end: the environment
 * stays for the next run, until `e2e:down`.
 */
export async function attachToStandingEnvironment(
	file: string,
	environment: Record<string, string | undefined> = processEnvironment,
): Promise<StandingEnvironment> {
	const state = readStandingEnvironment(file)

	if (!state) {
		throw new Error(
			`no standing E2E environment (${file}): start one with e2e:up, or run the suite with its own setup`,
		)
	}

	if (!isProcessAlive(state.pid)) {
		throw new Error(
			`the standing E2E environment's process (${state.pid}) is gone: run e2e:down, then e2e:up`,
		)
	}

	try {
		await fetch(state.apiUrl, {
			signal: AbortSignal.timeout(5000),
		})
	} catch (error) {
		throw new Error(
			`the standing E2E API at ${state.apiUrl} does not answer (${(error as Error).message}): see the log beside ${file}, or run e2e:refresh`,
		)
	}

	Object.assign(environment, state.environment, {
		API_URL: state.apiUrl,
	})
	console.info(
		`E2E attached to the standing environment at ${state.apiUrl} (pid ${state.pid}, up since ${state.startedAt})`,
	)

	return state
}

export type StandingTarget = {
	apiUrl: string
	close: () => Promise<void>
}

export type ServeStandingOptions = {
	/** The `.env` the project's setup reads under the shell: the base the delta is taken over. */
	environmentFile?: string
	/**
	 * Starts the target. `previous` is the environment of the process being
	 * replaced (`refresh --api`): reuse it and start the API alone; absent,
	 * run the whole setup.
	 */
	start: (previous?: Record<string, string>) => Promise<StandingTarget>
}

function readEnvironmentFile(
	file: string | undefined,
): Record<string, string | undefined> {
	if (!file || !existsSync(file)) {
		return {}
	}

	return parseEnv(readFileSync(file, 'utf8'))
}

/**
 * The process that keeps a standing environment up, started by `e2e:up`:
 * runs the project's setup, writes the state file (`E2E_STANDING_FILE`) —
 * the API's URL, this pid, and what the setup added to the environment —
 * and closes the app and removes the file on SIGTERM or SIGINT.
 */
export async function serveStanding(
	options: ServeStandingOptions,
): Promise<void> {
	const file = processEnvironment[E2E_STANDING_FILE_VARIABLE]

	if (!file) {
		throw new Error(
			`${E2E_STANDING_FILE_VARIABLE} is not set: the standing environment is started by e2e:up`,
		)
	}

	const previousFile = processEnvironment[E2E_STANDING_PREVIOUS_VARIABLE]
	let previous: Record<string, string> | undefined

	if (previousFile) {
		previous = (
			JSON.parse(readFileSync(previousFile, 'utf8')) as StandingEnvironment
		).environment
		rmSync(previousFile, {
			force: true,
		})
	}

	const before = {
		...readEnvironmentFile(options.environmentFile),
		...processEnvironment,
	}
	const target = await options.start(previous)
	const environment = environmentDelta(before, processEnvironment)

	delete environment[E2E_STANDING_FILE_VARIABLE]
	delete environment[E2E_STANDING_PREVIOUS_VARIABLE]
	writeStandingEnvironment(file, {
		apiUrl: target.apiUrl,
		environment,
		pid: process.pid,
		startedAt: new Date().toISOString(),
	})
	console.info(`E2E standing environment up at ${target.apiUrl}`)

	for (const signal of [
		'SIGINT',
		'SIGTERM',
	] as const) {
		process.once(signal, async () => {
			const current = readStandingEnvironment(file)

			if (current?.pid === process.pid) {
				clearStandingEnvironment(file)
			}

			await target.close()
			process.exit(0)
		})
	}
}

export type StandingCommandOptions = {
	/** The suite's config, run by `run` with `E2E_ATTACH=1`. */
	config: string
	/** The names of the config's projects: `run <name>` becomes `--project <name>`. */
	projects?: readonly string[]
	/** The folder of the config. */
	root: string
	/** The process that keeps the environment up (it calls {@link serveStanding}). */
	serve: {
		args: readonly string[]
		command: string
	}
	/** How long `up` waits for the setup. Default: 20 minutes. */
	startTimeoutMs?: number
	/** The Vitest bin. Default: `<root>/node_modules/.bin/vitest`. */
	vitest?: string
}

function elapsed(since: number): string {
	const seconds = Math.round((Date.now() - since) / 1000)

	return seconds >= 60
		? `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`
		: `${seconds}s`
}

function tail(file: string, lines: number): string {
	if (!existsSync(file)) {
		return ''
	}

	return readFileSync(file, 'utf8').split('\n').slice(-lines).join('\n')
}

async function up(
	options: StandingCommandOptions,
	previous?: StandingEnvironment,
): Promise<number> {
	const file = standingEnvironmentFile(options.root)
	const current = readStandingEnvironment(file)

	if (current && isProcessAlive(current.pid)) {
		console.info(
			`E2E environment already up at ${current.apiUrl} (pid ${current.pid}): e2e:run attaches to it, e2e:refresh restarts it`,
		)

		return 0
	}

	clearStandingEnvironment(file)

	const log = standingLogFile(options.root)
	const started = Date.now()
	let previousFile: string | undefined

	mkdirSync(dirname(log), {
		recursive: true,
	})

	if (previous) {
		previousFile = `${file}.previous`
		writePrivate(previousFile, JSON.stringify(previous))
	}

	const output = openSync(log, 'w')
	const child = spawn(
		options.serve.command,
		[
			...options.serve.args,
		],
		{
			cwd: options.root,
			detached: true,
			env: {
				...processEnvironment,
				[E2E_STANDING_FILE_VARIABLE]: file,
				...(previousFile
					? {
							[E2E_STANDING_PREVIOUS_VARIABLE]: previousFile,
						}
					: {}),
			},
			stdio: [
				'ignore',
				output,
				output,
			],
		},
	)
	let exit: number | null | undefined

	closeSync(output)
	child.once('exit', (code) => {
		exit = code
	})
	child.unref()
	console.info(
		`E2E environment starting (pid ${child.pid}, log ${log})${previous ? ': the API alone, on the environment it had' : ''}`,
	)

	try {
		return await waitUntilUp(options, child.pid, () => exit, started, log)
	} finally {
		// The serving process read it at start, or never will.
		if (previousFile) {
			rmSync(previousFile, {
				force: true,
			})
		}
	}
}

async function waitUntilUp(
	options: StandingCommandOptions,
	pid: number | undefined,
	exited: () => number | null | undefined,
	started: number,
	log: string,
): Promise<number> {
	const file = standingEnvironmentFile(options.root)
	const deadline = started + (options.startTimeoutMs ?? 20 * 60_000)

	while (Date.now() < deadline) {
		const state = readStandingEnvironment(file)

		// Written after this start (the file was cleared before it): by the
		// serving process, which may be a child of the command spawned (a
		// `tsx` bin runs the script in a node process of its own).
		if (state && isProcessAlive(state.pid)) {
			console.info(
				`E2E environment up at ${state.apiUrl} in ${elapsed(started)} (pid ${state.pid})`,
			)

			return 0
		}

		const exit = exited()

		if (exit !== undefined) {
			console.error(
				`E2E environment setup ended (${exit}) before the API was up, after ${elapsed(started)}; the end of ${log}:\n${tail(log, 60)}`,
			)

			return 1
		}

		await sleep(1000)
	}

	const late = readStandingEnvironment(file)

	for (const target of [
		late?.pid,
		pid,
	]) {
		if (target && isProcessAlive(target)) {
			process.kill(target, 'SIGTERM')
		}
	}

	console.error(
		`E2E environment not up after ${elapsed(started)}: stopped; the end of ${log}:\n${tail(log, 60)}`,
	)

	return 1
}

async function stop(pid: number): Promise<boolean> {
	if (!isProcessAlive(pid)) {
		return true
	}

	process.kill(pid, 'SIGTERM')

	for (let waited = 0; waited < 30; waited += 1) {
		if (!isProcessAlive(pid)) {
			return true
		}

		await sleep(1000)
	}

	process.kill(pid, 'SIGKILL')
	await sleep(500)

	return !isProcessAlive(pid)
}

async function down(options: StandingCommandOptions): Promise<number> {
	const file = standingEnvironmentFile(options.root)
	const state = readStandingEnvironment(file)

	if (!state) {
		console.info('no E2E environment standing')

		return 0
	}

	const stopped = await stop(state.pid)

	clearStandingEnvironment(file)
	console.info(
		stopped
			? `E2E environment at ${state.apiUrl} stopped (pid ${state.pid})`
			: `E2E environment process ${state.pid} did not stop: kill it by hand`,
	)

	return stopped ? 0 : 1
}

async function refresh(
	options: StandingCommandOptions,
	apiOnly: boolean,
): Promise<number> {
	const file = standingEnvironmentFile(options.root)
	const state = readStandingEnvironment(file)

	if (apiOnly && !state) {
		console.error(
			'no E2E environment standing: refresh --api restarts the API of one; run e2e:up',
		)

		return 1
	}

	const stopped = await down(options)

	if (stopped !== 0) {
		return stopped
	}

	return up(options, apiOnly ? state : undefined)
}

/** `run` args: a project's name becomes `--project <name>`; the rest reaches Vitest as is. */
export function vitestArgsOf(
	args: readonly string[],
	projects: readonly string[] = [],
): string[] {
	return args.flatMap((arg) =>
		projects.includes(arg)
			? [
					'--project',
					arg,
				]
			: [
					arg,
				],
	)
}

async function run(
	options: StandingCommandOptions,
	args: readonly string[],
): Promise<number> {
	const file = standingEnvironmentFile(options.root)
	const state = readStandingEnvironment(file)

	if (!state || !isProcessAlive(state.pid)) {
		console.error('no E2E environment standing: run e2e:up first')

		return 1
	}

	const started = Date.now()
	const vitest =
		options.vitest ?? join(options.root, 'node_modules/.bin/vitest')
	const child = spawn(
		vitest,
		[
			'run',
			'--config',
			options.config,
			...vitestArgsOf(args, options.projects),
		],
		{
			cwd: options.root,
			env: {
				...processEnvironment,
				[E2E_ATTACH_VARIABLE]: '1',
			},
			stdio: 'inherit',
		},
	)
	const code = await new Promise<number>((resolve) => {
		child.once('exit', (exitCode) => resolve(exitCode ?? 1))
	})

	console.info(`E2E run on ${state.apiUrl} took ${elapsed(started)}`)

	return code
}

/**
 * The commands of a standing environment, for the project's script:
 *
 * - `up` — runs the setup once in a process of its own and returns when the
 *   API answers; the state goes to {@link standingEnvironmentFile};
 * - `run [project|file|vitest flag…]` — the suite attached to it: opens a
 *   test run, compares the API with the contract, runs, cleans the run — no
 *   setup;
 * - `refresh` — stops it and runs the setup again (only what changed is
 *   rebuilt and redeployed); `refresh --api` restarts only the API, on the
 *   environment it had;
 * - `down` — stops the process and removes the state.
 */
export async function runStandingCommand(
	argv: readonly string[],
	options: StandingCommandOptions,
): Promise<number> {
	const [command, ...rest] = argv

	switch (command) {
		case 'up':
			return up(options)
		case 'down':
			return down(options)
		case 'refresh':
			return refresh(options, rest.includes('--api'))
		case 'run':
			return run(options, rest)
		default:
			console.error(
				`unknown command ${JSON.stringify(command)}: up, run [project|file…], refresh [--api], down`,
			)

			return 2
	}
}
