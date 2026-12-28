import { describe, expect, it } from 'vitest'

import {
	e164Of,
	isTestPhone,
	isTestPhoneOf,
	TEST_PHONE_AREA_CODES,
	TEST_PHONE_RANGES,
	TEST_RUN_PHONE_COUNT,
	testPhoneAt,
	testPhoneOf,
	testPhonePrefixesOfRange,
} from '@/support/test-run-phones.js'

describe('the fiction block the runs share', () => {
	it('takes every NXX area code but the N11 service codes', () => {
		expect(TEST_PHONE_AREA_CODES).toHaveLength(792)
		expect(TEST_PHONE_AREA_CODES).not.toContain('211')
		expect(TEST_PHONE_AREA_CODES).not.toContain('911')
		expect(TEST_PHONE_AREA_CODES[0]).toBe('200')
		expect(TEST_PHONE_AREA_CODES.at(-1)).toBe('999')
	})

	it('splits into 19 disjoint ranges of 4000 numbers', () => {
		const prefixes = Array.from(
			{
				length: TEST_PHONE_RANGES,
			},
			(_, range) => testPhonePrefixesOfRange(range),
		)

		expect(TEST_PHONE_RANGES).toBe(19)
		expect(TEST_RUN_PHONE_COUNT).toBe(4000)
		expect(prefixes.every((range) => range.length === 40)).toBe(true)
		expect(new Set(prefixes.flat()).size).toBe(760)
	})
})

describe('a number of a range', () => {
	const prefixes = testPhonePrefixesOfRange(1)

	it('is the prefix and two digits, E.164, in order', () => {
		// Range 1: area codes 241 to 280 — 211 (a service code) left range 0 one short.
		expect(prefixes[0]).toBe('+124155501')
		expect(prefixes[1]).toBe('+124255501')
		expect(testPhoneAt(prefixes, 0)).toBe('+12415550100')
		expect(testPhoneAt(prefixes, 42)).toBe('+12415550142')
		expect(testPhoneAt(prefixes, 100)).toBe(`${prefixes[1]}00`)
		expect(testPhoneAt(prefixes, 3999)).toBe(`${prefixes[39]}99`)
	})

	it.each([
		-1,
		4000,
		1.5,
	])('refuses %s, outside it', (index) => {
		expect(() => testPhoneAt(prefixes, index)).toThrow(RangeError)
	})

	it('is recognized written any way, and nothing else is', () => {
		expect(isTestPhoneOf(prefixes, '+1 (241) 555-0142')).toBe(true)
		expect(isTestPhoneOf(prefixes, '12415550142')).toBe(true)
		expect(isTestPhoneOf(prefixes, '+124155501420')).toBe(false)
		expect(isTestPhoneOf(prefixes, '+12415550242')).toBe(false)
		expect(isTestPhoneOf(prefixes, 'ana@acme.test')).toBe(false)
	})

	it('reads E.164 out of what a person types', () => {
		expect(e164Of(' +55 (11) 98765-4321 ')).toBe('+5511987654321')
		expect(e164Of('ana@acme.test')).toBeUndefined()
		expect(e164Of('+0123')).toBeUndefined()
	})
})

describe('the phone of a person a factory makes', () => {
	it('is the same for the same address, and another for another', () => {
		const phone = testPhoneOf('e2e+dev-run-ana@e2e.acme.test')

		expect(phone).toMatch(/^\+1555\d{7}$/u)
		expect(testPhoneOf('e2e+dev-run-ana@e2e.acme.test')).toBe(phone)
		expect(testPhoneOf('e2e+dev-run-bia@e2e.acme.test')).not.toBe(phone)
	})

	it.each([
		{
			isTest: true,
			phone: testPhoneOf('e2e+dev-run-ana@e2e.acme.test'),
		},
		{
			isTest: true,
			phone: testPhoneAt(testPhonePrefixesOfRange(3), 7),
		},
		{
			isTest: false,
			phone: '+5511987654321',
		},
		{
			isTest: false,
			phone: '+12125552042',
		},
	])('tells $phone from a real one: $isTest', ({ isTest, phone }) => {
		expect(isTestPhone(phone)).toBe(isTest)
	})
})
