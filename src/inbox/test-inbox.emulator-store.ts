import { Logger } from '@nestjs/common'

import {
	decodeTestMessage,
	encodeTestMessage,
	mailboxOf,
	renderTestInboxMessage,
	runMarkedMessageId,
	TEST_MESSAGE_HEADER,
	type TestInboxWhatsApp,
	testInboxKey,
	testInboxWhatsAppEntry,
} from '@/inbox/test-inbox.message.js'
import type { TestInboxStore } from '@/inbox/test-inbox.store.js'

/** One message the emulator's SES sent, as `GET /_aws/ses` answers it (Floci, LocalStack). */
type EmulatorSesMessage = {
	Id?: string
	Source?: string
	Destination?: {
		BccAddresses?: string[]
		CcAddresses?: string[]
		ToAddresses?: string[]
	}
	Subject?: string
	Body?: {
		html_part?: string
		text_part?: string
	}
	/** The extra headers the sender set: Floci keeps them. */
	Headers?: {
		Name?: string
		Value?: string
	}[]
	Timestamp?: string
}

/** What the emulator's SES answers on `GET /_aws/ses`. */
type EmulatorSesMessages = {
	messages?: EmulatorSesMessage[]
}

/** The part of `fetch` the store calls. */
export type EmulatorFetch = (
	url: string,
	init?: {
		method?: 'DELETE' | 'GET'
		signal?: AbortSignal
	},
) => Promise<{
	json(): Promise<unknown>
	ok: boolean
	status: number
}>

/** How long one read of the emulator's mailbox may take. */
const EMULATOR_READ_MILLISECONDS = 5000

/** A host on this machine, or a docker service name (one label, no dot). */
function isLocalHost(hostname: string): boolean {
	const host = hostname.replace(/^\[|\]$/gu, '').toLowerCase()

	return (
		host === 'localhost' ||
		host === '::1' ||
		/^127(?:\.\d{1,3}){3}$/u.test(host) ||
		/^[a-z0-9-]+$/u.test(host)
	)
}

/**
 * The emulator's endpoint as an origin, or an error: the test inbox reads
 * the mailbox of a local AWS emulator, never of AWS.
 */
export function emulatorOrigin(endpoint: string): string {
	let url: URL

	try {
		url = new URL(endpoint)
	} catch {
		throw new Error(
			`[TestInbox] inbox.emulator ${endpoint} is not a URL — it names the local AWS emulator (AWS_ENDPOINT_URL)`,
		)
	}

	const local =
		(url.protocol === 'http:' || url.protocol === 'https:') &&
		url.username === '' &&
		url.password === '' &&
		isLocalHost(url.hostname)

	if (!local) {
		throw new Error(
			`[TestInbox] inbox.emulator ${url.origin} is not on this machine or a docker service — the test inbox reads a local emulator's SES, never AWS`,
		)
	}

	return url.origin
}

/** A header value on one line: a CR or LF would start another header. */
function oneLine(value: string): string {
	return value.replace(/[\r\n]+/gu, ' ')
}

/** When the emulator sent a message, to the millisecond (Floci answers nanoseconds). */
function sentAtOf(message: EmulatorSesMessage): Date {
	const sentAt = new Date(message.Timestamp ?? '')

	return Number.isNaN(sentAt.getTime()) ? new Date(0) : sentAt
}

/** Every mailbox a message went to (`to`, `cc` and `bcc`), once each. */
function recipientsOf(message: EmulatorSesMessage): string[] {
	const destination = message.Destination ?? {}

	return [
		...new Set(
			[
				...(destination.ToAddresses ?? []),
				...(destination.CcAddresses ?? []),
				...(destination.BccAddresses ?? []),
			].map(mailboxOf),
		),
	]
}

/**
 * The domain of the mailbox `nestjs-notifications` files a WhatsApp number's
 * message under on the emulator's SES (`WHATSAPP_EMULATOR_DOMAIN`), spelled
 * here so the lib stays an optional peer: `<digits>@whatsapp.invalid`.
 */
