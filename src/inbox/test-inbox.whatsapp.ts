import {
	Inject,
	Injectable,
	Logger,
	type OnApplicationBootstrap,
	type OnApplicationShutdown,
} from '@nestjs/common'
import { ModuleRef } from '@nestjs/core'

import type { TestSentMessage } from '@/test-audience.types.js'

import { currentTestRunId } from '@/context/test-run-context.js'
import {
	isMissingPackage,
	NOTIFICATIONS_PACKAGE,
} from '@/inbox/test-inbox.email.js'
import { TestInbox, type TestInboxWhatsApp } from '@/inbox/test-inbox.js'
import {
	encodeTestMessage,
	TEST_MESSAGE_METADATA,
	TEST_RUN_METADATA,
} from '@/inbox/test-inbox.message.js'

/**
 * `WHATSAPP_METADATA` of `@turystack/nestjs-notifications/whatsapp`,
 * spelled here: the lib keys it with `Symbol.for`, so this package provides
 * it without importing the lib — `nestjs-notifications` stays an optional
 * peer.
 */
export const WHATSAPP_METADATA_TOKEN = Symbol.for(
	'@turystack/nestjs-notifications/WHATSAPP_METADATA',
)

/** What `nestjs-notifications` hands a metadata contributor (`WhatsAppMetadataInput`). */
export type TestWhatsAppMetadataInput = {
	template: string
	/** The recipient, digits only. */
	to: string
	locale: string
	properties: Readonly<Record<string, unknown>>
}

/** `nestjs-notifications`' `WhatsAppMetadataContributor`, structurally. */
export type TestWhatsAppMetadataContributor = (
	message: TestWhatsAppMetadataInput,
) => Readonly<Record<string, string>>

/** What the test inbox reads of `nestjs-notifications`' `WhatsAppOutbox`. */
export type TestWhatsAppOutbox = {
	readonly isInMemory: boolean
	subscribe(
		listener: (message: TestInboxWhatsApp) => Promise<void> | void,
	): () => void
}

/** The test message as metadata: the whole one, or the template and number when JSON cannot carry it. */
function messageMetadataOf(message: TestSentMessage): string {
	try {
		return encodeTestMessage(message)
	} catch {
		// A property JSON cannot carry (a bigint): the reduced message.
		return encodeTestMessage({
			template: message.template,
			to: message.to,
		})
	}
}

/**
 * The metadata every WhatsApp message the product builds gets from the test
 * audience (the `WHATSAPP_METADATA` provider of `TestAudienceModule`): sent
 * inside a run, the run's id and the template and properties it was sent
 * with, so the test inbox keeps it under its number and answers what a test
 * reads. A customer's message, outside any run, gets nothing. Never sent to
 * Meta.
 */
export function testRunWhatsAppMetadata(): TestWhatsAppMetadataContributor {
	return (message): Readonly<Record<string, string>> => {
		const runId = currentTestRunId()

		if (runId === undefined) {
			return {}
		}

		return {
			[TEST_MESSAGE_METADATA]: messageMetadataOf({
				...message.properties,
				template: message.template,
				to: message.to,
			}),
			[TEST_RUN_METADATA]: runId,
		}
	}
}

/** What the test inbox loads of `@turystack/nestjs-notifications/whatsapp`: the class its `WhatsAppOutbox` is provided by. */
export type WhatsAppLibrary = {
	WhatsAppOutbox: abstract new (...parameters: never[]) => unknown
}

/**
 * The app's `WhatsAppOutbox`, when `nestjs-notifications` is installed and
 * registered; undefined without the lib or without `NotificationsModule`. A lib
 * that is installed and fails to load fails the boot.
 */
export async function whatsAppOutboxOf(
	moduleRef: Pick<ModuleRef, 'get'>,
	load: () => Promise<WhatsAppLibrary> = () =>
		import('@turystack/nestjs-notifications/whatsapp'),
): Promise<TestWhatsAppOutbox | undefined> {
	let library: WhatsAppLibrary

	try {
		library = await load()
	} catch (error) {
		const missing = isMissingPackage(error, NOTIFICATIONS_PACKAGE)

		if (missing) {
			return undefined
		}

		throw error
	}

	try {
		return moduleRef.get(library.WhatsAppOutbox, {
			strict: false,
		}) as TestWhatsAppOutbox
	} catch {
		new Logger('TestAudience').warn(
			`${NOTIFICATIONS_PACKAGE} is installed but its WhatsAppOutbox is not registered here (NotificationsModule.forRoot), or comes from another copy of the lib: the test inbox captures no WhatsApp message`,
		)

		return undefined
	}
}

/**
 * Where WhatsApp is not sent — `nestjs-notifications` with
 * `WHATSAPP_DELIVERY=local` (the default) keeps every message in its local
 * inbox — the test inbox keeps each message sent inside a run under its
 * number, so `GET /test/runs/{run_id}/messages?to=<number>` answers it. A
 * customer's message is never kept.
 *
 * Subscribed at boot; a process without the lib, that sends through Meta,
 * or whose inbox is the local emulator's SES (the lib files each message
 * there itself), subscribes to nothing.
 */
@Injectable()
export class TestInboxWhatsAppCapture
	implements OnApplicationBootstrap, OnApplicationShutdown
{
	private stop: (() => void) | undefined

	constructor(
		@Inject(ModuleRef)
		private readonly moduleRef: ModuleRef,
		@Inject(TestInbox)
		private readonly testInbox: TestInbox,
	) {}

	async onApplicationBootstrap(): Promise<void> {
		// On the local emulator the lib files each message on its SES, where
		// this inbox reads it: nothing to keep here.
		if (!this.testInbox.keepsMessages) {
			return
		}

		const outbox = await whatsAppOutboxOf(this.moduleRef)

		if (!outbox?.isInMemory) {
			return
		}

		this.stop = outbox.subscribe(async (message) => {
			await this.testInbox.keepWhatsApp(message)
		})
	}

	onApplicationShutdown(): void {
		this.stop?.()
		this.stop = undefined
	}
}
