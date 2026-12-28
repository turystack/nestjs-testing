/**
 * How long an asynchronous effect may take to show, and how often it is
 * read: the first read at once, then after `intervalMilliseconds`, doubling
 * up to `maximumIntervalMilliseconds`, until `timeoutMilliseconds` passed.
 */
export type EventuallyOptions = {
	intervalMilliseconds?: number
	maximumIntervalMilliseconds?: number
	timeoutMilliseconds?: number
	/** What is awaited, for the failure: `the invitation in the test mailbox`. */
	what?: string
}

const DEFAULTS = {
	intervalMilliseconds: 100,
	maximumIntervalMilliseconds: 500,
	timeoutMilliseconds: 15_000,
} as const

/** An effect that never showed inside the timeout. */
export class EventuallyTimeout extends Error {
	constructor(
		what: string,
		readonly reads: number,
		readonly last: unknown,
	) {
		super(
			`${what} did not show after ${reads} read${reads === 1 ? '' : 's'}; the last one answered ${JSON.stringify(last)?.slice(0, 1000)}`,
		)
		this.name = 'EventuallyTimeout'
	}
}

const wait = (milliseconds: number) =>
	new Promise((resolve) => {
		setTimeout(resolve, milliseconds)
	})

/**
 * Reads an asynchronous effect from the outside until it shows: the API, or
 * the test audience (the run's mailbox, a row of the run), polled with a
 * bounded timeout and a growing interval — never a fixed sleep. Answers the
 * first read `until` accepts; a read that throws is read again, and the last
 * error or answer is in the failure.
 *
 * @example
 * ```ts
 * const sent = await eventually(
 *   () => run.lastMessage(email, 'invitation'),
 *   (message) => message !== undefined,
 *   { what: 'the invitation in the test mailbox' },
 * )
 * ```
 */
export async function eventually<T>(
	read: () => Promise<T> | T,
	until: (value: T) => boolean,
	options: EventuallyOptions = {},
): Promise<T> {
	const timeout = options.timeoutMilliseconds ?? DEFAULTS.timeoutMilliseconds
	const maximum =
		options.maximumIntervalMilliseconds ?? DEFAULTS.maximumIntervalMilliseconds
	const deadline = Date.now() + timeout
	let interval = options.intervalMilliseconds ?? DEFAULTS.intervalMilliseconds
	let reads = 0
	let last: unknown

	for (;;) {
		reads += 1

		try {
			const value = await read()

			last = value

			if (until(value)) {
				return value
			}
		} catch (error) {
			last = error instanceof Error ? error.message : error
		}

		const left = deadline - Date.now()

		if (left <= 0) {
			throw new EventuallyTimeout(options.what ?? 'the effect', reads, last)
		}

		await wait(Math.min(interval, left))
		interval = Math.min(interval * 2, maximum)
	}
}
