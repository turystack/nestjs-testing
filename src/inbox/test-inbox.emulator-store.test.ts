import { Logger } from '@nestjs/common'
import { fixedClock } from '@turystack/nestjs-context/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	type EmulatorFetch,
	EmulatorSesTestInboxStore,
	emulatorOrigin,
	renderEmulatorSesMessage,
	WHATSAPP_EMULATOR_DOMAIN,
} from '@/inbox/test-inbox.emulator-store.js'
import { TestInbox } from '@/inbox/test-inbox.js'
import { encodeTestMessage } from '@/inbox/test-inbox.message.js'
import { MemoryTestInboxStore } from '@/inbox/test-inbox.store.js'
import type { TestTenants } from '@/tenant/test-tenants.js'

const NOW = new Date('2026-12-06T12:00:00.000Z')
const RUN = 'e2e-202612061200-1a2b3c4d'
const DOMAIN = 'e2e.local.acme.com'
const MEMBER = `e2e+local-${RUN}-member@${DOMAIN}`
const OTHER = `e2e+local-${RUN}-other@${DOMAIN}`
const CUSTOMER = 'ana@acme.com'
const ORIGIN = 'http://127.0.0.1:38921'

type Field = 'BccAddresses' | 'CcAddresses' | 'ToAddresses'

/** The emulator's SES mailbox, as Floci's `GET /_aws/ses` answers it, with every call made. */
function emulatorMailbox() {
	const delivered: Record<string, unknown>[] = []
	const calls: {
		method: string
		url: string
	}[] = []
	let sent = 0
	const fetchMailbox: EmulatorFetch = async (url, init) => {
		const method = init?.method ?? 'GET'
		const id = new URL(url).searchParams.get('id')

		calls.push({
			method,
			url,
		})

		if (method === 'DELETE') {
			const at = delivered.findIndex((message) => message.Id === id)

			if (at >= 0) {
				delivered.splice(at, 1)
			}
		}

		return {
			json: async () => ({
				messages:
					id === null
						? delivered
						: delivered.filter((message) => message.Id === id),
			}),
			ok: true,
			status: 200,
		}
	}

	return {
		calls,
		/** What the worker sent: the code a use-case asked for, carried in the header. */
		deliver(
			to: string,
			code: string,
			options: {
				/** Properties the header carries besides the code. */
				carried?: Record<string, unknown>
				/** A second recipient of the same delivery, in copy. */
				cc?: string
				field?: Field
				header?: boolean
				/** The header's value as sent, in place of the encoded JSON. */
				headerValue?: string
				html?: string
			} = {},
		): string {
			sent += 1

			const id = `0000000${sent}-ses`

			delivered.push({
				Body: {
					text_part: `Your code\n\n${code}\n`,
					...(options.html !== undefined && {
						html_part: options.html,
					}),
				},
				Destination: {
					[options.field ?? 'ToAddresses']: [
						to,
					],
					...(options.cc !== undefined && {
						CcAddresses: [
							options.cc,
						],
					}),
				},
				...(options.header !== false && {
					Headers: [
						{
							Name: 'X-Turystack-Test-Run',
							Value: RUN,
						},
						{
							Name: 'X-Turystack-Test-Message',
							Value:
								options.headerValue ??
								encodeTestMessage({
									code,
									purpose: 'sign_in',
									template: 'iam.code',
									to,
									...options.carried,
								}),
						},
					],
				}),
				Id: id,
				Source: 'no-reply@acme.local',
				Subject: 'Your code',
				// Floci answers nanoseconds
				Timestamp: `2026-12-06T12:00:0${sent}.123456789Z`,
			})

			return id
		},
		fetchMailbox,
	}
}

function inboxOn(store: EmulatorSesTestInboxStore) {
	const testTenants = {
		runOfAddress: (address: string) =>
			address.toLowerCase().startsWith(`e2e+local-${RUN}-`) ? RUN : undefined,
	}

	return new TestInbox(
		store,
		testTenants as unknown as TestTenants,
		fixedClock(NOW),
	)
}

