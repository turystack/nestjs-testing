import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	forgetSharedFixtures,
	sharedFixture,
	sharedFixturesOf,
} from '@/e2e/shared-fixture.js'

const runs: string[] = []

function freshRun(): string {
	const runId = `e2e-202612130100-${randomUUID().slice(0, 8)}`

	runs.push(runId)

	return runId
}

afterEach(() => {
	for (const runId of runs.splice(0)) {
		forgetSharedFixtures(runId)
	}
})

describe('sharedFixture', () => {
	it('builds once for every file that asks at the same time, and hands each the same answer', async () => {
		const runId = freshRun()
		const build = vi.fn(async () => {
			await new Promise((resolve) => {
				setTimeout(resolve, 50)
			})

			return {
				organization_id: 'org_1',
			}
		})

		const answers = await Promise.all([
			sharedFixture(runId, 'partner-free', build),
			sharedFixture(runId, 'partner-free', build),
			sharedFixture(runId, 'partner-free', build),
		])

		expect(build).toHaveBeenCalledTimes(1)
		expect(answers).toEqual([
			{
				organization_id: 'org_1',
			},
			{
				organization_id: 'org_1',
			},
			{
				organization_id: 'org_1',
			},
		])
	})

	it('keeps each name and each run apart', async () => {
		const first = freshRun()
		const second = freshRun()

		await expect(
			sharedFixture(first, 'one', async () => 'first one'),
		).resolves.toBe('first one')
		await expect(
			sharedFixture(first, 'two', async () => 'first two'),
		).resolves.toBe('first two')
		await expect(
			sharedFixture(second, 'one', async () => 'second one'),
		).resolves.toBe('second one')
	})

	it('fails every file that waits on a build that failed, with its message', async () => {
		const runId = freshRun()
		const failing = sharedFixture(runId, 'broken', async () => {
			await new Promise((resolve) => {
				setTimeout(resolve, 30)
			})

			throw new Error('the seed answered 500')
		})
		const waiting = sharedFixture(runId, 'broken', async () => 'never built')

		await expect(failing).rejects.toThrow('the seed answered 500')
		await expect(waiting).rejects.toThrow(
			'the shared fixture broken failed to build in another file: the seed answered 500',
		)
	})

	it('builds again on a retry after a build that failed', async () => {
		const runId = freshRun()

		await expect(
			sharedFixture(runId, 'flaky', async () => {
				throw new Error('the seed answered 500')
			}),
		).rejects.toThrow('the seed answered 500')
		await expect(
			sharedFixture(runId, 'flaky', async () => 'built on the retry'),
		).resolves.toBe('built on the retry')
	})

	it('gives up on a claim nobody answers, and refuses a name it cannot keep on disk', async () => {
		const runId = freshRun()
		const stuck = sharedFixture(
			runId,
			'stuck',
			() => new Promise<never>(() => undefined),
		)

		void stuck
		await expect(
			sharedFixture(runId, 'stuck', async () => 'never', {
				timeoutMilliseconds: 150,
			}),
		).rejects.toThrow('was not built in time')
		await expect(
			sharedFixture(runId, '../escape', async () => 'never'),
		).rejects.toThrow('lowercase letters, digits and dashes')
	})

	it('answers null for a build that answers nothing, and reads any reason a build rejected with', async () => {
		const runId = freshRun()

		await expect(
			sharedFixture(runId, 'nothing', async () => undefined),
		).resolves.toBeNull()

		const failing = sharedFixture(runId, 'rejected', () =>
			Promise.reject('no owner'),
		)

		await expect(failing).rejects.toBe('no owner')
		expect(
			readFileSync(join(sharedFixturesOf(runId), 'rejected.error'), 'utf8'),
		).toBe('no owner')
	})

	it('never takes a folder it cannot write for a fixture another file builds', async () => {
		const runId = freshRun()

		mkdirSync(sharedFixturesOf(runId), {
			recursive: true,
		})
		chmodSync(sharedFixturesOf(runId), 0o500)

		try {
			await expect(
				sharedFixture(runId, 'locked', async () => 'never', {
					timeoutMilliseconds: 0,
				}),
			).rejects.toMatchObject({
				code: 'EACCES',
			})
		} finally {
			chmodSync(sharedFixturesOf(runId), 0o700)
		}
	})

	it('is forgotten with the run', async () => {
		const runId = freshRun()

		await sharedFixture(runId, 'kept', async () => 1)
		expect(existsSync(sharedFixturesOf(runId))).toBe(true)

		forgetSharedFixtures(runId)

		expect(existsSync(sharedFixturesOf(runId))).toBe(false)
		await expect(sharedFixture(runId, 'kept', async () => 2)).resolves.toBe(2)
	})
})
