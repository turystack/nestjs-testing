import { beforeEach, describe, expect, it, vi } from 'vitest'

const registered = vi.hoisted(
	() =>
		[] as {
			args: unknown[]
			ran: boolean
		}[],
)

// The `it` a suite's file registers its cases with, recording instead.
vi.mock('vitest', async (importOriginal) => {
	const record =
		(ran: boolean) =>
		(...args: unknown[]) => {
			registered.push({
				args,
				ran,
			})
		}

	return {
		...(await importOriginal<typeof import('vitest')>()),
		it: Object.assign(record(true), {
			runIf: (condition: boolean) => record(condition),
			skipIf: (condition: boolean) => record(!condition),
		}),
	}
})

const { smoke } = await import('@/e2e/smoke.js')

const signsIn = () => undefined

describe('smoke', () => {
	beforeEach(() => {
		registered.length = 0
	})

	it('registers a case tagged smoke, so a run by tag finds it, with its own timeout', () => {
		smoke('signs in', signsIn, 5_000)

		expect(registered).toEqual([
			{
				args: [
					'signs in',
					{
						tags: [
							'smoke',
						],
						timeout: 5_000,
					},
					signsIn,
				],
				ran: true,
			},
		])
	})

	it.each([
		true,
		false,
	])(
		'keeps the tag on a conditional case, run as the condition says (%s)',
		(condition) => {
			smoke.runIf(condition)('writes in dev only', signsIn)
			smoke.skipIf(condition)('skips there', signsIn)

			expect(registered.map(({ ran }) => ran)).toEqual([
				condition,
				!condition,
			])
			for (const { args } of registered) {
				expect(args[1]).toMatchObject({
					tags: [
						'smoke',
					],
				})
			}
		},
	)
})