function codesOf(messages: Record<string, unknown>[]): unknown[] {
	return messages.map((message) => message.code)
}

afterEach(() => {
	vi.restoreAllMocks()
})

describe('emulatorOrigin — the test inbox reads a local emulator, never AWS', () => {
	it.each([
		[
			'http://127.0.0.1:38921',
			'http://127.0.0.1:38921',
		],
		[
			'http://localhost:4566/',
			'http://localhost:4566',
		],
		[
			'http://floci:4566',
			'http://floci:4566',
		],
		[
			'http://[::1]:4566',
			'http://[::1]:4566',
		],
	])('accepts %s', (endpoint, origin) => {
		expect(emulatorOrigin(endpoint)).toBe(origin)
	})

	it.each([
		'https://email.us-east-1.amazonaws.com',
		'http://10.0.0.5:4566',
		'http://user:pass@127.0.0.1:4566',
		'ftp://127.0.0.1',
		'not a url',
	])('refuses %s', (endpoint) => {
		expect(() => new EmulatorSesTestInboxStore(endpoint)).toThrow(
			'[TestInbox] inbox.emulator',
		)
	})
})

describe('EmulatorSesTestInboxStore — each delivered message answered by its own content', () => {
	it('answers nothing until the worker delivered, then the JSON the message carries', async () => {
		const mailbox = emulatorMailbox()
		const testInbox = inboxOn(
			new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox),
		)

		expect(await testInbox.messagesTo(MEMBER)).toEqual([])

		mailbox.deliver(MEMBER, '111111')

		expect(await testInbox.messagesTo(MEMBER)).toEqual([
			{
				code: '111111',
				from: 'no-reply@acme.local',
				purpose: 'sign_in',
				subject: 'Your code',
				template: 'iam.code',
				text: 'Your code\n\n111111\n',
				to: MEMBER,
			},
		])
		expect(mailbox.calls[0]).toEqual({
			method: 'GET',
			url: `${ORIGIN}/_aws/ses`,
		})
	})

	it('answers the body the emulator rendered — html and text — beside the JSON the message carries, as a kept email', async () => {
		const mailbox = emulatorMailbox()
		const testInbox = inboxOn(
			new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox),
		)

		mailbox.deliver(MEMBER, '222222', {
			html: '<p>Your code is <b>222222</b></p>',
		})

		const [message] = await testInbox.messagesTo(MEMBER)

		expect(message).toMatchObject({
			code: '222222',
			html: '<p>Your code is <b>222222</b></p>',
			text: 'Your code\n\n222222\n',
		})
	})

	it('answers what the emulator rendered over what the header carried, as a kept email does', async () => {
		const mailbox = emulatorMailbox()
		const testInbox = inboxOn(
			new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox),
		)

		mailbox.deliver(MEMBER, '333333', {
			carried: {
				from: 'carried@acme.local',
				html: '<p>carried</p>',
				subject: 'Carried subject',
			},
			html: '<p>rendered</p>',
		})

		expect(await testInbox.messagesTo(MEMBER)).toEqual([
			expect.objectContaining({
				from: 'no-reply@acme.local',
				html: '<p>rendered</p>',
				subject: 'Your code',
			}),
		])
	})

	it('keeps what the header carried where the emulator rendered nothing', async () => {
		const mailbox = emulatorMailbox()
		const testInbox = inboxOn(
			new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox),
		)

		mailbox.deliver(MEMBER, '444444', {
			carried: {
				html: '<p>carried</p>',
			},
		})

		const [message] = await testInbox.messagesTo(MEMBER)

		expect(message?.html).toBe('<p>carried</p>')
	})

	it('answers a header that does not decode as a foreign sender’s: its sender and subject, never a code', async () => {
		const mailbox = emulatorMailbox()
		const testInbox = inboxOn(
			new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox),
		)

		mailbox.deliver(MEMBER, '555555', {
			headerValue: 'not-base64-json',
			html: '<p>Your code is 555555</p>',
		})

		expect(await testInbox.messagesTo(MEMBER)).toEqual([
			{
				from: 'no-reply@acme.local',
				subject: 'Your code',
				to: MEMBER,
			},
		])
	})

	it('answers each recipient of one delivery as its own `to`, as a kept email does', async () => {
		const mailbox = emulatorMailbox()
		const testInbox = inboxOn(
			new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox),
		)

		mailbox.deliver(MEMBER, '666666', {
			cc: OTHER,
		})

		expect(await testInbox.messagesTo(MEMBER)).toEqual([
			expect.objectContaining({
				code: '666666',
				to: MEMBER,
			}),
		])
		expect(await testInbox.messagesTo(OTHER)).toEqual([
			expect.objectContaining({
				code: '666666',
				to: OTHER,
			}),
		])
	})

	it('a listing renders no body: only a read of a key does', async () => {
		const mailbox = emulatorMailbox()
		const store = new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox)
		const decoded = vi.spyOn(Buffer, 'from')

		mailbox.deliver(MEMBER, '777777', {
			html: '<p>777777</p>',
		})
		decoded.mockClear()

		const keys = await store.list('inbox/')

		expect(keys).toHaveLength(1)
		expect(decoded).not.toHaveBeenCalled()
		expect(await store.read(keys[0] ?? '')).toContain(
			'X-Turystack-Test-Message',
		)
		expect(decoded).toHaveBeenCalled()
	})

	it('a request never delivered (rollback, dedup, failed send) shifts nothing: the next delivery answers its own code', async () => {
		const mailbox = emulatorMailbox()
		const testInbox = inboxOn(
			new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox),
		)

		// '111111' was requested and rolled back: the worker never sent it.
		mailbox.deliver(MEMBER, '222222')

		expect(codesOf(await testInbox.messagesTo(MEMBER))).toEqual([
			'222222',
		])

		mailbox.deliver(MEMBER, '333333')

		expect(codesOf(await testInbox.messagesTo(MEMBER))).toEqual([
			'222222',
			'333333',
		])
	})

	it('deliveries that finish out of order answer each its own code, in delivery order', async () => {
		const mailbox = emulatorMailbox()
		const testInbox = inboxOn(
			new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox),
		)

		// requested 111111 then 222222; the worker sent 222222 first
		mailbox.deliver(MEMBER, '222222')
		mailbox.deliver(MEMBER, '111111')

		expect(await testInbox.messagesTo(MEMBER)).toEqual([
			expect.objectContaining({
				code: '222222',
			}),
			expect.objectContaining({
				code: '111111',
			}),
		])
	})

	it('files a message under each of its addresses: to, cc and bcc, never another’s', async () => {
		const mailbox = emulatorMailbox()
		const testInbox = inboxOn(
			new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox),
		)

		mailbox.deliver(MEMBER, '111111', {
			field: 'CcAddresses',
		})
		mailbox.deliver(OTHER, '222222', {
			field: 'BccAddresses',
		})

		expect(codesOf(await testInbox.messagesTo(MEMBER))).toEqual([
			'111111',
		])
		expect(codesOf(await testInbox.messagesTo(OTHER))).toEqual([
			'222222',
		])
		expect(await testInbox.messagesTo(CUSTOMER)).toEqual([])
	})

	it('a delivery that lost the test header answers its sender and subject, never a code, and warns once', async () => {
		const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
		const mailbox = emulatorMailbox()
		const testInbox = inboxOn(
			new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox),
		)

		mailbox.deliver(MEMBER, '111111', {
			header: false,
		})

		expect(await testInbox.messagesTo(MEMBER)).toEqual([
			{
				from: 'no-reply@acme.local',
				subject: 'Your code',
				to: MEMBER,
			},
		])
		await testInbox.messagesTo(MEMBER)
		expect(warn).toHaveBeenCalledTimes(1)
		expect(String(warn.mock.calls[0]?.[0])).toContain(
			'without X-Turystack-Test-Message',
		)
	})

	it('a run’s purge deletes its messages on the emulator by id, each once, and nothing else', async () => {
		const mailbox = emulatorMailbox()
		const store = new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox)
		const testInbox = inboxOn(store)
		const first = mailbox.deliver(MEMBER, '111111')
		const second = mailbox.deliver(OTHER, '222222')
		const customer = mailbox.deliver(CUSTOMER, '999999')

		expect(await testInbox.purge(RUN)).toEqual({
			purged: 2,
		})

		const deletes = mailbox.calls.filter((call) => call.method === 'DELETE')

		expect(deletes.map((call) => call.url)).toEqual([
			`${ORIGIN}/_aws/ses?id=${first}`,
			`${ORIGIN}/_aws/ses?id=${second}`,
		])
		expect(await store.list('inbox/')).toEqual([
			expect.stringContaining(customer),
		])
	})

	it('removes nothing, and calls no DELETE, for a key without a message id', async () => {
		const mailbox = emulatorMailbox()
		const store = new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox)

		await store.remove([
			`inbox/${MEMBER}/not-a-message`,
		])

		expect(mailbox.calls).toEqual([])
	})

	it('takes a 404 on delete as already removed, and fails on any other refusal', async () => {
		const answering =
			(status: number): EmulatorFetch =>
			async () => ({
				json: async () => ({}),
				ok: status < 400,
				status,
			})
		const key = `inbox/${MEMBER}/2026-12-06T12:00:00.000Z-0000001-ses.eml`

		await expect(
			new EmulatorSesTestInboxStore(ORIGIN, answering(404)).remove([
				key,
			]),
		).resolves.toBeUndefined()
		await expect(
			new EmulatorSesTestInboxStore(ORIGIN, answering(500)).remove([
				key,
			]),
		).rejects.toThrow('did not delete message 0000001-ses: it answered 500')
	})

	it('refuses a write: only the senders file on the emulator', async () => {
		const store = new EmulatorSesTestInboxStore(
			ORIGIN,
			emulatorMailbox().fetchMailbox,
		)

		await expect(store.write(`inbox/${MEMBER}/x.eml`)).rejects.toThrow(
			"the emulator's SES is read-only for the test inbox",
		)
	})

	it('says what to run when the emulator’s SES does not answer', async () => {
		const testInbox = inboxOn(
			new EmulatorSesTestInboxStore(ORIGIN, async () => ({
				json: async () => ({}),
				ok: false,
				status: 502,
			})),
		)

		await expect(testInbox.messagesTo(MEMBER)).rejects.toThrow(
			"the emulator's SES at http://127.0.0.1:38921/_aws/ses answered 502 — is it running (pnpm docker:up)?",
		)
	})
})

