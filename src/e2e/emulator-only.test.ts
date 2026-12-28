import { describe, expect, it } from 'vitest'

import { refuseOutsideEmulator } from '@/e2e/emulator-only.js'

const EMULATOR = {
	AWS_ACCESS_KEY_ID: 'test',
	AWS_ENDPOINT_URL: 'http://127.0.0.1:4566',
	AWS_SECRET_ACCESS_KEY: 'test',
}

describe('refuseOutsideEmulator', () => {
	it.each([
		'http://127.0.0.1:4566',
		'http://localhost:4566',
	])('lets a run on %s start', (AWS_ENDPOINT_URL) => {
		expect(() =>
			refuseOutsideEmulator({
				...EMULATOR,
				AWS_ENDPOINT_URL,
			}),
		).not.toThrow()
	})

	it.each([
		[
			'no endpoint, which is AWS itself',
			{
				AWS_ENDPOINT_URL: undefined,
			},
		],
		[
			'an endpoint of AWS',
			{
				AWS_ENDPOINT_URL: 'https://sqs.us-east-1.amazonaws.com',
			},
		],
		[
			'a host that only starts like the local one',
			{
				AWS_ENDPOINT_URL: 'http://localhost.example.com',
			},
		],
		[
			'a Lambda endpoint elsewhere',
			{
				AWS_ENDPOINT_URL_LAMBDA: 'https://lambda.us-east-1.amazonaws.com',
			},
		],
		[
			'a real key',
			{
				AWS_ACCESS_KEY_ID: 'AKIA-real',
			},
		],
		[
			'a real secret',
			{
				AWS_SECRET_ACCESS_KEY: 'real',
			},
		],
		[
			'a profile',
			{
				AWS_PROFILE: 'production',
			},
		],
		[
			'a session token',
			{
				AWS_SESSION_TOKEN: 'token',
			},
		],
	])('refuses %s', (_name, variables) => {
		expect(() =>
			refuseOutsideEmulator({
				...EMULATOR,
				...variables,
			}),
		).toThrow(/only on the local emulator/u)
	})
})
