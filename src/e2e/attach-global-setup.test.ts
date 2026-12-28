import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TestProject } from 'vitest/node'

import setup from '@/e2e/attach-global-setup.js'
import { writeStandingEnvironment } from '@/e2e/standing-environment.js'

const projectWith = (provide?: Record<string, unknown>) =>
	({
		config: {
			provide,
		},
	}) as unknown as TestProject

describe('the global setup of an attached run', () => {
	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
	})

	it('hands the run the environment of the standing file its config provides', async () => {
		vi.spyOn(console, 'info').mockImplementation(() => undefined)
		vi.stubEnv('API_URL', 'http://before')
		vi.stubEnv('FROM_STANDING_SETUP', 'before')

		const directory = mkdtempSync(join(tmpdir(), 'e2e-attach-'))
		const file = join(directory, 'standing.json')
		const server = createServer((_request, response) => response.end('ok'))

		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
		const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

		writeStandingEnvironment(file, {
			apiUrl,
			environment: {
				FROM_STANDING_SETUP: 'yes',
			},
			pid: process.pid,
			startedAt: '2026-12-16T10:00:00.000Z',
		})

		try {
			await setup(
				projectWith({
					standingEnvironmentFile: file,
				}),
			)

			expect(process.env.API_URL).toBe(apiUrl)
			expect(process.env.FROM_STANDING_SETUP).toBe('yes')
		} finally {
			await new Promise((resolve) => server.close(resolve))
			rmSync(directory, {
				recursive: true,
			})
		}
	})

	it.each([
		undefined,
		{
			standingEnvironmentFile: '',
		},
	])('refuses a config that names no standing file: %j', async (provide) => {
		await expect(setup(projectWith(provide))).rejects.toThrow(
			'[e2eConfig] an attached run needs the standing environment file',
		)
	})
})
