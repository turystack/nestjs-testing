import type { TestInboxStore } from '@/inbox/test-inbox.store.js'

/** The part of `S3Client` (`@aws-sdk/client-s3`) the store calls. */
export type S3ClientLike = {
	send(command: unknown): Promise<unknown>
}

/** Builds one command of `@aws-sdk/client-s3` from its input. */
type CommandConstructor = new (input: Record<string, unknown>) => unknown

/** The commands the store sends, as `@aws-sdk/client-s3` exports them. */
export type S3Commands = {
	DeleteObjectsCommand: CommandConstructor
	GetObjectCommand: CommandConstructor
	ListObjectsV2Command: CommandConstructor
	PutObjectCommand: CommandConstructor
}

type ListOutput = {
	Contents?: {
		Key?: string
	}[]
	IsTruncated?: boolean
	NextContinuationToken?: string
}

type GetOutput = {
	Body?: {
		transformToString(encoding?: string): Promise<string>
	}
}

/** S3 deletes at most this many keys per request. */
const DELETE_BATCH = 1000

/**
 * `@aws-sdk/client-s3`, an optional peer, loaded only for a stage. The name
 * sits in a variable so the library builds without it installed.
 */
async function loadS3(): Promise<
	S3Commands & {
		S3Client: new (configuration: { region?: string }) => S3ClientLike
	}
> {
	const moduleName = '@aws-sdk/client-s3'

	try {
		return (await import(moduleName)) as Awaited<ReturnType<typeof loadS3>>
	} catch {
		throw new Error(
			'[TestInbox] the stage test inbox reads S3: install @aws-sdk/client-s3 in the API',
		)
	}
}

/**
 * The stage's test inbox: the bucket SES's receipt rule writes into, and
 * the infra's indexer files by address (`inbox/<address>/…`). The API's
 * role reads, writes and removes under `inbox/` only.
 */
export class S3TestInboxStore implements TestInboxStore {
	readonly name = 's3'

	constructor(
		private readonly bucket: string,
		private readonly client: S3ClientLike,
		private readonly commands: S3Commands,
	) {}

	/** The store of a bucket, with a client of its own. */
	static async create(options: {
		bucket: string
		region?: string
	}): Promise<S3TestInboxStore> {
		const s3 = await loadS3()

		return new S3TestInboxStore(
			options.bucket,
			new s3.S3Client({
				region: options.region,
			}),
			s3,
		)
	}

	async list(prefix: string): Promise<string[]> {
		const found: string[] = []
		let continuationToken: string | undefined

		do {
			const page = (await this.client.send(
				new this.commands.ListObjectsV2Command({
					Bucket: this.bucket,
					Prefix: prefix,
					...(continuationToken && {
						ContinuationToken: continuationToken,
					}),
				}),
			)) as ListOutput

			for (const object of page.Contents ?? []) {
				if (object.Key) {
					found.push(object.Key)
				}
			}

			continuationToken = page.IsTruncated
				? page.NextContinuationToken
				: undefined
		} while (continuationToken)

		return found.sort()
	}

	async read(key: string): Promise<string | undefined> {
		try {
			const object = (await this.client.send(
				new this.commands.GetObjectCommand({
					Bucket: this.bucket,
					Key: key,
				}),
			)) as GetOutput

			return await object.Body?.transformToString('utf-8')
		} catch (error) {
			const name = (
				error as {
					name?: unknown
				}
			)?.name

			if (name === 'NoSuchKey') {
				return undefined
			}

			throw error
		}
	}

	async write(key: string, body: string): Promise<void> {
		await this.client.send(
			new this.commands.PutObjectCommand({
				Body: body,
				Bucket: this.bucket,
				ContentType: 'message/rfc822',
				Key: key,
			}),
		)
	}

	async remove(keys: readonly string[]): Promise<void> {
		for (let start = 0; start < keys.length; start += DELETE_BATCH) {
			await this.client.send(
				new this.commands.DeleteObjectsCommand({
					Bucket: this.bucket,
					Delete: {
						Objects: keys.slice(start, start + DELETE_BATCH).map((key) => ({
							Key: key,
						})),
						Quiet: true,
					},
				}),
			)
		}
	}
}