export const WHATSAPP_EMULATOR_DOMAIN = 'whatsapp.invalid'

/** What joins a run's id and the emulator's message id in a WhatsApp message's key. */
const RUN_MARK = '~'

/**
 * The emulator's message id a key was filed under:
 * `…/<sent at, ISO>-<id>.eml`, or `…-<run id>~<id>.eml` for a WhatsApp
 * message, whose key names its run.
 */
function messageIdOfKey(key: string): string | undefined {
	const name = key.slice(key.lastIndexOf('/') + 1)
	const filed = /^\d{4}-\d{2}-\d{2}T[^-]*Z-(.+)\.eml$/u.exec(name)?.[1]

	return filed?.slice(filed.indexOf(RUN_MARK) + 1)
}

/** The number of a WhatsApp mailbox on the emulator (`<digits>@whatsapp.invalid`), or undefined. */
function whatsAppNumberOfMailbox(address: string): string | undefined {
	const suffix = `@${WHATSAPP_EMULATOR_DOMAIN}`

	return address.endsWith(suffix) ? address.slice(0, -suffix.length) : undefined
}

/** The message the local inbox kept, from the body it was filed with; undefined for anything else. */
function keptWhatsAppOf(
	message: EmulatorSesMessage,
): TestInboxWhatsApp | undefined {
	try {
		const kept: unknown = JSON.parse(message.Body?.text_part ?? '')
		const candidate = kept as Partial<TestInboxWhatsApp>
		const isKept =
			typeof kept === 'object' &&
			kept !== null &&
			typeof candidate.template === 'string' &&
			typeof candidate.name === 'string' &&
			typeof candidate.language === 'string' &&
			typeof candidate.locale === 'string' &&
			typeof candidate.to === 'string' &&
			typeof candidate.metadata === 'object' &&
			candidate.metadata !== null

		return isKept ? (kept as TestInboxWhatsApp) : undefined
	} catch {
		return undefined
	}
}

/**
 * A WhatsApp message `nestjs-notifications` filed on the emulator, as the test
 * inbox files one it keeps itself (`keepWhatsApp`): the same key —
 * `inbox/<digits>/<sent at>-<run id>~<id>.eml` — and the same text. A
 * message outside a run, or a body that is not one, is not filed.
 */
function filedWhatsApp(
	message: EmulatorSesMessage & {
		Id: string
	},
):
	| [
			string,
			string,
	  ]
	| undefined {
	const kept = keptWhatsAppOf(message)
	const entry = kept === undefined ? undefined : testInboxWhatsAppEntry(kept)

	if (entry === undefined) {
		return undefined
	}

	const messageId = runMarkedMessageId(entry.runId, message.Id)
	const sentAt = sentAtOf(message)

	return [
		testInboxKey(entry.number, sentAt, messageId),
		renderTestInboxMessage({
			message: entry.message,
			messageId,
			receivedAt: sentAt,
			subject: entry.subject,
		}),
	]
}

/**
 * The value of the test header with what the emulator rendered added — its
 * `from`, `subject`, `html` and `text`, and the recipient it was filed
 * under as `to` — as the test inbox keeps a rendered email itself
 * (`keepEmail`): the rendered fields over the carried ones, so a template
 * property named `from`, `subject`, `html`, `text` or `to` is answered as
 * rendered. A test reads the body a person would have read. A value that
 * does not decode is answered as it came.
 */
function carriedWithRendered(
	message: EmulatorSesMessage,
	value: string,
	address: string,
): string {
	const carried = decodeTestMessage(value)

	if (carried === undefined) {
		return value
	}

	const rendered: Record<string, string> = {}

	if (message.Source !== undefined) {
		rendered.from = message.Source
	}

	if (message.Subject !== undefined) {
		rendered.subject = message.Subject
	}

	if (message.Body?.html_part !== undefined) {
		rendered.html = message.Body.html_part
	}

	if (message.Body?.text_part !== undefined) {
		rendered.text = message.Body.text_part
	}

	return encodeTestMessage({
		...carried,
		...rendered,
		to: address,
	})
}

