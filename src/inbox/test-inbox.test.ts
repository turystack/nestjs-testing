import { fixedClock } from '@turystack/nestjs-context/testing'
import { describe, expect, it } from 'vitest'

import type { TestSentMessage } from '@/test-audience.types.js'

import { TestInbox, type TestInboxEmail } from '@/inbox/test-inbox.js'
import {
	encodeTestMessage,
	TEST_MESSAGE_HEADER,
	testInboxKey,
} from '@/inbox/test-inbox.message.js'
import {
	MemoryTestInboxStore,
	type TestInboxStore,
} from '@/inbox/test-inbox.store.js'
import type { TestTenants } from '@/tenant/test-tenants.js'

const NOW = new Date('2026-11-23T12:00:00.000Z')
const RUN = 'e2e-202611231200-1a2b3c4d'
const OTHER_RUN = 'e2e-202611231201-9f8e7d6c'
const DOMAIN = 'e2e.dev.acme.com'
const MEMBER = `e2e+dev-${RUN}-member@${DOMAIN}`
const STRANGER = `e2e+dev-${OTHER_RUN}-member@${DOMAIN}`
/** The test audience's header for a message: what an email to a run's address carries. */
function carrying(message: Record<string, unknown>) {
	return {
		[TEST_MESSAGE_HEADER]: encodeTestMessage(message as TestSentMessage),
	}
}

function emailTo(
	to: string,
	code = '111111',
	recipients: Partial<Pick<TestInboxEmail, 'bcc' | 'cc'>> = {},
): TestInboxEmail {
	return {
		bcc: recipients.bcc ?? [],
		cc: recipients.cc ?? [],
		from: 'no-reply@localhost',
		headers: carrying({
			code,
			template: 'iam.code',
			to,
		}),
		html: `<p>${code}</p>`,
		locale: 'en',
		subject: 'Your code',
		template: 'iam.code',
		text: code,
		to: [
			to,
		],
	}
}

/** What the mailbox answers for {@link emailTo}: the properties, and the email as rendered. */
function keptCode(to: string, code = '111111') {
	return {
		code,
		from: 'no-reply@localhost',
		html: `<p>${code}</p>`,
		locale: 'en',
		subject: 'Your code',
		template: 'iam.code',
		text: code,
		to: to.toLowerCase(),
	}
}

function inbox(now = NOW) {
	const store = new MemoryTestInboxStore()
	const runOfAddress = (address: string) => {
		const found =
			/^e2e\+dev-(e2e-\d{12}-[a-f0-9]{8})-.+@e2e\.dev\.acme\.com$/u.exec(
				address.toLowerCase(),
			)

		return found?.[1]
	}
	const testTenants = {
		runOfAddress,
	}

	return {
		store,
		testInbox: new TestInbox(
			store,
			testTenants as unknown as TestTenants,
			fixedClock(now),
		),
		testTenants,
	}
}

/** A store with no bound of its own, counting its reads: what a bucket is. */
class CountingTestInboxStore implements TestInboxStore {
	readonly name = 'counting'
	readonly entries = new Map<string, string>()
	readonly reads: string[] = []

	async list(prefix: string) {
		return [
			...this.entries.keys(),
		]
			.filter((key) => key.startsWith(prefix))
			.sort()
	}

	async read(key: string) {
		this.reads.push(key)

		return this.entries.get(key)
	}

	async write(key: string, body: string) {
		this.entries.set(key, body)
	}

	async remove(keys: readonly string[]) {
		for (const key of keys) {
			this.entries.delete(key)
		}
	}
}

function countingInbox() {
	const store = new CountingTestInboxStore()
	const testInbox = new TestInbox(
		store,
		{
			runOfAddress: (address: string) =>
				address.startsWith('e2e+dev-') ? RUN : undefined,
		} as unknown as TestTenants,
		fixedClock(NOW),
	)

	return {
		store,
		testInbox,
	}
}

