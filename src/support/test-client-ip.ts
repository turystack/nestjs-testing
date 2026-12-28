import { randomBytes } from 'node:crypto'
import { BlockList, isIP } from 'node:net'

/**
 * The address ranges reserved for documentation — nobody's: IPv4
 * `192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24` (RFC 5737) and IPv6
 * `2001:db8::/32` (RFC 3849). A run's simulated client is always one of
 * them, so a test never counts against — nor locks out — a real address.
 */
const DOCUMENTATION_RANGES = new BlockList()

DOCUMENTATION_RANGES.addSubnet('192.0.2.0', 24, 'ipv4')
DOCUMENTATION_RANGES.addSubnet('198.51.100.0', 24, 'ipv4')
DOCUMENTATION_RANGES.addSubnet('203.0.113.0', 24, 'ipv4')
DOCUMENTATION_RANGES.addSubnet('2001:db8::', 32, 'ipv6')

/** Whether an address is an IP of a documentation range ({@link DOCUMENTATION_RANGES}). */
export function isDocumentationIp(value: string): boolean {
	const version = isIP(value)

	if (version === 0) {
		return false
	}

	return DOCUMENTATION_RANGES.check(value, version === 4 ? 'ipv4' : 'ipv6')
}

/**
 * A client address for one simulated person of a run: a random IPv6 of
 * `2001:db8::/32` (RFC 3849), nobody's. Sent in `x-test-client-ip`, it is the
 * `request.ip` the API reads for that request — on every target.
 */
export function testClientIp(): string {
	const digits = randomBytes(12).toString('hex')

	return `2001:db8:${digits.replace(/.{4}(?!$)/gu, '$&:')}`
}
