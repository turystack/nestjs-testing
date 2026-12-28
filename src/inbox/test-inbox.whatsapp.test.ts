import type { ModuleRef } from '@nestjs/core'
import { fixedClock } from '@turystack/nestjs-context/testing'
import {
	WHATSAPP_METADATA,
	type WhatsAppMetadataContributor,
	WhatsAppOutbox,
} from '@turystack/nestjs-notifications/whatsapp'
import { describe, expect, it, vi } from 'vitest'

import { runInTestRun } from '@/context/test-run-context.js'
import { TestInbox, type TestInboxWhatsApp } from '@/inbox/test-inbox.js'
import {
	runOfTestInboxKey,
	TEST_MESSAGE_METADATA,
	TEST_RUN_METADATA,
	whatsAppNumberOf,
} from '@/inbox/test-inbox.message.js'
import { MemoryTestInboxStore } from '@/inbox/test-inbox.store.js'
import {
	TestInboxWhatsAppCapture,
	type TestWhatsAppOutbox,
	testRunWhatsAppMetadata,
	WHATSAPP_METADATA_TOKEN,
	whatsAppOutboxOf,
} from '@/inbox/test-inbox.whatsapp.js'
import type { TestTenants } from '@/tenant/test-tenants.js'

const NOW = new Date('2026-11-23T12:00:00.000Z')
const RUN = 'e2e-202611231200-1a2b3c4d'
const OTHER_RUN = 'e2e-202611231201-9f8e7d6c'
const NUMBER = '5511987654321'

const contributor = testRunWhatsAppMetadata()

function inbox(now = NOW) {
	const store = new MemoryTestInboxStore()
	const testTenants = {
		runOfAddress: () => undefined,
	}

	return {
		store,
		testInbox: new TestInbox(
			store,
			testTenants as unknown as TestTenants,
			fixedClock(now),
		),
	}
}

/** A message as nestjs-notifications' local inbox kept it, sent in `runId` (or outside any run). */
function keptMessage(runId?: string, code = '482913'): TestInboxWhatsApp {
	const input = {
		locale: 'pt-BR',
		properties: {
			code,
		},
		template: 'iam.code',
		to: NUMBER,
	}
	const metadata =
		runId === undefined
			? contributor(input)
			: runInTestRun(runId, () => contributor(input))

	return {
		language: 'pt_BR',
		locale: 'pt-br',
		metadata,
		name: 'sign_in_code',
		template: 'iam.code',
		to: NUMBER,
	}
}

describe('the WhatsApp metadata of a test run', () => {
	it('is the token nestjs-notifications looks up, without importing the lib at runtime', () => {
		expect(WHATSAPP_METADATA_TOKEN).toBe(WHATSAPP_METADATA)

		const asTheLibs: WhatsAppMetadataContributor = contributor
		const outbox: TestWhatsAppOutbox = {} as WhatsAppOutbox

		expect(asTheLibs).toBe(contributor)
		expect(outbox).toBeDefined()
	})

	it("adds nothing to a customer's message outside any run", () => {
		expect(keptMessage().metadata).toEqual({})
	})

	it('names the run and carries the template and the properties inside one', () => {
		const { metadata } = keptMessage(RUN)

		expect(metadata[TEST_RUN_METADATA]).toBe(RUN)
		expect(
			JSON.parse(
				Buffer.from(metadata[TEST_MESSAGE_METADATA] ?? '', 'base64').toString(
					'utf8',
				),
			),
		).toEqual({
			code: '482913',
			template: 'iam.code',
			to: NUMBER,
		})
	})

	it('carries only the template and the number when JSON cannot carry the properties', () => {
		const metadata = runInTestRun(RUN, () =>
			contributor({
				locale: 'en',
				properties: {
					amount: 10n,
				},
				template: 'billing.paid',
				to: NUMBER,
			}),
		)

		expect(
			JSON.parse(
				Buffer.from(metadata[TEST_MESSAGE_METADATA] ?? '', 'base64').toString(
					'utf8',
				),
			),
		).toEqual({
			template: 'billing.paid',
			to: NUMBER,
		})
	})
})

