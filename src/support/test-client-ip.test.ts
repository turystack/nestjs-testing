import { isIPv6 } from 'node:net'

import { describe, expect, it } from 'vitest'

import { isDocumentationIp, testClientIp } from '@/support/test-client-ip.js'

describe('isDocumentationIp', () => {
	it.each([
		'192.0.2.1',
		'198.51.100.255',
		'203.0.113.7',
		'2001:db8::1',
		'2001:db8:ffff:1:2:3:4:5',
	])('holds %s, which is nobody’s', (address) => {
		expect(isDocumentationIp(address)).toBe(true)
	})

	it.each([
		'192.0.3.1',
		'8.8.8.8',
		'2001:db9::1',
		'::1',
		'',
		'203.0.113.7, 8.8.8.8',
		'localhost',
	])('leaves out %j', (address) => {
		expect(isDocumentationIp(address)).toBe(false)
	})
})

describe('testClientIp', () => {
	it('is a whole IPv6 address of the documentation range, another each time', () => {
		const addresses = Array.from(
			{
				length: 20,
			},
			() => testClientIp(),
		)

		expect(new Set(addresses).size).toBe(20)
		for (const address of addresses) {
			expect(address).toMatch(/^2001:db8(?::[0-9a-f]{4}){6}$/u)
			expect(isIPv6(address)).toBe(true)
			expect(isDocumentationIp(address)).toBe(true)
		}
	})
})