const NUMBER = '12015550123'

/** The messages the fake emulator answers beside the e-mails: WhatsApp ones `nestjs-notifications` filed. */
const whatsAppDeliveries: Record<string, unknown>[] = []

afterEach(() => {
	whatsAppDeliveries.length = 0
})

/** What `nestjs-notifications` files on the emulator for a WhatsApp message its local inbox kept, as Floci records it. */
function fileWhatsApp(options: {
	id: string
	code: string
	run?: string
	body?: string
}): void {
	const kept = {
		components: [],
		language: 'pt_BR',
		locale: 'pt-BR',
		messageId: 'memory-1',
		metadata:
			options.run === undefined
				? {}
				: {
						test_message: encodeTestMessage({
							code: options.code,
							template: 'iam.code',
							to: NUMBER,
						}),
						test_run: options.run,
					},
		name: 'sign_in_code',
		template: 'iam.code',
		to: NUMBER,
	}

	whatsAppDeliveries.push({
		Body: {
			text_part: options.body ?? JSON.stringify(kept),
		},
		Destination: {
			ToAddresses: [
				`${NUMBER}@${WHATSAPP_EMULATOR_DOMAIN}`,
			],
		},
		Headers: [
			{
				Name: 'X-Turystack-WhatsApp',
				Value: 'memory-1',
			},
		],
		Id: options.id,
		Source: `local-inbox@${WHATSAPP_EMULATOR_DOMAIN}`,
		Subject: 'WhatsApp sign_in_code (pt_BR)',
		Timestamp: '2026-12-06T12:00:05.123456789Z',
	})
}

