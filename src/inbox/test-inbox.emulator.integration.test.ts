import { type INestApplication, Injectable } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { fixedClock } from '@turystack/nestjs-context/testing'
import { PublisherService } from '@turystack/nestjs-events/publisher'
import { PublisherTestingModule } from '@turystack/nestjs-events/testing'
import {
	defineTopic,
	NotificationService,
	NotificationsModule,
} from '@turystack/nestjs-notifications'
import { MemoryNotificationRecipients } from '@turystack/nestjs-notifications/testing'
import { defineWhatsAppAuthentication } from '@turystack/nestjs-notifications/whatsapp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { runInTestRun } from '@/context/test-run-context.js'
import { EmulatorSesTestInboxStore } from '@/inbox/test-inbox.emulator-store.js'
import { TestInbox } from '@/inbox/test-inbox.js'
import {
	testRunWhatsAppMetadata,
	WHATSAPP_METADATA_TOKEN,
} from '@/inbox/test-inbox.whatsapp.js'
import type { TestTenants } from '@/tenant/test-tenants.js'

/**
 * The local AWS emulator of this package's `docker-compose.yml` (Floci):
 * `TEST_EMULATOR_URL=http://127.0.0.1:5466`. The suite fails loud when it is
 * not set or does not answer; it never skips.
 */
const EMULATOR = process.env.TEST_EMULATOR_URL ?? ''

const RUN = `e2e-202612081900-${Math.floor(Math.random() * 0xffffffff)
	.toString(16)
	.padStart(8, '0')}`
const NUMBER = `1201555${String(Math.floor(Math.random() * 100)).padStart(2, '0')}${String(Math.floor(Math.random() * 100)).padStart(2, '0')}`
const CUSTOMER_NUMBER = `1202555${String(Math.floor(Math.random() * 10000)).padStart(4, '0')}`

const codeWhatsApp = defineWhatsAppAuthentication<{
	code: string
}>({
	code: (properties) => properties.code,
	id: 'iam.code',
	name: 'sign_in_code',
})

// The linked checkout puts two zod copies side by side (the lib's and this
// package's): the payload is typed loosely so their versions never meet in
// the type check. One install resolves a single copy.
// biome-ignore lint/suspicious/noExplicitAny: see above
const codePayload: any = z.object({
	code: z.string(),
})

/** The sign-in code, by WhatsApp only, to a number that may have no account. */
const codeRequested = defineTopic({
	category: 'iam',
	channels: {
		whatsapp: {
			template: codeWhatsApp,
		},
	},
	id: 'iam.code_requested',
	mandatory: true,
	payload: codePayload,
	recipients: 'listed',
})

/** The app's directory: none here — a code goes to a number, not a person. */
@Injectable()
class NoDirectory extends MemoryNotificationRecipients {}

/** What the emulator's SES holds now, as `GET /_aws/ses` answers it. */
async function emulatorMessages(): Promise<
	{
		Id: string
		Destination?: {
			ToAddresses?: string[]
		}
	}[]
> {
	const response = await fetch(`${EMULATOR}/_aws/ses`)
	const { messages = [] } = (await response.json()) as {
		messages?: []
	}

	return messages
}

/** Waits for the emulator to answer: compose `up` does not wait for Floci. */
async function emulatorReady(): Promise<void> {
	const deadline = Date.now() + 30_000

	for (;;) {
		try {
			await emulatorMessages()

			return
		} catch (error) {
			if (Date.now() > deadline) {
				throw new Error(
					`the emulator at ${EMULATOR} does not answer — pnpm services:up`,
					{
						cause: error,
					},
				)
			}

			await new Promise((resolve) => setTimeout(resolve, 500))
		}
	}
}

describe('a run’s WhatsApp message, from the local inbox of a worker to the test inbox, through the emulator’s SES', () => {
	let app: INestApplication
	let testInbox: TestInbox

	beforeAll(async () => {
		expect(
			EMULATOR,
			'TEST_EMULATOR_URL is not set — the local emulator of docker-compose.yml (pnpm services:up)',
		).not.toBe('')
		await emulatorReady()

		// The worker: nestjs-notifications with WHATSAPP_DELIVERY=local on the
		// emulator, run in this process after `send` (no bus), and the
		// metadata the API's test audience adds.
		const moduleRef = await Test.createTestingModule({
			imports: [
				PublisherTestingModule.register({
					project: 'acme',
				}),
				NotificationsModule.forRoot({
					recipients: NoDirectory,
					topics: [
						codeRequested,
					],
					whatsapp: {
						delivery: 'local',
						emulator: EMULATOR,
					},
				}),
			],
			providers: [
				{
					provide: WHATSAPP_METADATA_TOKEN,
					useFactory: () => testRunWhatsAppMetadata(),
				},
			],
		}).compile()

		app = moduleRef.createNestApplication()
		await app.init()

		// The API: its test inbox on the emulator's SES.
		testInbox = new TestInbox(
			new EmulatorSesTestInboxStore(EMULATOR),
			{
				runOfAddress: () => undefined,
			} as unknown as TestTenants,
			fixedClock(new Date()),
		)
	})

	afterAll(async () => {
		await app?.close()
	})

	it('answers the code sent inside the run under its number, as the sender kept it', async () => {
		runInTestRun(RUN, () =>
			app.get(NotificationService).send(codeRequested, {
				identifier: `${RUN}:sign-up`,
				payload: {
					code: '482913',
				},
				recipient_contacts: [
					{
						locale: 'pt-BR',
						phone: `+${NUMBER}`,
					},
				],
			}),
		)
		await app.get(PublisherService).flush()

		expect(await testInbox.messagesTo(`+${NUMBER}`)).toEqual([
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
	})

	it('files a customer’s message on the emulator, and the test inbox never answers it', async () => {
		app.get(NotificationService).send(codeRequested, {
			identifier: 'customer:sign-in',
			payload: {
				code: '999999',
			},
			recipient_contacts: [
				{
					locale: 'en',
					phone: `+${CUSTOMER_NUMBER}`,
				},
			],
		})
		await app.get(PublisherService).flush()

		const filed = (await emulatorMessages()).filter((message) =>
			message.Destination?.ToAddresses?.includes(
				`${CUSTOMER_NUMBER}@whatsapp.invalid`,
			),
		)

		expect(filed).toHaveLength(1)
		expect(await testInbox.messagesTo(`+${CUSTOMER_NUMBER}`)).toEqual([])

		// Left by this test only: removed by its id, as a developer would.
		await fetch(
			`${EMULATOR}/_aws/ses?id=${encodeURIComponent(filed[0]?.Id ?? '')}`,
			{
				method: 'DELETE',
			},
		)
	})

	it('the run’s purge deletes its message from the emulator', async () => {
		const toTheRun = async () =>
			(await emulatorMessages()).filter((message) =>
				message.Destination?.ToAddresses?.includes(
					`${NUMBER}@whatsapp.invalid`,
				),
			)

		expect(await toTheRun()).toHaveLength(1)
		expect(await testInbox.purge(RUN)).toEqual({
			purged: 1,
		})
		expect(await toTheRun()).toEqual([])
		expect(await testInbox.messagesTo(`+${NUMBER}`)).toEqual([])
	})
})
