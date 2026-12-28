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
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Where an execution keeps the shared fixtures of a run: one folder per run, removed by its cleanup. */
export function sharedFixturesOf(runId: string): string {
	return join(tmpdir(), 'turystack-e2e-fixtures', runId)
}

/** Removes every shared fixture of a run from this machine: the run's cleanup calls it. */
export function forgetSharedFixtures(runId: string): void {
	rmSync(sharedFixturesOf(runId), {
		force: true,
		recursive: true,
	})
	built.delete(runId)
}

export type SharedFixtureOptions = {
	/** How long a file waits for another one building the fixture. Default 180 s. */
	timeoutMilliseconds?: number
}

/** What this process already read, by run and name: a fixture is read from disk once. */
const built = new Map<string, Map<string, unknown>>()

const WAIT_MILLISECONDS = 100

const pause = (milliseconds: number) =>
	new Promise((resolve) => {
		setTimeout(resolve, milliseconds)
	})

function fixtureName(name: string): string {
	if (!/^[a-z0-9][a-z0-9-]{0,80}$/u.test(name)) {
		throw new Error(
			`a shared fixture is named with lowercase letters, digits and dashes: ${JSON.stringify(name)}`,
		)
	}

	return name
}

/**
 * A fixture built once per execution and handed to every file that asks for
 * it, whichever worker it runs in: the first file to ask builds it (`build`)
 * while the others wait, and its answer — plain JSON, such as the ids of a
 * scenario's tenants and its people's sessions — is kept on this machine's
 * temporary folder under the run, which the run's cleanup removes. A build
 * that fails is failed to every file that waits on it, with its message.
 *
 * Files run side by side, each in its own module scope: the claim is a file
 * created exclusively (`wx`), the same mechanism that hands each phone of
 * the run once.
 *
 * @example
 * ```ts
 * const partner = await sharedFixture(testRun().runId, 'partner-free', buildFreePartner)
 * ```
 */
export async function sharedFixture<T>(
	runId: string,
	name: string,
	build: () => Promise<T>,
	options: SharedFixtureOptions = {},
): Promise<T> {
	const named = fixtureName(name)
	const known = built.get(runId)?.get(named)

	if (known !== undefined) {
		return known as T
	}

	const directory = sharedFixturesOf(runId)
	const answer = join(directory, `${named}.json`)
	const failure = join(directory, `${named}.error`)

	mkdirSync(directory, {
		recursive: true,
	})

	let claimed = false

	try {
		closeSync(openSync(join(directory, `${named}.claim`), 'wx'))
		claimed = true
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
			throw error
		}
	}

	if (claimed) {
		rmSync(failure, {
			force: true,
		})

		try {
			const value = await build()
			const written = `${answer}.${process.pid}`

			writeFileSync(written, JSON.stringify(value ?? null))
			// Renamed into place: a file that waits reads the whole answer or none.
			renameSync(written, answer)
		} catch (error) {
			writeFileSync(
				failure,
				error instanceof Error ? error.message : String(error),
			)
			// The claim goes with the failure: a retry claims and builds again,
			// while the files already waiting read the failure.
			rmSync(join(directory, `${named}.claim`), {
				force: true,
			})

			throw error
		}
	}

	const deadline = Date.now() + (options.timeoutMilliseconds ?? 180_000)

	while (!existsSync(answer)) {
		if (existsSync(failure)) {
			throw new Error(
				`the shared fixture ${named} failed to build in another file: ${readFileSync(failure, 'utf8')}`,
			)
		}

		if (Date.now() > deadline) {
			throw new Error(
				`the shared fixture ${named} was not built in time: another file claimed it and never answered`,
			)
		}

		await pause(WAIT_MILLISECONDS)
	}

	const value = JSON.parse(readFileSync(answer, 'utf8')) as T
	const ofRun = built.get(runId) ?? new Map<string, unknown>()

	ofRun.set(named, value)
	built.set(runId, ofRun)

	return value
}