/** The emulator mailbox, answering the e-mails and {@link whatsAppDeliveries}. */
function emulatorWithWhatsApp() {
	const mailbox = emulatorMailbox()
	const fetchMailbox: EmulatorFetch = async (url, init) => {
		const method = init?.method ?? 'GET'
		const id = new URL(url).searchParams.get('id')

		if (method === 'DELETE') {
			const at = whatsAppDeliveries.findIndex((message) => message.Id === id)

			if (at >= 0) {
				whatsAppDeliveries.splice(at, 1)
			}
		}

		const answered = await mailbox.fetchMailbox(url, init)
		const { messages = [] } = (await answered.json()) as {
			messages?: Record<string, unknown>[]
		}

		return {
			json: async () => ({
				messages: [
					...messages,
					...whatsAppDeliveries.filter(
						(message) => id === null || message.Id === id,
					),
				],
			}),
			ok: true,
			status: 200,
		}
	}

	return {
		...mailbox,
		fetchMailbox,
	}
}

describe('EmulatorSesTestInboxStore — a WhatsApp message nestjs-notifications filed on the emulator', () => {
	it('answers it under its number, in the shape the inbox keeps one itself', async () => {
		const mailbox = emulatorWithWhatsApp()
		const store = new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox)
		const testInbox = inboxOn(store)

		fileWhatsApp({
			code: '482913',
			id: 'wa-ses-1',
			run: RUN,
		})

		expect(await store.list(`inbox/${NUMBER}/`)).toEqual([
			`inbox/${NUMBER}/2026-12-06T12:00:05.123Z-${RUN}~wa-ses-1.eml`,
		])
		expect(await testInbox.messagesTo('+1 (201) 555-0123')).toEqual([
			{
				channel: 'whatsapp',
				code: '482913',
				language: 'pt_BR',
				locale: 'pt-BR',
				name: 'sign_in_code',
				template: 'iam.code',
				to: NUMBER,
			},
		])
		expect(testInbox.keepsMessages).toBe(false)
	})

	it('writes the text keepWhatsApp writes for a message kept in this process', async () => {
		const mailbox = emulatorWithWhatsApp()
		const store = new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox)
		const memory = new MemoryTestInboxStore()
		const inMemory = inboxOn(memory as unknown as EmulatorSesTestInboxStore)

		fileWhatsApp({
			code: '482913',
			id: 'wa-ses-1',
			run: RUN,
		})

		const kept = JSON.parse(
			String(
				whatsAppDeliveries[0]?.Body &&
					(
						whatsAppDeliveries[0].Body as {
							text_part: string
						}
					).text_part,
			),
		)

		await inMemory.keepWhatsApp(kept)

		const [filedKey] = await store.list(`inbox/${NUMBER}/`)
		const [keptKey] = await memory.list(`inbox/${NUMBER}/`)
		const withoutIds = (text: string | undefined) =>
			text?.replace(/^Message-ID: .*$/mu, '').replace(/^Date: .*$/mu, '')

		expect(withoutIds(await store.read(filedKey as string))).toBe(
			withoutIds(await memory.read(keptKey as string)),
		)
	})

	it('reads one message by its key, the run mark dropped from the emulator id', async () => {
		const mailbox = emulatorWithWhatsApp()
		const store = new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox)

		fileWhatsApp({
			code: '482913',
			id: 'wa-ses-1',
			run: RUN,
		})

		const [key] = await store.list(`inbox/${NUMBER}/`)
		const text = await store.read(key as string)

		expect(text).toContain(`Message-ID: <${RUN}~wa-ses-1@test-inbox.turystack>`)
		expect(mailbox.calls.at(-1)).toEqual({
			method: 'GET',
			url: `${ORIGIN}/_aws/ses?id=wa-ses-1`,
		})
	})

	it('files nothing for a message outside a run, or a body that is not a kept message', async () => {
		const mailbox = emulatorWithWhatsApp()
		const store = new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox)

		fileWhatsApp({
			code: '111111',
			id: 'wa-ses-customer',
		})
		fileWhatsApp({
			body: 'not json',
			code: '222222',
			id: 'wa-ses-garbled',
			run: RUN,
		})
		fileWhatsApp({
			body: JSON.stringify({
				to: NUMBER,
			}),
			code: '333333',
			id: 'wa-ses-partial',
			run: RUN,
		})

		expect(await store.list('inbox/')).toEqual([])
	})

	it('a run’s purge and the Test Sweeper delete its WhatsApp messages on the emulator by id', async () => {
		const mailbox = emulatorWithWhatsApp()
		const store = new EmulatorSesTestInboxStore(ORIGIN, mailbox.fetchMailbox)
		const testInbox = inboxOn(store)

		fileWhatsApp({
			code: '482913',
			id: 'wa-ses-1',
			run: RUN,
		})
		fileWhatsApp({
			code: '555555',
			id: 'wa-ses-other-run',
			run: 'e2e-202612061200-ffffffff',
		})

		expect(await testInbox.purge(RUN)).toEqual({
			purged: 1,
		})
		expect(
			mailbox.calls
				.filter((call) => call.method === 'DELETE')
				.map((call) => call.url),
		).toEqual([
			`${ORIGIN}/_aws/ses?id=wa-ses-1`,
		])
		expect(
			await testInbox.sweep({
				createdBefore: new Date('2026-12-07T00:00:00.000Z'),
			}),
		).toEqual({
			purged: 1,
		})
		expect(await store.list('inbox/')).toEqual([])
	})
})

