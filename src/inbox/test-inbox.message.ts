import type { TestSentMessage } from '@/test-audience.types.js'

/**
 * The header a message of the test inbox carries its sender's JSON in,
 * base64: what `GET /test/runs/{run_id}/messages` answers. The test
 * audience's `EMAIL_HEADERS` provider adds it only to an email to a test
 * run's address (`testRunEmailHeaders`), so a customer's email never
 * carries it.
 */
export const TEST_MESSAGE_HEADER = 'X-Turystack-Test-Message'

/** `ana@acme.com` of `'Ana <ana@Acme.com>'`: the mailbox, trimmed and lowercased. */
export function mailboxOf(address: string): string {
	const bare = /<([^>]*)>/u.exec(address)?.[1] ?? address

	return bare.trim().toLowerCase()
}

/** Where the received messages live in the inbox, by address. */
export const TEST_INBOX_PREFIX = 'inbox/'

/**
 * Where SES's receipt rule writes a raw message, by message id; the
 * infra's indexer copies it to {@link testInboxKey}.
 */
export const TEST_INBOX_RAW_PREFIX = 'raw/'

/** The folder of one address: `inbox/<address, lowercase>/`. */
export function testInboxPrefixOf(address: string): string {
	return `${TEST_INBOX_PREFIX}${address.trim().toLowerCase()}/`
}

/**
 * One message's key: `inbox/<address>/<received at, ISO>-<message id>.eml`.
 * The infra's indexer spells the same key for what SES receives, so keys
 * sort by arrival inside an address's folder, oldest first.
 */
export function testInboxKey(
	address: string,
	receivedAt: Date,
	messageId: string,
): string {
	return `${testInboxPrefixOf(address)}${receivedAt.toISOString()}-${messageId}.eml`
}

/** The address a key belongs to, or undefined for a key outside `inbox/`. */
export function addressOfTestInboxKey(key: string): string | undefined {
	if (!key.startsWith(TEST_INBOX_PREFIX)) {
		return undefined
	}

	const rest = key.slice(TEST_INBOX_PREFIX.length)
	const slash = rest.indexOf('/')

	return slash > 0 ? rest.slice(0, slash) : undefined
}

/** When a key's message was received, from its name; undefined for a key of another shape. */
export function receivedAtOfTestInboxKey(key: string): Date | undefined {
	const name = key.slice(key.lastIndexOf('/') + 1)
	const stamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)-/u.exec(
		name,
	)?.[1]
	const receivedAt = stamp ? new Date(stamp) : undefined

	return receivedAt && !Number.isNaN(receivedAt.getTime())
		? receivedAt
		: undefined
}

/** The header value a sender adds: the message as JSON, in base64. */
export function encodeTestMessage(message: TestSentMessage): string {
	return Buffer.from(JSON.stringify(message), 'utf8').toString('base64')
}

/**
 * A message as the test inbox stores what no transport delivered: a plain
 * RFC 5322 text, the same shape SES writes for what it receives, so both
 * are read by one parser.
 */
export function renderTestInboxMessage(options: {
	message: TestSentMessage
	messageId: string
	receivedAt: Date
	subject: string
}): string {
	const lines = [
		`Message-ID: <${options.messageId}@test-inbox.turystack>`,
		`Date: ${options.receivedAt.toUTCString()}`,
		`To: ${options.message.to}`,
		`Subject: ${options.subject.replace(/[\r\n]+/gu, ' ')}`,
		`${TEST_MESSAGE_HEADER}: ${encodeTestMessage(options.message)}`,
		'MIME-Version: 1.0',
		'Content-Type: application/json; charset=utf-8',
		'',
		JSON.stringify(options.message, null, 2),
		'',
	]

	return lines.join('\r\n')
}

/** The header block of a message, unfolded, by lowercase name; the first of each name wins. */
function headersOf(raw: string): Map<string, string> {
	const separator = /\r?\n\r?\n/u.exec(raw)
	const block = separator ? raw.slice(0, separator.index) : raw
	const headers = new Map<string, string>()
	let current: string | undefined

	for (const line of block.split(/\r?\n/u)) {
		const continued = /^[ \t]/u.test(line)

		if (continued && current !== undefined) {
			headers.set(current, `${headers.get(current) ?? ''}${line.trim()}`)

			continue
		}

		const colon = line.indexOf(':')

		if (colon <= 0) {
			current = undefined

			continue
		}

		const name = line.slice(0, colon).trim().toLowerCase()

		if (headers.has(name)) {
			current = undefined

			continue
		}

		headers.set(name, line.slice(colon + 1).trim())
		current = name
	}

	return headers
}

