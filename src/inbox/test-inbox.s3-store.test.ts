import {
	DeleteObjectsCommand,
	GetObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
} from '@aws-sdk/client-s3'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { S3TestInboxStore } from '@/inbox/test-inbox.s3-store.js'

const BUCKET = 'acme-dev-test-inbox'

/** A bucket's store on the real SDK, its requests answered here. */
async function storeAnswering(...answers: unknown[]) {
	const send = vi.spyOn(S3Client.prototype, 'send')

	for (const answer of answers) {
		send.mockImplementationOnce((async () => {
			if (answer instanceof Error) {
				throw answer
			}

			return answer
		}) as never)
	}

	const store = await S3TestInboxStore.create({
		bucket: BUCKET,
		region: 'sa-east-1',
	})

	return {
		send,
		store,
	}
}

describe('S3TestInboxStore', () => {
	afterEach(() => {
		vi.restoreAllMocks()
		vi.doUnmock('@aws-sdk/client-s3')
	})

	it('lists every page under the prefix, sorted, on a client of the region named', async () => {
		const { send, store } = await storeAnswering(
			{
				Contents: [
					{
						Key: 'inbox/a/2.eml',
					},
					{},
				],
				IsTruncated: true,
				NextContinuationToken: 'next',
			},
			{
				Contents: [
					{
						Key: 'inbox/a/1.eml',
					},
				],
				IsTruncated: false,
				NextContinuationToken: 'ignored',
			},
		)

		await expect(store.list('inbox/a/')).resolves.toEqual([
			'inbox/a/1.eml',
			'inbox/a/2.eml',
		])

		const commands = send.mock.calls.map(([command]) => command)

		expect(commands[0]).toBeInstanceOf(ListObjectsV2Command)
		expect(commands.map(({ input }) => input)).toEqual([
			{
				Bucket: BUCKET,
				Prefix: 'inbox/a/',
			},
			{
				Bucket: BUCKET,
				ContinuationToken: 'next',
				Prefix: 'inbox/a/',
			},
		])

		const client = send.mock.contexts[0] as S3Client

		await expect(client.config.region()).resolves.toBe('sa-east-1')
	})

	it('lists nothing in an empty prefix', async () => {
		const { store } = await storeAnswering({})

		await expect(store.list('inbox/a/')).resolves.toEqual([])
	})

	it('reads a message as text, and answers undefined for one that is gone', async () => {
		const { send, store } = await storeAnswering(
			{
				Body: {
					transformToString: async (encoding: string) => `read as ${encoding}`,
				},
			},
			{},
			Object.assign(new Error('gone'), {
				name: 'NoSuchKey',
			}),
		)

		await expect(store.read('inbox/a/1.eml')).resolves.toBe('read as utf-8')
		await expect(store.read('inbox/a/1.eml')).resolves.toBeUndefined()
		await expect(store.read('inbox/a/1.eml')).resolves.toBeUndefined()
		expect(send.mock.calls[0]?.[0]).toBeInstanceOf(GetObjectCommand)
		expect(send.mock.calls[0]?.[0].input).toEqual({
			Bucket: BUCKET,
			Key: 'inbox/a/1.eml',
		})
	})

	it('never reads a refusal as an absent message', async () => {
		const denied = Object.assign(new Error('Access Denied'), {
			name: 'AccessDenied',
		})
		const { store } = await storeAnswering(denied)

		await expect(store.read('inbox/a/1.eml')).rejects.toBe(denied)
	})

	it('writes a message as RFC 822', async () => {
		const { send, store } = await storeAnswering({})

		await store.write('inbox/a/1.eml', 'the message')

		expect(send.mock.calls[0]?.[0]).toBeInstanceOf(PutObjectCommand)
		expect(send.mock.calls[0]?.[0].input).toEqual({
			Body: 'the message',
			Bucket: BUCKET,
			ContentType: 'message/rfc822',
			Key: 'inbox/a/1.eml',
		})
	})

	it('removes a thousand keys per request, which is all S3 takes, and asks nothing for none', async () => {
		const { send, store } = await storeAnswering({}, {})
		const keys = Array.from(
			{
				length: 1001,
			},
			(_, index) => `inbox/a/${index}.eml`,
		)

		await store.remove([])
		expect(send).not.toHaveBeenCalled()

		await store.remove(keys)

		const deleted = send.mock.calls.map(([command]) => {
			expect(command).toBeInstanceOf(DeleteObjectsCommand)

			return (command as DeleteObjectsCommand).input.Delete?.Objects?.map(
				({ Key }) => Key,
			)
		})

		expect(deleted).toEqual([
			keys.slice(0, 1000),
			keys.slice(1000),
		])
	})

	it('says what to install when the SDK is not there', async () => {
		vi.doMock('@aws-sdk/client-s3', () => {
			throw new Error('Cannot find package')
		})

		await expect(
			S3TestInboxStore.create({
				bucket: BUCKET,
			}),
		).rejects.toThrow('install @aws-sdk/client-s3 in the API')
	})
})
