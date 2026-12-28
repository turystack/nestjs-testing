import { describe, expect, it } from 'vitest'

import {
	readStageTarget,
	siteOrigin,
	workersStageOf,
} from '@/e2e/stage-target.js'

const STAGE = {
	API_URL: 'https://api.dev.acme.com/',
	AUTH_APP_URL: 'https://dev-auth.acme.com',
	BACK_OFFICE_ORIGIN: 'https://dev-back-office.acme.com',
	CONSOLE_ORIGIN: 'https://dev-console.acme.com',
	STAGE: 'dev',
	TEST_API_KEY: 'key',
}

describe('readStageTarget', () => {
	it("reads the API, its key, the stage and every site's address", () => {
		expect(readStageTarget(STAGE)).toEqual({
			apiKey: 'key',
			apiUrl: 'https://api.dev.acme.com',
			origins: {
				auth: 'https://dev-auth.acme.com',
				'back-office': 'https://dev-back-office.acme.com',
				console: 'https://dev-console.acme.com',
			},
			stage: 'dev',
		})
	})

	it('names everything missing before any request', () => {
		expect(() => readStageTarget({})).toThrow(
			'API_URL, TEST_API_KEY, STAGE not set',
		)
	})

	it('refuses a stage that is not one', () => {
		expect(() =>
			readStageTarget({
				...STAGE,
				STAGE: 'local',
			}),
		).toThrow('STAGE is "local": expected a stage of the project')
		expect(
			readStageTarget({
				...STAGE,
				STAGE: 'qa',
			}).stage,
		).toBe('qa')
	})
})

describe('siteOrigin', () => {
	it('answers the address of a site, or the variable to set', () => {
		const target = readStageTarget(STAGE)

		expect(siteOrigin(target, 'console')).toBe('https://dev-console.acme.com')
		expect(() => siteOrigin(target, 'partner')).toThrow('set PARTNER_ORIGIN')
		expect(() =>
			siteOrigin(
				{
					...target,
					origins: {},
				},
				'auth',
			),
		).toThrow('set AUTH_APP_URL')
	})
})

describe('workersStageOf', () => {
	it("answers the target's stage, or the workers' stage the environment names", () => {
		expect(
			workersStageOf(
				{
					stage: 'dev',
				},
				{},
			),
		).toBe('dev')
		expect(
			workersStageOf(
				{
					stage: 'dev',
				},
				{
					WORKERS_STAGE: '',
				},
			),
		).toBe('dev')
		expect(
			workersStageOf(
				{
					stage: 'dev',
				},
				{
					WORKERS_STAGE: 'e2e',
				},
			),
		).toBe('e2e')
	})
})