/**
 * A message the emulator's SES sent, as the RFC 5322 text SES writes for
 * what it receives on a stage — the headers the sender set included — so
 * one parser reads both. The test header also carries the body the
 * emulator rendered ({@link carriedWithRendered}).
 */
export function renderEmulatorSesMessage(
	message: EmulatorSesMessage,
	address: string,
): string {
	const testHeader = TEST_MESSAGE_HEADER.toLowerCase()
	const lines = [
		`Message-ID: <${oneLine(message.Id ?? '')}@emulator-ses.turystack>`,
		`Date: ${sentAtOf(message).toUTCString()}`,
		`From: ${oneLine(message.Source ?? '')}`,
		`To: ${address}`,
		`Subject: ${oneLine(message.Subject ?? '')}`,
		...(message.Headers ?? []).flatMap((header) => {
			if (!header.Name) {
				return []
			}

			const value =
				header.Name.toLowerCase() === testHeader
					? carriedWithRendered(message, header.Value ?? '', address)
					: (header.Value ?? '')

			return [
				`${oneLine(header.Name)}: ${oneLine(value)}`,
			]
		}),
		'MIME-Version: 1.0',
		'Content-Type: text/plain; charset=utf-8',
		'',
		message.Body?.text_part ?? '',
		'',
	]

	return lines.join('\r\n')
}

/**
 * The test inbox on a developer machine and the local E2E target: the
 * messages the e-mail worker on the local emulator (`pnpm infra:local`)
 * sent through the emulator's SES, read from its `GET /_aws/ses`.
 *
 * The emulator keeps the headers a message was sent with (Floci does), so
 * each delivered message carries its own JSON in `X-Turystack-Test-Message`
 * — the template and properties the use-case passed — exactly as a stage's
 * received message does. A message is matched by its own content, never by
 * how many were requested or delivered: a request that was never delivered
 * (a rollback, a send that failed, two requests the worker deduplicated)
 * leaves no trace here, and two deliveries that finish out of order each
 * answer their own code. Nothing is kept in this process.
 *
 * A delivery to a test address without the header (an emulator that drops
 * extra headers) is answered as a foreign sender's — `from` and `subject`,
 * never a code — and the store warns once: such an emulator cannot serve the
 * test inbox.
 *
 * WhatsApp takes the same path: with `WHATSAPP_DELIVERY=local` on the
 * emulator, `nestjs-notifications` files each message its local inbox keeps on
 * the emulator's SES, to `<digits>@whatsapp.invalid`, the kept message as
 * its body. A message sent inside a run is filed here under its number —
 * `inbox/<digits>/<sent at>-<run id>~<id>.eml` — with the text the test
 * inbox writes for one it keeps itself (`keepWhatsApp`); one outside a run
 * is not filed.
 *
 * Read-only but for cleanup: `write` refuses (only the senders file there), and
 * `remove` deletes the listed messages from the emulator by id
 * (`DELETE /_aws/ses?id=`), so a run's purge clears what it sent.
 */
export class EmulatorSesTestInboxStore implements TestInboxStore {
	readonly name = 'emulator-ses'
	readonly readOnly = true
	private readonly origin: string
	private readonly logger = new Logger('TestInbox')
	private warnedHeaderless = false

	constructor(
		endpoint: string,
		private readonly fetchMailbox: EmulatorFetch = fetch,
	) {
		this.origin = emulatorOrigin(endpoint)
	}

	/** The key of every message under `prefix`, one per recipient, sorted. */
	async list(prefix: string): Promise<string[]> {
		return [
			...(await this.filed()).keys(),
		]
			.filter((key) => key.startsWith(prefix))
			.sort()
	}

