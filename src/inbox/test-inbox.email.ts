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
import { TestInbox, type TestInboxEmail } from '@/inbox/test-inbox.js'
import {
	encodeTestMessage,
	mailboxOf,
	TEST_MESSAGE_HEADER,
} from '@/inbox/test-inbox.message.js'
import type { TestTenants } from '@/tenant/test-tenants.js'

/** The package the test inbox reads e-mail and WhatsApp messages of. */
export const NOTIFICATIONS_PACKAGE = '@turystack/nestjs-notifications'

/**
 * `EMAIL_HEADERS` of `@turystack/nestjs-notifications/email`, spelled here:
 * the lib keys it with `Symbol.for`, the same in every copy, so this
 * package provides it without importing the lib — `nestjs-notifications`
 * stays an optional peer.
 */
export const EMAIL_HEADERS_TOKEN = Symbol.for(
	'@turystack/nestjs-notifications/EMAIL_HEADERS',
)

/** The header an email sent inside a test run carries the run's id in. */
export const TEST_RUN_EMAIL_HEADER = 'X-Turystack-Test-Run'

/** SES's limit on a header's name and value together, as `nestjs-notifications` checks it. */
const HEADER_MAX_LENGTH = 996

/** What `nestjs-notifications` hands a headers contributor (`EmailHeadersInput`). */
export type TestEmailHeadersInput = {
	template: string
	/** The locale the caller passed, not yet resolved. */
	locale: string
	properties: Readonly<Record<string, unknown>>
	to: readonly string[]
	cc: readonly string[]
	bcc: readonly string[]
}

/** `nestjs-notifications`' `EmailHeadersContributor`, structurally. */
export type TestEmailHeadersContributor = (
	email: TestEmailHeadersInput,
) => Readonly<Record<string, string>>

/** What the test inbox reads of the `EmailOutbox` of `nestjs-notifications`. */
export type TestEmailOutbox = {
	readonly isInMemory: boolean
	subscribe(
		listener: (email: TestInboxEmail) => Promise<void> | void,
	): () => void
}

/** The message header's value, or undefined when it would not fit SES's limit. */
function messageHeaderOf(message: TestSentMessage): string | undefined {
	try {
		const value = encodeTestMessage(message)

		return TEST_MESSAGE_HEADER.length + value.length <= HEADER_MAX_LENGTH
			? value
			: undefined
	} catch {
		// A property JSON cannot carry (a bigint): the reduced message below.
		return undefined
	}
}

/**
 * The headers every email the product builds gets from the test audience
 * (the `EMAIL_HEADERS` provider of `TestAudienceModule`):
 *
 * - `X-Turystack-Test-Run: <run_id>` — sent inside a run (a request the E2E
 *   suite marked, a tenant or an operator the audience made);
 * - `X-Turystack-Test-Message` — to an address of a run of this stage: the
 *   template and the properties it was sent with, as JSON in base64, so the
 *   stage's test inbox answers the code or the link a test reads. When
 *   they would not fit SES's 996 characters, only the template and the
 *   address travel.
 *
 * A customer's email, outside any run, gets nothing.
 */
export function testRunEmailHeaders(
	testTenants: Pick<TestTenants, 'runOfAddress'>,
): TestEmailHeadersContributor {
	return (email) => {
		const headers: Record<string, string> = {}
		const runId = currentTestRunId()
		const runAddress = [
			...email.to,
			...email.cc,
			...email.bcc,
		]
			.map(mailboxOf)
			.find((address) => testTenants.runOfAddress(address) !== undefined)

		if (runId !== undefined) {
			headers[TEST_RUN_EMAIL_HEADER] = runId
		}

		if (runAddress !== undefined) {
			const reduced = {
				template: email.template,
				to: runAddress,
			}
			const value =
				messageHeaderOf({
					...email.properties,
					...reduced,
				}) ?? messageHeaderOf(reduced)

			if (value !== undefined) {
				headers[TEST_MESSAGE_HEADER] = value
			}
		}

		return headers
	}
}

/** Whether an import failed because the package is not installed. */
export function isMissingPackage(error: unknown, name: string): boolean {
	const code = (
		error as
			| {
					code?: unknown
			  }
			| undefined
	)?.code

	return (
		(code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') &&
		String((error as Error).message).includes(name)
	)
}

/** What the test inbox loads of `@turystack/nestjs-notifications/email`: the class its `EmailOutbox` is provided by. */
export type EmailLibrary = {
	EmailOutbox: abstract new (...parameters: never[]) => unknown
}

/**
 * The app's `EmailOutbox`, when `nestjs-notifications` is installed and
 * registered (`NotificationsModule.forRoot`); undefined without the lib or
 * without the module. A lib that is installed and fails to load fails the
 * boot.
 */
export async function emailOutboxOf(
	moduleRef: Pick<ModuleRef, 'get'>,
	load: () => Promise<EmailLibrary> = () =>
		import('@turystack/nestjs-notifications/email'),
): Promise<TestEmailOutbox | undefined> {
	let library: EmailLibrary

	try {
		library = await load()
	} catch (error) {
		if (isMissingPackage(error, NOTIFICATIONS_PACKAGE)) {
			return undefined
		}

		throw error
	}

	try {
		return moduleRef.get(library.EmailOutbox, {
			strict: false,
		}) as TestEmailOutbox
	} catch {
		// Installed, but no outbox a copy of the lib knows: say so, or a local
		// test waits for a message the inbox never saw.
		new Logger('TestAudience').warn(
			`${NOTIFICATIONS_PACKAGE} is installed but its EmailOutbox is not registered here (NotificationsModule.forRoot), or comes from another copy of the lib: the test inbox captures no email kept in memory`,
		)

		return undefined
	}
}

/**
 * Where no email is delivered — `nestjs-notifications` without a sender
 * address (`EMAIL_FROM` unset in the process that
 * renders: a test) keeps every message in memory — the test inbox keeps the
 * rendered email to each address of a run, so
 * `GET /test/runs/{run_id}/messages` answers it as a stage's inbox answers
 * what SES received. A customer's email is never kept.
 *
 * Subscribed at boot; a process without the lib, or that delivers
 * (SES, SMTP), subscribes to nothing.
 */
@Injectable()
export class TestInboxEmailCapture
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
		const outbox = await emailOutboxOf(this.moduleRef)

		if (!outbox?.isInMemory) {
			return
		}

		this.stop = outbox.subscribe(async (email) => {
			await this.testInbox.keepEmail(email)
		})
	}

	onApplicationShutdown(): void {
		this.stop?.()
		this.stop = undefined
	}
}
