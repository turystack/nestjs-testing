import { randomUUID } from 'node:crypto'

import { Inject, Injectable } from '@nestjs/common'
import { ClockService } from '@turystack/nestjs-context'

import { TEST_INBOX_STORE } from '@/test-audience.constants.js'
import type {
	TestMessageSource,
	TestResourceCleaner,
	TestResourcePurge,
	TestSentMessage,
} from '@/test-audience.types.js'

import { RegisterTestResourceCleaner } from '@/cleaners/test-resource-cleaners.js'
import {
	addressOfTestInboxKey,
	mailboxOf,
	parseTestInboxMessage,
	receivedAtOfTestInboxKey,
	renderTestInboxMessage,
	runMarkedMessageId,
	runOfTestInboxKey,
	TEST_INBOX_PREFIX,
	TEST_MESSAGE_HEADER,
	type TestInboxWhatsApp,
	testInboxKey,
	testInboxPrefixOf,
	testInboxWhatsAppEntry,
	whatsAppNumberOf,
} from '@/inbox/test-inbox.message.js'
import type { TestInboxStore } from '@/inbox/test-inbox.store.js'
import { RegisterTestMessageSource } from '@/messages/test-message-sources.js'
import { TestTenants } from '@/tenant/test-tenants.js'

export type { TestInboxWhatsApp } from '@/inbox/test-inbox.message.js'

/** An address of any test run, of any stage: `e2e+…`. */
const TEST_ADDRESS = /^e2e\+/u

/** How many parsed messages a process remembers: the most recently read. */
const PARSED_KEPT = 1000

/**
 * An email as the in-memory transport of `nestjs-notifications` kept it (`CapturedEmail`):
 * rendered, with the headers it was sent with — the test audience's among
 * them.
 */
export type TestInboxEmail = {
	template: string
	subject: string
	html: string
	text: string
	locale: string
	from: string
	to: readonly string[]
	cc: readonly string[]
	bcc: readonly string[]
	headers: Readonly<Record<string, string>>
}

/** The template and properties the test audience's header carried, or nothing. */
function carriedOf(email: TestInboxEmail): Record<string, unknown> {
	const wanted = TEST_MESSAGE_HEADER.toLowerCase()
	const value = Object.entries(email.headers).find(
		([name]) => name.toLowerCase() === wanted,
	)?.[1]

	if (value === undefined) {
		return {}
	}

	const { to: _to, ...carried } = parseTestInboxMessage(
		`${TEST_MESSAGE_HEADER}: ${value}\r\n\r\n`,
		'',
	)

	return carried
}

/**
 * The test inbox: one mailbox for every task of the API, read the same way
 * on every target (`GET /test/runs/{run_id}/messages`).
 *
 * - On a stage the store is the bucket SES receives `@<TEST_EMAIL_DOMAIN>`
 *   into: `nestjs-notifications` sends to the run's address with the test
 *   audience's headers (`EMAIL_HEADERS`), so the message carries the JSON a
 *   test reads.
 * - On a developer machine and the local target, the e-mail worker on the
 *   local emulator delivers through its SES, which keeps the headers a
 *   message is sent with: the store reads the emulator's `GET /_aws/ses`
 *   (`EmulatorSesTestInboxStore`) and each delivered message carries its
 *   own JSON, as on a stage — matched by content, never by count.
 * - Where a process renders without a sender address (`nestjs-notifications` in
 *   memory: a test), the rendered email is written here as it is kept
 *   ({@link keepEmail}), in the same shape.
 * - A WhatsApp message `nestjs-notifications` keeps in its local inbox
 *   (`WHATSAPP_DELIVERY=local`) inside a run is answered under its number
 *   (`?to=+5511…`): on the local emulator the lib files it on the
 *   emulator's SES, read as the e-mail is; in a process without it, it is
 *   written here ({@link keepWhatsApp}).
 *
 * It is the cleaner of what it holds, too: `DELETE /test/runs/{run_id}`
 * removes the messages to the run's addresses, and the Test Sweeper every
 * test address's older than its cut (the stage bucket also expires them in
 * 7 days).
 */
@RegisterTestMessageSource()
@RegisterTestResourceCleaner()
@Injectable()
export class TestInbox implements TestMessageSource, TestResourceCleaner {
	readonly provider = 'test-inbox'
	/**
	 * A stored message never changes, so what was read once is not read
	 * again — while the store still lists it. Bounded: the
	 * {@link PARSED_KEPT} most recently read, and a key the store no longer
	 * lists for its address (the bucket expired it, another task purged it)
	 * is forgotten on the next read of that address.
	 */
	private readonly parsed = new Map<string, TestSentMessage>()
	/** The last time this process kept a message: keys sort by it, so it only grows. */
	private lastKeptAt = 0

	constructor(
		@Inject(TEST_INBOX_STORE)
		private readonly store: TestInboxStore,
		@Inject(TestTenants)
		private readonly testTenants: TestTenants,
		@Inject(ClockService)
		private readonly clockService: ClockService,
	) {}

	/**
	 * Whether this inbox keeps what a process captures — false on a store only
	 * the senders file into (the local emulator's SES), where the local
	 * WhatsApp inbox files each message itself.
	 */
	get keepsMessages(): boolean {
		return this.store.readOnly !== true
	}