	async read(key: string): Promise<string | undefined> {
		const id = messageIdOfKey(key)

		if (id === undefined) {
			return undefined
		}

		return (await this.filed(id)).get(key)?.()
	}

	async write(key: string): Promise<void> {
		throw new Error(
			`[TestInbox] the emulator's SES is read-only for the test inbox: only the senders file there — the e-mail worker, and the local WhatsApp inbox of nestjs-notifications (refused ${key})`,
		)
	}

	/** Deletes the keys' messages from the emulator, each id once — never without an id. */
	async remove(keys: readonly string[]): Promise<void> {
		const ids = new Set(
			keys.flatMap((key) => {
				const id = messageIdOfKey(key)

				return id
					? [
							id,
						]
					: []
			}),
		)

		for (const id of ids) {
			const response = await this.fetchMailbox(
				`${this.origin}/_aws/ses?id=${encodeURIComponent(id)}`,
				{
					method: 'DELETE',
					signal: AbortSignal.timeout(EMULATOR_READ_MILLISECONDS),
				},
			)

			// 404: already gone (another cleanup got there first) — removed all the same.
			if (!response.ok && response.status !== 404) {
				throw new Error(
					`[TestInbox] the emulator's SES at ${this.origin}/_aws/ses did not delete message ${id}: it answered ${response.status}`,
				)
			}
		}
	}

	/**
	 * The emulator's messages (one, with `id`), filed by key, each rendered
	 * only when read: a listing (`list`, polled while a test waits for a
	 * delivery) never renders a body.
	 */
	private async filed(id?: string): Promise<Map<string, () => string>> {
		const query = id === undefined ? '' : `?id=${encodeURIComponent(id)}`
		const response = await this.fetchMailbox(
			`${this.origin}/_aws/ses${query}`,
			{
				signal: AbortSignal.timeout(EMULATOR_READ_MILLISECONDS),
			},
		)

		if (!response.ok) {
			throw new Error(
				`[TestInbox] the emulator's SES at ${this.origin}/_aws/ses answered ${response.status} — is it running (pnpm docker:up)?`,
			)
		}

		const { messages = [] } = (await response.json()) as EmulatorSesMessages
		const filed = new Map<string, () => string>()

		for (const message of messages) {
			if (!message.Id || (id !== undefined && message.Id !== id)) {
				continue
			}

			const recipients = recipientsOf(message)
			const toWhatsApp = recipients.some(
				(address) => whatsAppNumberOfMailbox(address) !== undefined,
			)

			if (toWhatsApp) {
				const whatsApp = filedWhatsApp({
					...message,
					Id: message.Id,
				})

				if (whatsApp) {
					const [key, text] = whatsApp

					filed.set(key, () => text)
				}

				continue
			}

			this.warnIfHeaderless(message, recipients)

			for (const address of recipients) {
				filed.set(testInboxKey(address, sentAtOf(message), message.Id), () =>
					renderEmulatorSesMessage(message, address),
				)
			}
		}

		return filed
	}

	/** Once per process: a delivery to a test address that lost the test header. */
	private warnIfHeaderless(
		message: EmulatorSesMessage,
		recipients: readonly string[],
	): void {
		const wanted = TEST_MESSAGE_HEADER.toLowerCase()
		const toTestAddress = recipients.some((address) =>
			address.startsWith('e2e+'),
		)
		const carries = (message.Headers ?? []).some(
			(header) => header.Name?.toLowerCase() === wanted,
		)

		if (this.warnedHeaderless || !toTestAddress || carries) {
			return
		}

		this.warnedHeaderless = true
		this.logger.warn(
			`the emulator's SES at ${this.origin} delivered message ${message.Id} to a test address without ${TEST_MESSAGE_HEADER}: it drops the headers a message is sent with, so the test inbox answers its sender and subject, never its code or link`,
		)
	}
}
