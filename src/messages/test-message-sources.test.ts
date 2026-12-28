import { Injectable, Module } from '@nestjs/common'
import { DiscoveryModule } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { describe, expect, it } from 'vitest'

import type { TestMessageSource } from '@/test-audience.types.js'

import {
	RegisterTestMessageSource,
	TestMessageSources,
} from '@/messages/test-message-sources.js'

@RegisterTestMessageSource()
@Injectable()
class PushOutbox implements TestMessageSource {
	readonly provider = 'push-outbox'

	async messagesTo(to: string) {
		return [
			{
				text: 'first push',
				to,
			},
			{
				text: 'second push',
				to,
			},
		]
	}
}

@RegisterTestMessageSource()
@Injectable()
class ChatOutbox implements TestMessageSource {
	readonly provider = 'chat-outbox'

	async messagesTo(to: string) {
		return [
			{
				text: 'chat',
				to,
			},
		]
	}
}

@Injectable()
class UnmarkedOutbox implements TestMessageSource {
	readonly provider = 'unmarked'

	async messagesTo(to: string) {
		return [
			{
				text: 'never read',
				to,
			},
		]
	}
}

@RegisterTestMessageSource()
@Injectable()
class NamedOnly {
	readonly provider = 'named-only'
}

/** What its provider factory answers is not an object at all. */
@RegisterTestMessageSource()
class AnswersNothing {
	constructor() {
		// biome-ignore lint/correctness/noConstructorReturn: a class whose instance is a function
		return (() => undefined) as never
	}
}

async function sourcesWith(providers: unknown[]): Promise<TestMessageSources> {
	@Module({
		providers: providers as never[],
	})
	class DomainModule {}

	const moduleRef = await Test.createTestingModule({
		imports: [
			DiscoveryModule,
			DomainModule,
		],
		providers: [
			TestMessageSources,
		],
	}).compile()

	await moduleRef.init()

	return moduleRef.get(TestMessageSources)
}

describe('TestMessageSources', () => {
	it('reads every registered mailbox together, each in its own order and once whatever its tokens', async () => {
		const sources = await sourcesWith([
			PushOutbox,
			{
				provide: 'PUSH_SENDER',
				useExisting: PushOutbox,
			},
			{
				provide: 'CHAT_SENDER',
				useClass: ChatOutbox,
			},
			UnmarkedOutbox,
		])
		const messages = await sources.messagesTo('+12025550100')

		expect(messages.map((message) => message.text)).toEqual([
			'first push',
			'second push',
			'chat',
		])
	})

	it.each([
		NamedOnly,
		AnswersNothing,
	])(
		'refuses, at boot, %o: registered, but no message source',
		async (type) => {
			await expect(
				sourcesWith([
					type,
				]),
			).rejects.toThrow(
				`${type.name} is registered as a test message source but does not implement TestMessageSource (provider, messagesTo)`,
			)
		},
	)
})
