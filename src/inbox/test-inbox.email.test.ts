import type { ModuleRef } from '@nestjs/core'
import {
	EMAIL_HEADERS,
	type EmailHeadersContributor,
	EmailOutbox,
} from '@turystack/nestjs-notifications/email'
import { describe, expect, it, vi } from 'vitest'

import { runInTestRun } from '@/context/test-run-context.js'
import {
	EMAIL_HEADERS_TOKEN,
	emailOutboxOf,
	NOTIFICATIONS_PACKAGE,
	TEST_RUN_EMAIL_HEADER,
	type TestEmailHeadersInput,
	type TestEmailOutbox,
	TestInboxEmailCapture,
	testRunEmailHeaders,
} from '@/inbox/test-inbox.email.js'
import type { TestInbox, TestInboxEmail } from '@/inbox/test-inbox.js'
import {
	parseTestInboxMessage,
	TEST_MESSAGE_HEADER,
} from '@/inbox/test-inbox.message.js'

const RUN = 'e2e-202611231200-1a2b3c4d'
const MEMBER = `e2e+dev-${RUN}-member@e2e.dev.acme.com`

const contributor = testRunEmailHeaders({
	runOfAddress: (address: string) =>
		address === MEMBER.toLowerCase() ? RUN : undefined,
})

function email(
	overrides: Partial<TestEmailHeadersInput> = {},
): TestEmailHeadersInput {
	return {
		bcc: [],
		cc: [],
		locale: 'pt-BR',
		properties: {
			code: '111111',
		},
		template: 'iam.code',
		to: [
			'ana@acme.com',
		],
		...overrides,
	}
}

/** What the inbox reads back of the message header. */
function carried(headers: Readonly<Record<string, string>>) {
	return parseTestInboxMessage(
		`${TEST_MESSAGE_HEADER}: ${headers[TEST_MESSAGE_HEADER]}\r\n\r\n`,
		'',
	)
}

describe('the email headers of a test run', () => {
	it('is the token nestjs-notifications looks up, without importing the lib at runtime', () => {
		expect(EMAIL_HEADERS_TOKEN).toBe(EMAIL_HEADERS)
		expect(NOTIFICATIONS_PACKAGE).toBe('@turystack/nestjs-notifications')

		// The contributor and the outbox are nestjs-notifications', structurally.
		const asTheLibs: EmailHeadersContributor = contributor
		const outbox: TestEmailOutbox = {} as EmailOutbox

		expect(asTheLibs).toBe(contributor)
		expect(outbox).toBeDefined()
	})

	it("adds nothing to a customer's email outside any run", () => {
		expect(contributor(email())).toEqual({})
	})

	it('names the run of the request the email was sent in', () => {
		expect(runInTestRun(RUN, () => contributor(email()))).toEqual({
			[TEST_RUN_EMAIL_HEADER]: RUN,
		})
	})

	it("carries the template and the properties to a run's address — in to, cc or bcc, as written", () => {
		for (const recipients of [
			{
				to: [
					`Member <${MEMBER.toUpperCase()}>`,
				],
			},
			{
				cc: [
					MEMBER,
				],
			},
			{
				bcc: [
					MEMBER,
				],
			},
		]) {
			const headers = contributor(email(recipients))

			expect(Object.keys(headers)).toEqual([
				TEST_MESSAGE_HEADER,
			])
			expect(carried(headers)).toEqual({
				code: '111111',
				template: 'iam.code',
				to: MEMBER,
			})
		}
	})

	it("sends only the template and the address when the properties would not fit SES's 996 characters, or JSON cannot carry them", () => {
		for (const properties of [
			{
				note: 'x'.repeat(1000),
			},
			{
				amount: 10n,
			},
		]) {
			const headers = contributor(
				email({
					properties,
					to: [
						MEMBER,
					],
				}),
			)

			expect(
				TEST_MESSAGE_HEADER.length +
					String(headers[TEST_MESSAGE_HEADER]).length,
			).toBeLessThanOrEqual(996)
			expect(carried(headers)).toEqual({
				template: 'iam.code',
				to: MEMBER,
			})
		}
	})
})

