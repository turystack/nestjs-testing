import { BadRequestException } from '@nestjs/common'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { parseTestAttributes } from '@/tenant/test-attributes.js'

const schema = z.object({
	kind: z.literal('team'),
	name: z.string().min(1),
})

describe('parseTestAttributes', () => {
	it('answers the parsed attributes', () => {
		expect(
			parseTestAttributes(schema, {
				kind: 'team',
				name: 'Ana',
			}),
		).toEqual({
			kind: 'team',
			name: 'Ana',
		})
	})

	it('refuses invalid attributes with the 400 of an invalid body, each path from attributes', () => {
		let thrown: unknown

		try {
			parseTestAttributes(schema, {
				kind: 'person',
			})
		} catch (error) {
			thrown = error
		}

		expect(thrown).toBeInstanceOf(BadRequestException)
		expect((thrown as BadRequestException).getResponse()).toEqual({
			code: 'validation.invalid_payload',
			errors: [
				{
					code: 'invalid_value',
					message: 'Invalid input: expected "team"',
					path: 'attributes.kind',
				},
				{
					code: 'invalid_type',
					message: 'Invalid input: expected string, received undefined',
					path: 'attributes.name',
				},
			],
			message: 'Invalid payload',
			status_code: 400,
		})
	})
})