/** The message a {@link TEST_MESSAGE_HEADER} value carries, or undefined when it does not decode to one. */
export function decodeTestMessage(value: string): TestSentMessage | undefined {
	try {
		const decoded: unknown = JSON.parse(
			Buffer.from(value.replace(/\s+/gu, ''), 'base64').toString('utf8'),
		)
		const isMessage =
			typeof decoded === 'object' &&
			decoded !== null &&
			typeof (decoded as TestSentMessage).to === 'string'

		return isMessage ? (decoded as TestSentMessage) : undefined
	} catch {
		return undefined
	}
}

/** The body of a message or MIME part: what follows its header block, or undefined when it has none. */
function bodyOf(raw: string): string | undefined {
	const separator = /\r?\n\r?\n/u.exec(raw)

	return separator
		? raw.slice(separator.index + separator[0].length)
		: undefined
}

/** A parameter of a header value (`boundary`, `charset`), quoted or not. */
function parameterOf(value: string, name: string): string | undefined {
	const match = new RegExp(
		`;\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`,
		'iu',
	).exec(value)

	return match?.[1] ?? match?.[2]
}

/** The bytes of a quoted-printable text (RFC 2045): soft breaks dropped, `=XX` decoded. */
function quotedPrintableBytes(text: string): Buffer {
	const unfolded = text.replace(/=\r?\n/gu, '')
	const bytes: number[] = []

	for (let at = 0; at < unfolded.length; at += 1) {
		const hex = unfolded.slice(at + 1, at + 3)

		if (unfolded[at] === '=' && /^[0-9A-Fa-f]{2}$/u.test(hex)) {
			bytes.push(Number.parseInt(hex, 16))
			at += 2

			continue
		}

		bytes.push(...Buffer.from(unfolded[at] ?? '', 'utf8'))
	}

	return Buffer.from(bytes)
}

/** A part's body decoded by its transfer encoding and charset (UTF-8 unless Latin-1 is named). */
function decodedBody(body: string, headers: Map<string, string>): string {
	const encoding = (
		headers.get('content-transfer-encoding') ?? ''
	).toLowerCase()
	const charset = (
		parameterOf(headers.get('content-type') ?? '', 'charset') ?? 'utf-8'
	).toLowerCase()
	const bytes =
		encoding === 'base64'
			? Buffer.from(body.replace(/\s+/gu, ''), 'base64')
			: encoding === 'quoted-printable'
				? quotedPrintableBytes(body)
				: Buffer.from(body, 'utf8')
	const latin1 = charset === 'iso-8859-1' || charset === 'latin1'

	return bytes.toString(latin1 ? 'latin1' : 'utf8')
}

/**
 * The first `text/html` and `text/plain` of a message (RFC 2045/2046), down
 * every `multipart/*` — what SES writes to a stage's bucket — so a test
 * reads the body a person would have read. Attachments, empty bodies and
 * parts without a `Content-Type` are skipped.
 */
function renderedPartsOf(raw: string): {
	html?: string
	text?: string
} {
	const headers = headersOf(raw)
	const contentType = headers.get('content-type')

	// A message or part that names no type is not read as a body: the test
	// inbox's own messages, and a header block parsed alone, carry none.
	if (contentType === undefined) {
		return {}
	}

	const type = (contentType.split(';')[0] ?? '').trim().toLowerCase()
	const attachment = (headers.get('content-disposition') ?? '')
		.toLowerCase()
		.startsWith('attachment')
	const body = bodyOf(raw)

	if (attachment || body === undefined || body.trim() === '') {
		return {}
	}

	if (type.startsWith('multipart/')) {
		const boundary = parameterOf(contentType, 'boundary')

		if (boundary === undefined) {
			return {}
		}

		const found: {
			html?: string
			text?: string
		} = {}
		const parts = body.split(`--${boundary}`).slice(1)

		for (const part of parts) {
			if (part.startsWith('--')) {
				break
			}

			const inner = renderedPartsOf(part.replace(/^\r?\n/u, ''))

			found.html ??= inner.html
			found.text ??= inner.text
		}

		return found
	}

	if (type === 'text/html') {
		return {
			html: decodedBody(body, headers),
		}
	}

	if (type === 'text/plain') {
		return {
			text: decodedBody(body, headers),
		}
	}

	return {}
}

/**
 * What the test mailbox answers for one stored message: the sender's JSON
 * when it carries {@link TEST_MESSAGE_HEADER}, otherwise who it came from
 * and its subject — a message some other sender wrote to the address. The
 * JSON gains the `html` and `text` of a MIME body it does not carry itself
 * (a stage's received message); what it carries stays as it is.
 */