describe('the capture of emails kept in memory', () => {
	function captureWith(outbox: TestEmailOutbox | 'none') {
		const keepEmail = vi.fn(async (_email: TestInboxEmail) => 1)
		const get = vi.fn((token: unknown) => {
			if (outbox === 'none' || token !== EmailOutbox) {
				throw new Error('no provider')
			}

			return outbox
		})
		const capture = new TestInboxEmailCapture(
			{
				get,
			} as unknown as ModuleRef,
			{
				keepEmail,
			} as unknown as TestInbox,
		)

		return {
			capture,
			get,
			keepEmail,
		}
	}

	function outboxOf(isInMemory: boolean) {
		const listeners: ((email: TestInboxEmail) => Promise<void> | void)[] = []
		const stop = vi.fn()

		return {
			listeners,
			outbox: {
				isInMemory,
				subscribe: vi.fn((listener) => {
					listeners.push(listener)

					return stop
				}),
			} satisfies TestEmailOutbox,
			stop,
		}
	}

	it('keeps every email the in-memory transport keeps, and stops at shutdown', async () => {
		const { listeners, outbox, stop } = outboxOf(true)
		const { capture, get, keepEmail } = captureWith(outbox)
		const kept = {
			template: 'iam.code',
		} as TestInboxEmail

		await capture.onApplicationBootstrap()
		await listeners[0]?.(kept)
		capture.onApplicationShutdown()

		expect(get).toHaveBeenCalledWith(EmailOutbox, {
			strict: false,
		})
		expect(keepEmail).toHaveBeenCalledWith(kept)
		expect(stop).toHaveBeenCalledTimes(1)
	})

	it('subscribes to nothing where emails are delivered, or where no e-mail lib is registered', async () => {
		const delivered = outboxOf(false)
		const onSes = captureWith(delivered.outbox)

		await onSes.capture.onApplicationBootstrap()
		expect(delivered.outbox.subscribe).not.toHaveBeenCalled()

		const withoutEmail = captureWith('none')

		await expect(
			withoutEmail.capture.onApplicationBootstrap(),
		).resolves.toBeUndefined()
		expect(() => withoutEmail.capture.onApplicationShutdown()).not.toThrow()
	})

	/** A package that is not installed, as Node reports it. */
	function missingPackage(name: string) {
		return Object.assign(
			new Error(
				`Cannot find package '${name}' imported from dist/inbox/test-inbox.email.js`,
			),
			{
				code: 'ERR_MODULE_NOT_FOUND',
			},
		)
	}

	it("reads the app's EmailOutbox of nestjs-notifications, and warns when the lib is installed but not registered", async () => {
		const outbox = outboxOf(true).outbox
		const load = async () => ({
			EmailOutbox,
		})
		const registered = vi.fn((token: unknown) => {
			if (token !== EmailOutbox) {
				throw new Error('no provider')
			}

			return outbox
		})
		const unregistered = vi.fn(() => {
			throw new Error('no provider')
		})

		await expect(
			emailOutboxOf(
				{
					get: registered,
				} as unknown as Pick<ModuleRef, 'get'>,
				load,
			),
		).resolves.toBe(outbox)
		await expect(
			emailOutboxOf(
				{
					get: unregistered,
				} as unknown as Pick<ModuleRef, 'get'>,
				load,
			),
		).resolves.toBeUndefined()
	})

	it('finds no outbox without the lib installed, and fails loud when it is there but broken', async () => {
		const elsewhere = Object.assign(
			new Error(
				"Cannot find package 'react' imported from nestjs-notifications",
			),
			{
				code: 'ERR_MODULE_NOT_FOUND',
			},
		)
		const get = vi.fn()

		await expect(
			emailOutboxOf(
				{
					get,
				},
				() => Promise.reject(missingPackage(NOTIFICATIONS_PACKAGE)),
			),
		).resolves.toBeUndefined()

		for (const failure of [
			elsewhere,
			new SyntaxError('Unexpected token'),
		]) {
			await expect(
				emailOutboxOf(
					{
						get,
					},
					() => Promise.reject(failure),
				),
			).rejects.toBe(failure)
		}

		expect(get).not.toHaveBeenCalled()
	})
})
