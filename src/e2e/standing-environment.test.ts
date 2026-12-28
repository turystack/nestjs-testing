import { spawn } from 'node:child_process'
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
	attachToStandingEnvironment,
	clearStandingEnvironment,
	environmentDelta,
	isAttached,
	isProcessAlive,
	readStandingEnvironment,
	runStandingCommand,
	type StandingCommandOptions,
	serveStanding,
	standingEnvironmentFile,
	standingLogFile,
	vitestArgsOf,
	writeStandingEnvironment,
} from '@/e2e/standing-environment.js'

const directories: string[] = []
const servers: Server[] = []

function folder(): string {
	const directory = mkdtempSync(join(tmpdir(), 'e2e-standing-'))

	directories.push(directory)

	return directory
}

async function listening(): Promise<string> {
	const server = createServer((_request, response) => {
		response.end('ok')
	})

	servers.push(server)
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))

	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/**
 * A serving process as a project writes it with `serveStanding`, in plain
 * Node: listens, writes the state file it was handed, and on SIGTERM removes
 * it and exits — or, with `fail`, dies before writing anything.
 */
const FAKE_SERVE = `
import { createServer } from 'node:http'
import { renameSync, rmSync, writeFileSync } from 'node:fs'

import { spawn } from 'node:child_process'

// As a \`tsx\` bin does: the script runs in a child process of the command spawned.
if (!process.env.FAKE_SERVE_CHILD) {
	const child = spawn(process.execPath, process.argv.slice(1), {
		env: { ...process.env, FAKE_SERVE_CHILD: '1' },
		stdio: 'inherit',
	})

	child.once('exit', (code) => process.exit(code ?? 1))
	process.once('SIGTERM', () => child.kill('SIGTERM'))
} else {
if (process.argv[2] === 'fail') {
	console.error('setup failed: no database')
	process.exit(3)
}

const file = process.env.E2E_STANDING_FILE
const previous = process.env.E2E_STANDING_PREVIOUS
const server = createServer((request, response) => response.end('ok'))

server.listen(0, '127.0.0.1', () => {
	const state = {
		apiUrl: 'http://127.0.0.1:' + server.address().port,
		environment: { FROM_SETUP: previous ? 'reused' : 'fresh' },
		pid: process.pid,
		startedAt: new Date().toISOString(),
	}

	writeFileSync(file + '.tmp', JSON.stringify(state))
	renameSync(file + '.tmp', file)
})

process.once('SIGTERM', () => {
	rmSync(file, { force: true })
	server.close()
	process.exit(0)
})
}
`

function commandOptions(
	root: string,
	args: string[] = [],
): StandingCommandOptions {
	const serve = join(root, 'serve.mjs')

	writeFileSync(serve, FAKE_SERVE)

	return {
		config: 'vitest.e2e.config.ts',
		projects: [
			'iam',
			'custody',
		],
		root,
		serve: {
			args: [
				serve,
				...args,
			],
			command: process.execPath,
		},
		startTimeoutMs: 20_000,
	}
}