describe('a message the emulator answers in part', () => {
	it('is rendered with what it has, its date the epoch, and no header without a name', () => {
		const rendered = renderEmulatorSesMessage(
			{
				Headers: [
					{
						Value: 'nameless',
					},
					{
						Name: 'X-Empty',
					},
					{
						Name: 'X-Turystack-Test-Message',
					},
				],
				Timestamp: 'not a date',
			},
			MEMBER,
		)

		expect(rendered.split('\r\n')).toEqual([
			'Message-ID: <@emulator-ses.turystack>',
			'Date: Thu, 01 Jan 1970 00:00:00 GMT',
			'From: ',
			`To: ${MEMBER}`,
			'Subject: ',
			'X-Empty: ',
			'X-Turystack-Test-Message: ',
			'MIME-Version: 1.0',
			'Content-Type: text/plain; charset=utf-8',
			'',
			'',
			'',
		])
	})

	it('adds to the carried message only the fields the emulator rendered', () => {
		const rendered = renderEmulatorSesMessage(
			{
				Headers: [
					{
						Name: 'X-Turystack-Test-Message',
						Value: encodeTestMessage({
							code: '111111',
							to: OTHER,
						}),
					},
				],
				Id: 'bare-ses',
			},
			MEMBER,
		)

		expect(rendered).toContain(
			`X-Turystack-Test-Message: ${encodeTestMessage({
				code: '111111',
				to: MEMBER,
			})}`,
		)
	})

	it('is filed only when it has an id and a recipient, and a key the inbox never wrote is not read', async () => {
		const fetchMailbox = vi.fn<EmulatorFetch>(async () => ({
			json: async () => ({
				messages: [
					{
						Destination: {
							ToAddresses: [
								MEMBER,
							],
						},
					},
					{
						Id: 'no-recipient-ses',
					},
				],
			}),
			ok: true,
			status: 200,
		}))
		const store = new EmulatorSesTestInboxStore(ORIGIN, fetchMailbox)

		await expect(store.list('inbox/')).resolves.toEqual([])

		fetchMailbox.mockClear()

		await expect(
			store.read(`inbox/${MEMBER}/notes.txt`),
		).resolves.toBeUndefined()
		await store.remove([
			`inbox/${MEMBER}/notes.txt`,
		])
		expect(fetchMailbox).not.toHaveBeenCalled()
	})
})