describe('TestInbox', () => {
	it("keeps a rendered email once for each address of a run it went to, and never a customer's", async () => {
		const { testInbox } = inbox()
		const kept = await testInbox.keepEmail(
			emailTo(`Member <${MEMBER.toUpperCase()}>`, '111111', {
				bcc: [
					'ana@acme.test',
				],
				cc: [
					STRANGER,
					MEMBER,
				],
			}),
		)

		expect(kept).toBe(2)
		await expect(testInbox.messagesTo(MEMBER)).resolves.toEqual([
			keptCode(MEMBER),
		])
		await expect(testInbox.messagesTo(STRANGER)).resolves.toEqual([
			{
				...keptCode(STRANGER),
			},
		])
		await expect(testInbox.messagesTo('ana@acme.test')).resolves.toEqual([])
		await expect(testInbox.keepEmail(emailTo('ana@acme.test'))).resolves.toBe(0)
	})

	it('answers what one task kept to another task on the same store, oldest first', async () => {
		const { store, testInbox, testTenants } = inbox()

		await testInbox.keepEmail(emailTo(MEMBER))
		await testInbox.keepEmail(emailTo(STRANGER, '333333'))

		// One store, two tasks of the API: the second writes, the first reads it.
		const otherTask = new TestInbox(
			store,
			testTenants as unknown as TestTenants,
			fixedClock(new Date(NOW.getTime() + 1_000)),
		)

		await otherTask.keepEmail(emailTo(MEMBER, '222222'))

		await expect(testInbox.messagesTo(MEMBER.toUpperCase())).resolves.toEqual([
			keptCode(MEMBER),
			keptCode(MEMBER, '222222'),
		])
		await expect(testInbox.messagesTo('carla@acme.test')).resolves.toEqual([])
	})

	it('keeps an email the test audience did not mark with its template and what was rendered', async () => {
		const { testInbox } = inbox()

		await testInbox.keepEmail({
			...emailTo(MEMBER),
			headers: {},
		})

		await expect(testInbox.messagesTo(MEMBER)).resolves.toEqual([
			{
				from: 'no-reply@localhost',
				html: '<p>111111</p>',
				locale: 'en',
				subject: 'Your code',
				template: 'iam.code',
				text: '111111',
				to: MEMBER,
			},
		])
	})

	it('keeps the order of messages kept in the same millisecond', async () => {
		const { testInbox } = inbox()

		for (const code of [
			'111111',
			'222222',
			'333333',
			'444444',
		]) {
			await testInbox.keepEmail(emailTo(MEMBER, code))
		}

		await expect(testInbox.messagesTo(MEMBER)).resolves.toEqual([
			keptCode(MEMBER, '111111'),
			keptCode(MEMBER, '222222'),
			keptCode(MEMBER, '333333'),
			keptCode(MEMBER, '444444'),
		])
	})

	it('reads what SES received for the address the same way', async () => {
		const { store, testInbox } = inbox()
		const message = {
			code: '111111',
			template: 'iam.code',
			to: MEMBER,
		}

		await store.write(
			testInboxKey(MEMBER, NOW, 'ses-message-id'),
			`From: no-reply@dev.acme.com\r\n${TEST_MESSAGE_HEADER}: ${encodeTestMessage(message)}\r\nSubject: Your code\r\n\r\n<p>111111</p>`,
		)

		await expect(testInbox.messagesTo(MEMBER)).resolves.toEqual([
			message,
		])
	})

	it('purges what a run was sent, and nothing else', async () => {
		const { store, testInbox } = inbox()

		await testInbox.keepEmail(emailTo(MEMBER))
		await testInbox.keepEmail(emailTo(STRANGER))
		// A message some other sender left for a customer in the same store.
		await store.write(
			testInboxKey('ana@acme.test', NOW, 'other'),
			'From: someone@acme.test\r\nSubject: hi\r\n\r\n',
		)
		await testInbox.messagesTo(MEMBER)

		await expect(testInbox.purge(RUN)).resolves.toEqual({
			purged: 1,
		})
		await expect(testInbox.messagesTo(MEMBER)).resolves.toEqual([])
		await expect(testInbox.messagesTo(STRANGER)).resolves.toHaveLength(1)
		await expect(testInbox.messagesTo('ana@acme.test')).resolves.toHaveLength(1)
		await expect(testInbox.purge(RUN)).resolves.toEqual({
			purged: 0,
		})
	})

	it('sweeps what any run was sent before the cut', async () => {
		const { store, testInbox } = inbox()

		await testInbox.keepEmail(emailTo(MEMBER))
		await store.write(
			testInboxKey('ana@acme.test', NOW, 'other'),
			'From: someone@acme.test\r\nSubject: hi\r\n\r\n',
		)

		await expect(
			testInbox.sweep({
				createdBefore: NOW,
			}),
		).resolves.toEqual({
			purged: 0,
		})
		await expect(
			testInbox.sweep({
				createdBefore: new Date(NOW.getTime() + 1),
			}),
		).resolves.toEqual({
			purged: 1,
		})
		await expect(testInbox.messagesTo('ana@acme.test')).resolves.toHaveLength(1)
	})

	it('reads a message from the store once, and again once a thousand other messages were read after it', async () => {
		const { store, testInbox } = countingInbox()

		await testInbox.keepEmail(emailTo(MEMBER))
		await testInbox.messagesTo(MEMBER)
		await testInbox.messagesTo(MEMBER)

		expect(store.reads).toHaveLength(1)

		for (let index = 0; index < 1000; index += 1) {
			const to = `e2e+dev-${OTHER_RUN}-member-${index}@${DOMAIN}`

			await testInbox.keepEmail(emailTo(to))
			await testInbox.messagesTo(to)
		}

		expect(store.reads).toHaveLength(1001)

		await expect(testInbox.messagesTo(MEMBER)).resolves.toEqual([
			keptCode(MEMBER),
		])
		expect(store.reads).toHaveLength(1002)
	})

	it('forgets a message the store no longer lists — the bucket expired it — on the next read of its address', async () => {
		const { store, testInbox } = countingInbox()
		const key = testInboxKey(MEMBER, NOW, 'expiring')
		const body = (code: string) =>
			`${TEST_MESSAGE_HEADER}: ${encodeTestMessage({
				code,
				to: MEMBER,
			})}\r\n\r\n`

		await store.write(key, body('111111'))
		await expect(testInbox.messagesTo(MEMBER)).resolves.toEqual([
			{
				code: '111111',
				to: MEMBER,
			},
		])

		// Expired outside the process, as the bucket's 7-day rule does.
		store.entries.delete(key)

		await expect(testInbox.messagesTo(MEMBER)).resolves.toEqual([])

		// Were it still remembered, the old text would come back.
		await store.write(key, body('222222'))

		await expect(testInbox.messagesTo(MEMBER)).resolves.toEqual([
			{
				code: '222222',
				to: MEMBER,
			},
		])
	})
})
