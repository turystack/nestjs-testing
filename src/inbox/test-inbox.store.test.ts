import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { S3TestInboxStore } from '@/inbox/test-inbox.s3-store.js'
import {
	DirectoryTestInboxStore,
	MemoryTestInboxStore,
	type TestInboxStore,
} from '@/inbox/test-inbox.store.js'

/** A bucket in memory behind the four S3 commands the store sends, one page of two keys at a time. */
function fakeBucket() {
	const objects = new Map<string, string>()
	const sent: {
		command: string
		input: Record<string, unknown>
	}[] = []
	const command = (name: string) =>
		class {
			readonly name = name
			constructor(readonly input: Record<string, unknown>) {}
		}
	const client = {
		async send(request: unknown) {
			const { input, name } = request as {
				input: Record<string, unknown>
				name: string
			}

			sent.push({
				command: name,
				input,
			})

			if (name === 'list') {
				const keys = [
					...objects.keys(),
				]
					.filter((key) => key.startsWith(String(input.Prefix)))
					.sort()
				const start = Number(input.ContinuationToken ?? 0)
				const page = keys.slice(start, start + 2)
				const more = start + 2 < keys.length

				return {
					Contents: page.map((key) => ({
						Key: key,
					})),
					IsTruncated: more,
					...(more && {
						NextContinuationToken: String(start + 2),
					}),
				}
			}

			if (name === 'get') {
				const body = objects.get(String(input.Key))

				if (body === undefined) {
					throw Object.assign(new Error('gone'), {
						name: 'NoSuchKey',
					})
				}

				return {
					Body: {
						transformToString: async () => body,
					},
				}
			}

			if (name === 'put') {
				objects.set(String(input.Key), String(input.Body))

				return {}
			}

			const removal = input.Delete as {
				Objects: {
					Key: string
				}[]
			}

			for (const object of removal.Objects) {
				objects.delete(object.Key)
			}

			return {}
		},
	}

	return {
		sent,
		store: new S3TestInboxStore('dev-acme-test-inbox-a1b2c3', client, {
			DeleteObjectsCommand: command('delete'),
			GetObjectCommand: command('get'),
			ListObjectsV2Command: command('list'),
			PutObjectCommand: command('put'),
		}),
	}
}

const directories: string[] = []

afterAll(async () => {
	for (const directory of directories) {
		await rm(directory, {
			force: true,
			recursive: true,
		})
	}
})

async function directoryStore(): Promise<TestInboxStore> {
	const directory = await mkdtemp(path.join(tmpdir(), 'test-inbox-'))

	directories.push(directory)

	return new DirectoryTestInboxStore(directory)
}

describe.each([
	{
		make: async (): Promise<TestInboxStore> => new MemoryTestInboxStore(),
		name: 'memory',
	},
	{
		make: directoryStore,
		name: 'directory',
	},
	{
		make: async (): Promise<TestInboxStore> => fakeBucket().store,
		name: 's3',
	},
])('the $name store', ({ make }) => {
	it('lists by prefix in key order, reads, and removes — a key already gone included', async () => {
		const store = await make()

		await store.write('inbox/b@acme.test/2.eml', 'two')
		await store.write('inbox/a@acme.test/3.eml', 'three')
		await store.write('inbox/a@acme.test/1.eml', 'one')
		await store.write('raw/m-1', 'raw')

		await expect(store.list('inbox/a@acme.test/')).resolves.toEqual([
			'inbox/a@acme.test/1.eml',
			'inbox/a@acme.test/3.eml',
		])
		await expect(store.list('inbox/')).resolves.toHaveLength(3)
		await expect(store.read('inbox/a@acme.test/3.eml')).resolves.toBe('three')

		await store.remove([
			'inbox/a@acme.test/1.eml',
			'inbox/never@acme.test/9.eml',
		])

		await expect(store.list('inbox/a@acme.test/')).resolves.toEqual([
			'inbox/a@acme.test/3.eml',
		])
		await expect(store.read('inbox/a@acme.test/1.eml')).resolves.toBeUndefined()
	})
})

describe('the s3 store', () => {
	it('pages the listing and files a message as RFC 822 in its bucket', async () => {
		const bucket = fakeBucket()

		for (const index of [
			1,
			2,
			3,
			4,
			5,
		]) {
			await bucket.store.write(`inbox/a@acme.test/${index}.eml`, 'x')
		}

		await expect(bucket.store.list('inbox/')).resolves.toHaveLength(5)
		expect(
			bucket.sent.filter((request) => request.command === 'list'),
		).toHaveLength(3)
		expect(bucket.sent[0]?.input).toEqual({
			Body: 'x',
			Bucket: 'dev-acme-test-inbox-a1b2c3',
			ContentType: 'message/rfc822',
			Key: 'inbox/a@acme.test/1.eml',
		})
	})

	it('lets an error other than a missing key through', async () => {
		const failing = new S3TestInboxStore(
			'bucket',
			{
				send: async () => {
					throw Object.assign(new Error('denied'), {
						name: 'AccessDenied',
					})
				},
			},
			{
				DeleteObjectsCommand: class {},
				GetObjectCommand: class {},
				ListObjectsV2Command: class {},
				PutObjectCommand: class {},
			} as never,
		)

		await expect(failing.read('inbox/a@acme.test/1.eml')).rejects.toThrow(
			'denied',
		)
	})
})

describe('the directory store', () => {
	it('refuses a key that would leave its directory', async () => {
		const store = await directoryStore()

		await expect(store.write('../outside.eml', 'x')).rejects.toThrow(
			/leaves the inbox directory/u,
		)
	})
})
