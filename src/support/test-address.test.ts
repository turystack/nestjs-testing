import { describe, expect, it } from 'vitest'

import { testLocalPart } from '@/support/test-address.js'

const PREFIX = 'e2e+dev-e2e-202611231200-1a2b3c4d-'

describe('testLocalPart', () => {
	it('keeps a label that fits', () => {
		expect(testLocalPart(PREFIX, 'member')).toBe(`${PREFIX}member`)
	})

	it('cuts a long label to 64 characters, and keeps two that start alike apart', () => {
		const first = testLocalPart(PREFIX, 'journeys-session-ended-mid-sale-one')
		const second = testLocalPart(PREFIX, 'journeys-session-ended-mid-sale-two')

		expect(first.length).toBeLessThanOrEqual(64)
		expect(first).toMatch(/-journeys-session-\S*-[0-9a-f]{6}$/u)
		expect(second).not.toBe(first)
		expect(testLocalPart(PREFIX, 'journeys-session-ended-mid-sale-one')).toBe(
			first,
		)
	})
})