describe('TestInbox.keepWhatsApp', () => {
	it("keeps a run's message under its number, answered however the number is written", async () => {
		const { testInbox } = inbox()

		await expect(testInbox.keepWhatsApp(keptMessage(RUN))).resolves.toBe(1)

		const expected = [
			{
				channel: 'whatsapp',
				code: '482913',
				language: 'pt_BR',
				locale: 'pt-br',
				name: 'sign_in_code',
				template: 'iam.code',
				to: NUMBER,
			},
		]

		await expect(testInbox.messagesTo(NUMBER)).resolves.toEqual(expected)
		await expect(testInbox.messagesTo('+55 (11) 98765-4321')).resolves.toEqual(
			expected,
		)
	})

	it("never keeps a customer's message", async () => {
		const { store, testInbox } = inbox()

		await expect(testInbox.keepWhatsApp(keptMessage())).resolves.toBe(0)
		await expect(store.list('inbox/')).resolves.toEqual([])
	})

	it('names the run in the key, so the run purge drops it and spares another run', async () => {
		const { store, testInbox } = inbox()

		await testInbox.keepWhatsApp(keptMessage(RUN, '111111'))
		await testInbox.keepWhatsApp(keptMessage(OTHER_RUN, '222222'))

		const keys = await store.list('inbox/')

		expect(keys.map(runOfTestInboxKey).sort()).toEqual([
			RUN,
			OTHER_RUN,
		])
		await expect(testInbox.purge(RUN)).resolves.toEqual({
			purged: 1,
		})
		await expect(testInbox.messagesTo(NUMBER)).resolves.toEqual([
			expect.objectContaining({
				code: '222222',
			}),
		])
	})

	it("sweeps a run's messages kept before the cut, never after it", async () => {
		const { testInbox } = inbox()

		await testInbox.keepWhatsApp(keptMessage(RUN))

		await expect(
			testInbox.sweep({
				createdBefore: NOW,
			}),
		).resolves.toEqual({
			purged: 0,
		})
		await expect(
			testInbox.sweep({
				createdBefore: new Date(NOW.getTime() + 60_000),
			}),
		).resolves.toEqual({
			purged: 1,
		})
	})

	it('reads no run from an e-mail key', () => {
		expect(
			runOfTestInboxKey(
				'inbox/ana@acme.com/2026-11-23T12:00:00.000Z-3f2a6c1e-1111-4222-8333-944455556666.eml',
			),
		).toBeUndefined()
	})

	it('spells a number by its digits, and refuses an e-mail address', () => {
		expect(whatsAppNumberOf(' +55 11 98765-4321 ')).toBe(NUMBER)
		expect(whatsAppNumberOf('ana@acme.com')).toBeUndefined()
		expect(whatsAppNumberOf('4321-000')).toBeUndefined()
	})
})

describe('the capture of WhatsApp messages kept locally', () => {
	function outboxOf(isInMemory: boolean) {
		const listeners: ((message: TestInboxWhatsApp) => Promise<void> | void)[] =
			[]
		const stop = vi.fn()

		return {
			listeners,
			outbox: {
				isInMemory,
				subscribe: vi.fn((listener) => {
					listeners.push(listener)

					return stop
				}),
			} satisfies TestWhatsAppOutbox,
			stop,
		}
	}

	function captureWith(
		outbox: TestWhatsAppOutbox | 'none',
		keepsMessages = true,
	) {
		const keepWhatsApp = vi.fn(async (_message: TestInboxWhatsApp) => 1)
		const get = vi.fn((token: unknown) => {
			if (outbox === 'none' || token !== WhatsAppOutbox) {
				throw new Error('no provider')
			}

			return outbox
		})

		return {
			capture: new TestInboxWhatsAppCapture(
				{
					get,
				} as unknown as ModuleRef,
				{
					keepsMessages,
					keepWhatsApp,
				} as unknown as TestInbox,
			),
			get,
			keepWhatsApp,
		}
	}

	it('keeps every message the local inbox keeps, and stops at shutdown', async () => {
		const { listeners, outbox, stop } = outboxOf(true)
		const { capture, keepWhatsApp } = captureWith(outbox)
		const kept = keptMessage(RUN)

		await capture.onApplicationBootstrap()
		await listeners[0]?.(kept)
		capture.onApplicationShutdown()

		expect(keepWhatsApp).toHaveBeenCalledWith(kept)
		expect(stop).toHaveBeenCalledTimes(1)
	})

	it('subscribes to nothing where the inbox is the emulator’s SES: the lib files each message there itself', async () => {
		const { outbox } = outboxOf(true)
		const { capture, get } = captureWith(outbox, false)

		await capture.onApplicationBootstrap()

		expect(get).not.toHaveBeenCalled()
		expect(outbox.subscribe).not.toHaveBeenCalled()
	})

	it('subscribes to nothing where Meta is called, or where the lib is not registered', async () => {
		const meta = outboxOf(false)

		await captureWith(meta.outbox).capture.onApplicationBootstrap()
		expect(meta.outbox.subscribe).not.toHaveBeenCalled()

		const none = captureWith('none')

		await expect(none.capture.onApplicationBootstrap()).resolves.toBeUndefined()
		expect(() => none.capture.onApplicationShutdown()).not.toThrow()
	})

	it('finds no outbox without the lib installed, and fails loud when it is there but broken', async () => {
		const get = vi.fn()
		const missing = Object.assign(
			new Error(
				"Cannot find package '@turystack/nestjs-notifications' imported from dist/inbox/test-inbox.whatsapp.js",
			),
			{
				code: 'ERR_MODULE_NOT_FOUND',
			},
		)
		const broken = new SyntaxError('Unexpected token')

		await expect(
			whatsAppOutboxOf(
				{
					get,
				},
				() => Promise.reject(missing),
			),
		).resolves.toBeUndefined()
		await expect(
			whatsAppOutboxOf(
				{
					get,
				},
				() => Promise.reject(broken),
			),
		).rejects.toBe(broken)
		expect(get).not.toHaveBeenCalled()
	})
})
