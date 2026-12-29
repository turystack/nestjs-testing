import { beforeEach, describe, expect, it, vi } from 'vitest'

const suite = vi.hoisted(() => ({
	localTarget: true,
	registered: [] as {
		args: unknown[]
		ran: boolean
	}[],
}))

// The `it` a suite's file registers its cases with, recording instead.
vi.mock('vitest', async (importOriginal) => ({
	...(await importOriginal<typeof import('vitest')>()),
	inject: (key: string) => (key === 'localTarget' ? suite.localTarget : {}),
	it: {
		runIf:
			(condition: boolean) =>
			(...args: unknown[]) => {
				suite.registered.push({
					args,
					ran: condition,
				})
			},
	},
}))

const { localOnly } = await import('@/e2e/local-only.js')

const sweeps = () => undefined

describe('localOnly', () => {
	beforeEach(() => {
		suite.registered.length = 0
	})

	it.each([
		true,
		false,
	])(
		'runs its case where the config says the target is local (%s), and tags none as smoke',
		(localTarget) => {
			suite.localTarget = localTarget
			localOnly('sweeps the expired sessions', sweeps, 5_000)

			expect(suite.registered).toEqual([
				{
					args: [
						'sweeps the expired sessions',
						{
							timeout: 5_000,
						},
						sweeps,
					],
					ran: localTarget,
				},
			])
		},
	)
})