beforeEach(() => {
	vi.spyOn(console, 'info').mockImplementation(() => undefined)
	vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(async () => {
	vi.restoreAllMocks()

	for (const server of servers.splice(0)) {
		await new Promise((resolve) => server.close(resolve))
	}

	for (const directory of directories.splice(0)) {
		const state = readStandingEnvironment(standingEnvironmentFile(directory))

		if (state && state.pid !== process.pid && isProcessAlive(state.pid)) {
			process.kill(state.pid, 'SIGKILL')
		}

		rmSync(directory, {
			force: true,
			recursive: true,
		})
	}
})

describe('the standing environment state', () => {
	it('lives in the config folder’s node_modules cache, readable only by its owner, and is gone once cleared', () => {
		const root = folder()
		const file = standingEnvironmentFile(root)

		expect(file).toBe(
			join(root, 'node_modules/.cache/turystack-e2e/standing.json'),
		)
		expect(standingLogFile(root)).toBe(
			join(root, 'node_modules/.cache/turystack-e2e/standing.log'),
		)
		expect(readStandingEnvironment(file)).toBeUndefined()

		writeStandingEnvironment(file, {
			apiUrl: 'http://127.0.0.1:38929',
			environment: {
				EVENT_BUS_NAME: 'e2e-acme-bus',
			},
			pid: 42,
			startedAt: '2026-12-16T10:00:00.000Z',
		})

		expect(statSync(file).mode & 0o777).toBe(0o600)
		expect(readStandingEnvironment(file)).toEqual({
			apiUrl: 'http://127.0.0.1:38929',
			environment: {
				EVENT_BUS_NAME: 'e2e-acme-bus',
			},
			pid: 42,
			startedAt: '2026-12-16T10:00:00.000Z',
		})

		clearStandingEnvironment(file)

		expect(existsSync(file)).toBe(false)
	})

	it('refuses a file that is not a state', () => {
		const root = folder()
		const file = join(root, 'standing.json')

		writeFileSync(file, '{"apiUrl": 1}')

		expect(() => readStandingEnvironment(file)).toThrow(
			/is not a standing environment/u,
		)
	})

	it('keeps of the environment only what the setup added or changed', () => {
		expect(
			environmentDelta(
				{
					DATABASE_URL: 'postgres://dev',
					HOME: '/home/me',
					SHELL_ONLY: 'x',
				},
				{
					API_URL: 'http://127.0.0.1:1',
					DATABASE_URL: 'postgres://e2e',
					HOME: '/home/me',
					SHELL_ONLY: 'x',
					UNSET: undefined,
				},
			),
		).toEqual({
			API_URL: 'http://127.0.0.1:1',
			DATABASE_URL: 'postgres://e2e',
		})
	})

	it('attaches only when E2E_ATTACH is 1', () => {
		expect(
			isAttached({
				E2E_ATTACH: '1',
			}),
		).toBe(true)
		expect(
			isAttached({
				E2E_ATTACH: 'true',
			}),
		).toBe(false)
		expect(isAttached({})).toBe(false)
	})

	it('tells a live process from a gone one', async () => {
		const child = spawn(process.execPath, [
			'-e',
			'',
		])

		await new Promise((resolve) => child.once('exit', resolve))

		expect(isProcessAlive(process.pid)).toBe(true)
		expect(isProcessAlive(child.pid ?? 0)).toBe(false)
	})

	it('turns a project name into --project and passes files and flags as they are', () => {
		expect(
			vitestArgsOf(
				[
					'custody',
					'e2e/console/rental/rental.e2e.test.ts',
					'--reporter=dot',
				],
				[
					'iam',
					'custody',
				],
			),
		).toEqual([
			'--project',
			'custody',
			'e2e/console/rental/rental.e2e.test.ts',
			'--reporter=dot',
		])
	})
})

describe('a run attached to the standing environment', () => {
	it('hands the run the setup’s environment and the API’s URL', async () => {
		const root = folder()
		const file = standingEnvironmentFile(root)
		const apiUrl = await listening()
		const environment: Record<string, string | undefined> = {
			DATABASE_URL: 'postgres://dev',
		}

		writeStandingEnvironment(file, {
			apiUrl,
			environment: {
				DATABASE_URL: 'postgres://e2e',
				EVENT_BUS_NAME: 'e2e-acme-bus',
			},
			pid: process.pid,
			startedAt: '2026-12-16T10:00:00.000Z',
		})

		await attachToStandingEnvironment(file, environment)

		expect(environment).toEqual({
			API_URL: apiUrl,
			DATABASE_URL: 'postgres://e2e',
			EVENT_BUS_NAME: 'e2e-acme-bus',
		})
	})

	it('refuses when nothing stands, when its process is gone, and when its API does not answer', async () => {
		const root = folder()
		const file = standingEnvironmentFile(root)

		await expect(attachToStandingEnvironment(file, {})).rejects.toThrow(
			/no standing E2E environment .* e2e:up/u,
		)

		const gone = spawn(process.execPath, [
			'-e',
			'',
		])

		await new Promise((resolve) => gone.once('exit', resolve))
		writeStandingEnvironment(file, {
			apiUrl: 'http://127.0.0.1:9',
			environment: {},
			pid: gone.pid ?? 0,
			startedAt: '2026-12-16T10:00:00.000Z',
		})

		await expect(attachToStandingEnvironment(file, {})).rejects.toThrow(
			/process \(\d+\) is gone/u,
		)

		writeStandingEnvironment(file, {
			apiUrl: 'http://127.0.0.1:9',
			environment: {},
			pid: process.pid,
			startedAt: '2026-12-16T10:00:00.000Z',
		})

		await expect(attachToStandingEnvironment(file, {})).rejects.toThrow(
			/does not answer/u,
		)
	})
})

describe('the standing environment commands', () => {
	it('up starts it once in a process of its own, refresh --api restarts it on the environment it had, down stops it and leaves nothing', async () => {
		const root = folder()
		const options = commandOptions(root)
		const file = standingEnvironmentFile(root)

		expect(
			await runStandingCommand(
				[
					'up',
				],
				options,
			),
		).toBe(0)

		const first = readStandingEnvironment(file)

		expect(first?.environment).toEqual({
			FROM_SETUP: 'fresh',
		})
		expect(isProcessAlive(first?.pid ?? 0)).toBe(true)
		expect(await (await fetch(first?.apiUrl ?? '')).text()).toBe('ok')

		// A second up finds it standing and starts nothing.
		expect(
			await runStandingCommand(
				[
					'up',
				],
				options,
			),
		).toBe(0)
		expect(readStandingEnvironment(file)?.pid).toBe(first?.pid)

		expect(
			await runStandingCommand(
				[
					'refresh',
					'--api',
				],
				options,
			),
		).toBe(0)

		const second = readStandingEnvironment(file)

		expect(second?.pid).not.toBe(first?.pid)
		expect(second?.environment).toEqual({
			FROM_SETUP: 'reused',
		})
		expect(isProcessAlive(first?.pid ?? 0)).toBe(false)
		expect(existsSync(`${file}.previous`)).toBe(false)

		expect(
			await runStandingCommand(
				[
					'down',
				],
				options,
			),
		).toBe(0)
		expect(existsSync(file)).toBe(false)
		expect(isProcessAlive(second?.pid ?? 0)).toBe(false)
		expect(
			await runStandingCommand(
				[
					'down',
				],
				options,
			),
		).toBe(0)
	}, 60_000)

	it('up reports the end of the log when the setup dies before the API is up', async () => {
		const root = folder()
		const options = commandOptions(root, [
			'fail',
		])
		const error = vi.spyOn(console, 'error')

		expect(
			await runStandingCommand(
				[
					'up',
				],
				options,
			),
		).toBe(1)
		expect(existsSync(standingEnvironmentFile(root))).toBe(false)
		expect(readFileSync(standingLogFile(root), 'utf8')).toContain(
			'setup failed: no database',
		)
		expect(String(error.mock.calls.at(-1)?.[0])).toMatch(
			/ended \(3\) before the API was up[\s\S]*setup failed: no database/u,
		)
	}, 30_000)

	it('run refuses without a standing environment, refresh --api without one too, and an unknown command is refused', async () => {
		const root = folder()
		const options = commandOptions(root)

		expect(
			await runStandingCommand(
				[
					'run',
					'iam',
				],
				options,
			),
		).toBe(1)
		expect(
			await runStandingCommand(
				[
					'refresh',
					'--api',
				],
				options,
			),
		).toBe(1)
		expect(
			await runStandingCommand(
				[
					'start',
				],
				options,
			),
		).toBe(2)
	})

	it('run calls Vitest with the config, E2E_ATTACH=1 and the projects named, and answers its exit code', async () => {
		const root = folder()
		const options = commandOptions(root)
		const vitest = join(root, 'vitest.mjs')
		const record = join(root, 'vitest-call.json')

		writeFileSync(
			vitest,
			`#!${process.execPath}\nimport { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), attach: process.env.E2E_ATTACH, cwd: process.cwd() }))\nprocess.exit(7)\n`,
			{
				mode: 0o755,
			},
		)
		writeStandingEnvironment(standingEnvironmentFile(root), {
			apiUrl: 'http://127.0.0.1:9',
			environment: {},
			pid: process.pid,
			startedAt: '2026-12-16T10:00:00.000Z',
		})

		expect(
			await runStandingCommand(
				[
					'run',
					'custody',
					'e2e/console/rental/rental.e2e.test.ts',
				],
				{
					...options,
					vitest,
				},
			),
		).toBe(7)
		expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual({
			args: [
				'run',
				'--config',
				'vitest.e2e.config.ts',
				'--project',
				'custody',
				'e2e/console/rental/rental.e2e.test.ts',
			],
			attach: '1',
			cwd: expect.stringContaining('e2e-standing-'),
		})
	})
})

describe('a standing environment that is not healthy', () => {
	/** A pid no process has any more. */
	async function gonePid(): Promise<number> {
		const child = spawn(process.execPath, [
			'--version',
		])

		await new Promise((resolve) => child.once('exit', resolve))

		return child.pid ?? 0
	}

	it('refresh and down take a state whose process is gone, and refresh starts a fresh one', async () => {
		const root = folder()
		const options = commandOptions(root)
		const file = standingEnvironmentFile(root)

		writeStandingEnvironment(file, {
			apiUrl: 'http://127.0.0.1:9',
			environment: {
				FROM_SETUP: 'of the gone one',
			},
			pid: await gonePid(),
			startedAt: '2026-12-16T10:00:00.000Z',
		})

		expect(
			await runStandingCommand(
				[
					'refresh',
				],
				options,
			),
		).toBe(0)
		// The whole setup again, not the environment it had.
		expect(readStandingEnvironment(file)?.environment).toEqual({
			FROM_SETUP: 'fresh',
		})
		expect(
			await runStandingCommand(
				[
					'down',
				],
				options,
			),
		).toBe(0)
		expect(existsSync(file)).toBe(false)
	}, 60_000)

	it('up stops the process it started when the setup does not end in time', async () => {
		const root = folder()
		const error = vi.spyOn(console, 'error')
		const info = vi.spyOn(console, 'info')

		expect(
			await runStandingCommand(
				[
					'up',
				],
				{
					config: 'vitest.e2e.config.ts',
					root,
					serve: {
						args: [
							'-e',
							'setInterval(() => undefined, 1000)',
						],
						command: process.execPath,
					},
					startTimeoutMs: 0,
				},
			),
		).toBe(1)
		expect(String(error.mock.calls.at(-1)?.[0])).toMatch(/not up after/u)

		const pid = Number(/pid (\d+)/u.exec(String(info.mock.calls[0]?.[0]))?.[1])

		await vi.waitFor(() => expect(isProcessAlive(pid)).toBe(false), {
			timeout: 20_000,
		})
	}, 30_000)

	it("run takes the Vitest of the config's folder, and answers 1 when it was killed", async () => {
		const root = folder()
		const bin = join(root, 'node_modules/.bin')

		mkdirSync(bin, {
			recursive: true,
		})
		writeFileSync(
			join(bin, 'vitest'),
			`#!${process.execPath}\nprocess.kill(process.pid, 'SIGKILL')\n`,
			{
				mode: 0o755,
			},
		)
		writeStandingEnvironment(standingEnvironmentFile(root), {
			apiUrl: 'http://127.0.0.1:9',
			environment: {},
			pid: process.pid,
			startedAt: '2026-12-16T10:00:00.000Z',
		})

		expect(
			await runStandingCommand(
				[
					'run',
				],
				commandOptions(root),
			),
		).toBe(1)
	})
})

describe('serveStanding', () => {
	/** The signals the process listens to, handed to the test instead. */
	function listenedSignals() {
		const handlers = new Map<unknown, () => Promise<void>>()

		vi.spyOn(process, 'once').mockImplementation(((
			signal: string,
			handler: () => Promise<void>,
		) => {
			handlers.set(signal, handler)

			return process
		}) as never)

		const exit = vi
			.spyOn(process, 'exit')
			.mockImplementation((() => undefined) as never)

		return {
			exit,
			handlers,
		}
	}

	afterEach(() => {
		vi.unstubAllEnvs()
	})

	it('refuses to serve outside e2e:up, starting nothing', async () => {
		vi.stubEnv('E2E_STANDING_FILE', '')
		const start = vi.fn()

		await expect(
			serveStanding({
				start,
			}),
		).rejects.toThrow('E2E_STANDING_FILE is not set')
		expect(start).not.toHaveBeenCalled()
	})

	it('writes what the setup added over the shell and the .env, and takes it away on SIGTERM', async () => {
		const root = folder()
		const file = standingEnvironmentFile(root)
		const environmentFile = join(root, '.env')
		const { exit, handlers } = listenedSignals()
		const close = vi.fn(async () => undefined)

		writeFileSync(environmentFile, 'STANDING_FROM_FILE=file\n')
		vi.stubEnv('E2E_STANDING_FILE', file)
		vi.stubEnv('STANDING_FROM_SHELL', 'shell')

		const start = vi.fn(async () => {
			vi.stubEnv('STANDING_FROM_FILE', 'file')
			vi.stubEnv('STANDING_FROM_SETUP', 'setup')

			return {
				apiUrl: 'http://127.0.0.1:4100',
				close,
			}
		})

		await serveStanding({
			environmentFile,
			start,
		})

		expect(start).toHaveBeenCalledWith(undefined)
		expect(readStandingEnvironment(file)).toEqual({
			apiUrl: 'http://127.0.0.1:4100',
			environment: {
				STANDING_FROM_SETUP: 'setup',
			},
			pid: process.pid,
			startedAt: expect.any(String),
		})
		expect([
			...handlers.keys(),
		]).toEqual([
			'SIGINT',
			'SIGTERM',
		])

		await handlers.get('SIGTERM')?.()

		expect(existsSync(file)).toBe(false)
		expect(close).toHaveBeenCalledTimes(1)
		expect(exit).toHaveBeenCalledWith(0)
	})

	it('hands the setup the environment of the process it replaces, read once, and leaves the file of whoever replaced it', async () => {
		const root = folder()
		const file = standingEnvironmentFile(root)
		const previousFile = `${file}.previous`
		const { handlers } = listenedSignals()
		const close = vi.fn(async () => undefined)
		const previous = {
			apiUrl: 'http://127.0.0.1:4100',
			environment: {
				DATABASE_URL: 'postgres://kept',
			},
			pid: 1,
			startedAt: '2026-12-16T10:00:00.000Z',
		}

		writeStandingEnvironment(previousFile, previous)
		vi.stubEnv('E2E_STANDING_FILE', file)
		vi.stubEnv('E2E_STANDING_PREVIOUS', previousFile)

		const start = vi.fn(async () => ({
			apiUrl: 'http://127.0.0.1:4200',
			close,
		}))

		await serveStanding({
			environmentFile: join(root, 'absent.env'),
			start,
		})

		expect(start).toHaveBeenCalledWith(previous.environment)
		expect(existsSync(previousFile)).toBe(false)

		writeStandingEnvironment(file, previous)
		await handlers.get('SIGINT')?.()

		expect(readStandingEnvironment(file)).toEqual(previous)
		expect(close).toHaveBeenCalledTimes(1)
		clearStandingEnvironment(file)
	})
})