	/**
	 * Keeps a rendered email that was not delivered, once for each address of
	 * a run of this stage it went to (`to`, `cc` or `bcc`), and answers how
	 * many it kept. A customer's address is never kept. What a test reads is
	 * the template and the properties it was sent with — the test audience's
	 * header carried them — with `subject`, `html`, `text`, `locale` and
	 * `from` as rendered.
	 */
	async keepEmail(email: TestInboxEmail): Promise<number> {
		const addresses = [
			...new Set(
				[
					...email.to,
					...email.cc,
					...email.bcc,
				].map(mailboxOf),
			),
		].filter((address) => this.testTenants.runOfAddress(address) !== undefined)
		const carried = carriedOf(email)

		for (const address of addresses) {
			await this.write(
				{
					...carried,
					from: email.from,
					html: email.html,
					locale: email.locale,
					subject: email.subject,
					template: email.template,
					text: email.text,
					to: address,
				},
				email.subject,
			)
		}

		return addresses.length
	}

	/**
	 * Keeps a WhatsApp message the local inbox of `nestjs-notifications` kept
	 * (`WHATSAPP_DELIVERY=local`), under its number, when it was sent inside
	 * a test run — the test audience's `WHATSAPP_METADATA` named the run —
	 * and answers how many it kept: 1, or 0 for a customer's message. What a
	 * test reads is the template and the properties it was sent with, with
	 * Meta's template `name`, `language` and `locale`.
	 */
	async keepWhatsApp(message: TestInboxWhatsApp): Promise<number> {
		const entry = testInboxWhatsAppEntry(message)

		if (entry === undefined) {
			return 0
		}

		await this.write(entry.message, entry.subject, entry.runId)

		return 1
	}

	/**
	 * Writes one message into the store, as SES would have filed it. A
	 * WhatsApp message names its run in its key (`runId`), so the run's
	 * purge finds it without an address of the run.
	 */
	private async write(
		message: TestSentMessage,
		subject: string,
		runId?: string,
	): Promise<void> {
		// Two messages in one millisecond would sort by their random id: the
		// next one is filed a millisecond later, so an address's messages keep
		// the order they were kept in.
		const now = this.clockService.now().getTime()
		const receivedAt = new Date(Math.max(now, this.lastKeptAt + 1))
		const messageId =
			runId === undefined
				? randomUUID()
				: runMarkedMessageId(runId, randomUUID())

		this.lastKeptAt = receivedAt.getTime()

		await this.store.write(
			testInboxKey(message.to, receivedAt, messageId),
			renderTestInboxMessage({
				message,
				messageId,
				receivedAt,
				subject,
			}),
		)
	}

	/**
	 * Every message the inbox holds for the address — or the WhatsApp number,
	 * written any way (`+55 11 98765-4321`) — oldest first.
	 */
	async messagesTo(given: string): Promise<TestSentMessage[]> {
		const to = whatsAppNumberOf(given) ?? given
		const prefix = testInboxPrefixOf(to)
		const keys = await this.store.list(prefix)
		const listed = new Set(keys)
		const messages: TestSentMessage[] = []

		for (const key of this.parsed.keys()) {
			if (key.startsWith(prefix) && !listed.has(key)) {
				this.parsed.delete(key)
			}
		}

		for (const key of keys) {
			const known = this.parsed.get(key)

			if (known) {
				this.remember(key, known)
				messages.push(known)

				continue
			}

			const raw = await this.store.read(key)

			if (raw === undefined) {
				continue
			}

			const message = parseTestInboxMessage(raw, to)

			this.remember(key, message)
			messages.push(message)
		}

		return messages
	}

	/** Remembers a message as the most recently read, forgetting the oldest past the bound. */
	private remember(key: string, message: TestSentMessage): void {
		this.parsed.delete(key)
		this.parsed.set(key, message)

		for (const oldest of this.parsed.keys()) {
			if (this.parsed.size <= PARSED_KEPT) {
				break
			}

			this.parsed.delete(oldest)
		}
	}

	async purge(runId: string): Promise<TestResourcePurge> {
		return this.drop((address, key) => {
			const ofTheRunAddress = this.testTenants.runOfAddress(address) === runId
			// A WhatsApp number belongs to no run: its key names the run.
			const ofTheRunKey = runOfTestInboxKey(key) === runId

			return ofTheRunAddress || ofTheRunKey
		})
	}

	async sweep(options: { createdBefore: Date }): Promise<TestResourcePurge> {
		return this.drop((address, key) => {
			const receivedAt = receivedAtOfTestInboxKey(key)
			const beforeTheCut =
				receivedAt !== undefined && receivedAt < options.createdBefore
			const testAddress = TEST_ADDRESS.test(address)
			// Only a run's WhatsApp message is ever kept under a number.
			const runNumber = runOfTestInboxKey(key) !== undefined

			return (testAddress || runNumber) && beforeTheCut
		})
	}

	private async drop(
		matches: (address: string, key: string) => boolean,
	): Promise<TestResourcePurge> {
		const keys = (await this.store.list(TEST_INBOX_PREFIX)).filter((key) => {
			const address = addressOfTestInboxKey(key)

			return address !== undefined && matches(address, key)
		})

		await this.store.remove(keys)

		for (const key of keys) {
			this.parsed.delete(key)
		}

		return {
			purged: keys.length,
		}
	}
}