export function parseTestInboxMessage(
	raw: string,
	address: string,
): TestSentMessage {
	const headers = headersOf(raw)
	const carried = headers.get(TEST_MESSAGE_HEADER.toLowerCase())
	const message = carried === undefined ? undefined : decodeTestMessage(carried)

	if (message) {
		const rendered = renderedPartsOf(raw)

		return {
			...(rendered.html !== undefined && {
				html: rendered.html,
			}),
			...(rendered.text !== undefined && {
				text: rendered.text,
			}),
			...message,
		}
	}

	return {
		from: headers.get('from') ?? '',
		subject: headers.get('subject') ?? '',
		to: address,
	}
}

/**
 * The metadata key a WhatsApp message sent inside a test run carries the
 * run's id in — `nestjs-notifications`' `WHATSAPP_METADATA`, which never
 * reaches Meta.
 */
export const TEST_RUN_METADATA = 'test_run'

/**
 * The metadata key a WhatsApp message sent inside a test run carries its
 * sender's JSON in, base64 — the twin of {@link TEST_MESSAGE_HEADER}.
 */
export const TEST_MESSAGE_METADATA = 'test_message'

/** What joins a run's id and a message's id in a WhatsApp message's key. */
const RUN_MARK = '~'

/** An international number's digits: 8 to 15, the first one of 1–9. */
const WHATSAPP_DIGITS = /^[1-9]\d{7,14}$/u

/**
 * The digits of a WhatsApp number — `'+55 (11) 98765-4321'` →
 * `'5511987654321'`, as `nestjs-notifications`' `toWhatsAppNumber` spells them;
 * undefined for anything else (an e-mail address among them).
 */
export function whatsAppNumberOf(value: string): string | undefined {
	const digits = value
		.trim()
		.replace(/[\s\-.()]/gu, '')
		.replace(/^\+/u, '')
	const isNumber = WHATSAPP_DIGITS.test(digits)

	return isNumber ? digits : undefined
}

/** A WhatsApp message's id in its key: the run's id, the mark, the message's. */
export function runMarkedMessageId(runId: string, messageId: string): string {
	return `${runId}${RUN_MARK}${messageId}`
}

/**
 * The run a key's message was kept for — a WhatsApp message's key names it
 * (`inbox/<digits>/<received at>-<run id>~<message id>.eml`); undefined for
 * an e-mail's key, which names none.
 */
export function runOfTestInboxKey(key: string): string | undefined {
	const name = key.slice(key.lastIndexOf('/') + 1)
	const run = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z-([^~/]+)~/u.exec(
		name,
	)?.[1]

	return run
}

/**
 * A WhatsApp message as `nestjs-notifications`' local inbox kept it
 * (`CapturedWhatsApp`): what Meta would have received, with the metadata the
 * test audience's `WHATSAPP_METADATA` provider added.
 */
export type TestInboxWhatsApp = {
	template: string
	name: string
	language: string
	locale: string
	to: string
	metadata: Readonly<Record<string, string>>
}

/** One WhatsApp message as the test inbox files it: its run, its number, what a test reads and its subject. */
export type TestInboxWhatsAppEntry = {
	runId: string
	number: string
	message: TestSentMessage
	subject: string
}

/**
 * What the test inbox files of a WhatsApp message the local inbox kept — in
 * this process (`keepWhatsApp`) or on the emulator's SES
 * (`EmulatorSesTestInboxStore`), one shape for both: the template and the
 * properties it was sent with (the test audience's metadata carried them),
 * with `channel: 'whatsapp'`, Meta's template `name`, `language` and
 * `locale`, under its number. Undefined outside a run — a customer's message
 * — or without a number.
 */
export function testInboxWhatsAppEntry(
	message: TestInboxWhatsApp,
): TestInboxWhatsAppEntry | undefined {
	const runId = message.metadata[TEST_RUN_METADATA]
	const number = whatsAppNumberOf(message.to)

	if (runId === undefined || runId === '' || number === undefined) {
		return undefined
	}

	const value = message.metadata[TEST_MESSAGE_METADATA]
	const { to: _to, ...carried } =
		value === undefined
			? {
					to: '',
				}
			: parseTestInboxMessage(`${TEST_MESSAGE_HEADER}: ${value}\r\n\r\n`, '')

	return {
		message: {
			...carried,
			channel: 'whatsapp',
			language: message.language,
			locale: message.locale,
			name: message.name,
			template: message.template,
			to: number,
		},
		number,
		runId,
		subject: `whatsapp ${message.name}`,
	}
}
