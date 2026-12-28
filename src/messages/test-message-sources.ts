import {
	Inject,
	Injectable,
	type OnApplicationBootstrap,
	SetMetadata,
} from '@nestjs/common'
import { DiscoveryService } from '@nestjs/core'

import { TEST_MESSAGE_SOURCE_METADATA } from '@/test-audience.constants.js'
import type {
	TestMessageSource,
	TestSentMessage,
} from '@/test-audience.types.js'

/**
 * Marks a provider as a `TestMessageSource`: the test mailbox of a sender.
 * The class stays a provider of the module that owns the sender — the test
 * audience finds it there.
 *
 * Emails need none: the test inbox answers them on every target. A source
 * is for a channel of its own (a push, a chat message) whose sender keeps
 * what it sent.
 *
 * @example
 * ```ts
 * @RegisterTestMessageSource()
 * @Injectable()
 * export class PushOutbox implements PushSender, TestMessageSource {
 *   readonly provider = 'push-outbox'
 *   async messagesTo(to: string) { return this.kept.filter(…) }
 * }
 * ```
 */
export const RegisterTestMessageSource = () =>
	SetMetadata(TEST_MESSAGE_SOURCE_METADATA, true)

function isMessageSource(instance: unknown): instance is TestMessageSource {
	if (typeof instance !== 'object' || instance === null) {
		return false
	}

	const candidate = instance as Partial<TestMessageSource>

	return (
		typeof candidate.provider === 'string' &&
		typeof candidate.messagesTo === 'function'
	)
}

/** Every registered test mailbox, read together. */
@Injectable()
export class TestMessageSources implements OnApplicationBootstrap {
	private sources: TestMessageSource[] = []

	constructor(
		@Inject(DiscoveryService)
		private readonly discoveryService: DiscoveryService,
	) {}

	onApplicationBootstrap(): void {
		const found = new Set<TestMessageSource>()

		for (const wrapper of this.discoveryService.getProviders()) {
			const metatype = wrapper.metatype as object | undefined | null
			const marked =
				typeof metatype === 'function' &&
				Reflect.getMetadata(TEST_MESSAGE_SOURCE_METADATA, metatype) === true

			if (!marked) {
				continue
			}

			if (!isMessageSource(wrapper.instance)) {
				throw new Error(
					`[TestAudience] ${
						(
							metatype as {
								name: string
							}
						).name
					} is registered as a test message source but does not implement TestMessageSource (provider, messagesTo)`,
				)
			}

			found.add(wrapper.instance)
		}

		this.sources = [
			...found,
		]
	}

	/** What every sender sent to the address, each sender's in its own order. */
	async messagesTo(to: string): Promise<TestSentMessage[]> {
		const messages: TestSentMessage[] = []

		for (const source of this.sources) {
			messages.push(...(await source.messagesTo(to)))
		}

		return messages
	}
}
