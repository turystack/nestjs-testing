/**
 * The phones of a run: numbers no person holds, reserved for fiction.
 *
 * The North American Numbering Plan keeps `555-0100` to `555-0199` of every
 * area code for fictional use (NANPA): no carrier assigns them, so a message
 * the product sends there never reaches anybody, and the product's own phone
 * validation (E.164) accepts them. A run's range is forty area codes of that
 * block — 4000 numbers, `+1 <area> 555-01XX` — chosen from the stage and the
 * run id, the same way every time: the test audience answers it when the
 * run opens (`phone_prefixes`), and the test mailbox reads a message to any
 * number of it.
 *
 * A person the audience's factories make has a number of their own, derived
 * from their address in the run ({@link testPhoneOf}), so a run's
 * range is only for what a test types on a screen.
 *
 * Pure: the E2E client imports it too.
 */

/** The country the run's numbers are of: NANP's, as ISO 3166-1 alpha-2, lowercase. */
export const TEST_PHONE_COUNTRY = 'us'

/** How many area codes a run's range spans. */
export const TEST_RUN_PHONE_AREA_CODES = 40

/** How many numbers each prefix holds: `01XX`, the last two digits. */
export const TEST_PHONES_PER_PREFIX = 100

/** How many numbers a run's range holds. */
export const TEST_RUN_PHONE_COUNT =
	TEST_RUN_PHONE_AREA_CODES * TEST_PHONES_PER_PREFIX

/**
 * Every area code the fiction block is taken from: `NXX`, N from 2 to 9,
 * without the `N11` service codes — 792 codes.
 */
export const TEST_PHONE_AREA_CODES: readonly string[] = Array.from(
	{
		length: 800,
	},
	(_, index) => String(200 + index),
).filter((code) => !code.endsWith('11'))

/** How many disjoint ranges the area codes make: a run takes one. */
export const TEST_PHONE_RANGES = Math.floor(
	TEST_PHONE_AREA_CODES.length / TEST_RUN_PHONE_AREA_CODES,
)

/** The prefix of one area code's fiction numbers: `+1<area>55501`, then two digits. */
export function testPhonePrefixOf(areaCode: string): string {
	return `+1${areaCode}55501`
}

/** The prefixes of one range (`0` to `TEST_PHONE_RANGES - 1`). */
export function testPhonePrefixesOfRange(range: number): string[] {
	const first = range * TEST_RUN_PHONE_AREA_CODES

	return TEST_PHONE_AREA_CODES.slice(
		first,
		first + TEST_RUN_PHONE_AREA_CODES,
	).map(testPhonePrefixOf)
}

/**
 * A phone written any way (`+1 (201) 555-0142`) as E.164 (`+12015550142`),
 * or undefined for anything that is not a number (an e-mail address).
 */
export function e164Of(value: string): string | undefined {
	const digits = value
		.trim()
		.replace(/[\s\-.()]/gu, '')
		.replace(/^\+/u, '')

	return /^[1-9]\d{7,14}$/u.test(digits) ? `+${digits}` : undefined
}

/** The area code the numbers of the factories' people are under: no carrier has it. */
const TEST_PERSON_PHONE_PREFIX = '+1555'

/** A prime just under the ten million numbers of seven digits. */
const LAST_SEVEN_DIGITS = 9_999_991

/** The phone of the person at this address of a run: the same address, the same number. */
export function testPhoneOf(address: string): string {
	const number = [
		...address,
	].reduce(
		(total, character) =>
			(total * 31 + character.charCodeAt(0)) % LAST_SEVEN_DIGITS,
		0,
	)

	return `${TEST_PERSON_PHONE_PREFIX}${String(number).padStart(7, '0')}`
}

/** Whether a phone, as the product stores it, is one the test audience gives out, whatever the run. */
export function isTestPhone(value: string): boolean {
	return /^\+1(?:555\d{7}|\d{3}55501\d{2})$/u.test(value)
}

/** Whether a phone, written any way, is a number of the range these prefixes make. */
export function isTestPhoneOf(
	prefixes: readonly string[],
	value: string,
): boolean {
	const phone = e164Of(value)

	if (phone === undefined) {
		return false
	}

	return prefixes.some(
		(prefix) => phone.startsWith(prefix) && phone.length === prefix.length + 2,
	)
}

/**
 * The `index`-th number (`0` to `prefixes × 100 - 1`) of the range these
 * prefixes make, in E.164.
 */
export function testPhoneAt(
	prefixes: readonly string[],
	index: number,
): string {
	const count = prefixes.length * TEST_PHONES_PER_PREFIX
	const valid = Number.isInteger(index) && index >= 0 && index < count

	if (!valid) {
		throw new RangeError(
			`the run's phone range holds ${count} numbers: ${index} is not one of them`,
		)
	}

	const prefix = prefixes[Math.floor(index / TEST_PHONES_PER_PREFIX)]
	const line = String(index % TEST_PHONES_PER_PREFIX).padStart(2, '0')

	return `${prefix}${line}`
}
