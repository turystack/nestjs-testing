import { createHash } from 'node:crypto'

/** RFC 5321: what comes before the `@` holds at most 64 characters, and address validators refuse more. */
const LOCAL_PART_LENGTH = 64
const DIGEST_LENGTH = 6

/**
 * The part of an address before the `@`: `<prefix><label>`. A long label — a
 * test file's name — is cut to what the prefix leaves, and ends in a digest
 * of the whole of it, so two long labels that start alike stay apart.
 */
export function testLocalPart(prefix: string, label: string): string {
	const room = LOCAL_PART_LENGTH - prefix.length

	if (label.length <= room) {
		return `${prefix}${label}`
	}

	const digest = createHash('sha256')
		.update(label)
		.digest('hex')
		.slice(0, DIGEST_LENGTH)
	const start = label
		.slice(0, Math.max(room - DIGEST_LENGTH - 1, 0))
		.replace(/-+$/u, '')

	return `${prefix}${start}-${digest}`
}
