import { afterEach, describe, expect, it, vi } from 'vitest'

import { EventuallyTimeout, eventually } from '@/e2e/eventually.js'

afterEach(() => {
	vi.useRealTimers()
})

describe('eventually', () => {
	it('reads again at most every half second by default, so an effect is seen soon after it shows', async () => {
		vi.useFakeTimers()

		let reads = 0
		const waited = eventually(
			() => {
				reads += 1

				return 'pending'
			},
			(value) => value === 'done',
			{
				timeoutMilliseconds: 3_000,
			},
		).catch((error: unknown) => error)

		await vi.advanceTimersByTimeAsync(3_000)

		expect(await waited).toBeInstanceOf(EventuallyTimeout)
		// 0, 100, 300, 700, then every 500 ms: 1200 … 2700, and the last at 3000.
		expect(reads).toBe(9)
	})

	it('reads until the effect shows, through reads that fail, and answers the read that showed it', async () => {
		const answers = [
			new Error('not yet'),
			undefined,
			{
				code: '123456',
			},
		]
		let reads = 0

		const shown = await eventually(
			async () => {
				const answer = answers[reads]

				reads += 1

				if (answer instanceof Error) {
					throw answer
				}

				return answer
			},
			(value) => value !== undefined,
			{
				intervalMilliseconds: 1,
			},
		)

		expect(shown).toEqual({
			code: '123456',
		})
		expect(reads).toBe(3)
	})

	it('fails after the timeout, naming what never showed and the last answer', async () => {
		const started = Date.now()
		const failure = await eventually(
			() => 'pending',
			(value) => value === 'done',
			{
				intervalMilliseconds: 5,
				timeoutMilliseconds: 40,
				what: 'the invitation',
			},
		).catch((error: unknown) => error)

		expect(failure).toBeInstanceOf(EventuallyTimeout)
		expect((failure as Error).message).toMatch(
			/^the invitation did not show after \d+ reads; the last one answered "pending"/u,
		)
		expect(Date.now() - started).toBeLessThan(1_000)
	})
})
