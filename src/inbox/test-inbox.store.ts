import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

/**
 * Where the test inbox keeps its messages, by key
 * (`inbox/<address>/<received at>-<message id>.eml`). One abstraction for
 * every target: the stage's bucket SES receives into
 * ({@link S3TestInboxStore}), the local emulator's SES
 * (`EmulatorSesTestInboxStore`), a directory, or this process's memory in a
 * test.
 */
export interface TestInboxStore {
	/** `s3`, `directory`, `memory`, `emulator-ses`: for the logs. */
	readonly name: string
	/**
	 * Only the senders file messages there (the local emulator's SES): the
	 * inbox keeps nothing itself, and `write` refuses.
	 */
	readonly readOnly?: boolean
	/** Every key that starts with `prefix`, sorted. */
	list(prefix: string): Promise<string[]>
	/** A message's text, or undefined when it is gone. */
	read(key: string): Promise<string | undefined>
	write(key: string, body: string): Promise<void>
	/** Removes the keys; one already gone is not an error. */
	remove(keys: readonly string[]): Promise<void>
}

/** How many messages the memory store keeps: the newest. */
const MEMORY_KEPT = 1000

/** The test inbox of one process: what a test of the module uses. */
export class MemoryTestInboxStore implements TestInboxStore {
	readonly name = 'memory'
	private readonly entries = new Map<string, string>()

	async list(prefix: string): Promise<string[]> {
		return [
			...this.entries.keys(),
		]
			.filter((key) => key.startsWith(prefix))
			.sort()
	}

	async read(key: string): Promise<string | undefined> {
		return this.entries.get(key)
	}

	async write(key: string, body: string): Promise<void> {
		this.entries.delete(key)
		this.entries.set(key, body)

		for (const oldest of this.entries.keys()) {
			if (this.entries.size <= MEMORY_KEPT) {
				break
			}

			this.entries.delete(oldest)
		}
	}

	async remove(keys: readonly string[]): Promise<void> {
		for (const key of keys) {
			this.entries.delete(key)
		}
	}
}

/**
 * The test inbox in a directory: every process on the machine that points at
 * it reads the same messages.
 */
export class DirectoryTestInboxStore implements TestInboxStore {
	readonly name = 'directory'

	constructor(private readonly directory: string) {}

	/** The file of a key, refused when the key would leave the directory. */
	private pathOf(key: string): string {
		const resolved = path.resolve(this.directory, key)
		const root = path.resolve(this.directory)

		if (!resolved.startsWith(`${root}${path.sep}`)) {
			throw new Error(`[TestInbox] the key '${key}' leaves the inbox directory`)
		}

		return resolved
	}

	async list(prefix: string): Promise<string[]> {
		const root = path.resolve(this.directory)
		const found: string[] = []
		const walk = async (directory: string): Promise<void> => {
			const children = await readdir(directory, {
				withFileTypes: true,
			}).catch(() => [])

			for (const child of children) {
				const childPath = path.join(directory, child.name)

				if (child.isDirectory()) {
					await walk(childPath)

					continue
				}

				const key = path.relative(root, childPath).split(path.sep).join('/')

				if (key.startsWith(prefix)) {
					found.push(key)
				}
			}
		}

		await walk(root)

		return found.sort()
	}

	async read(key: string): Promise<string | undefined> {
		return readFile(this.pathOf(key), 'utf8').catch(() => undefined)
	}

	async write(key: string, body: string): Promise<void> {
		const file = this.pathOf(key)

		await mkdir(path.dirname(file), {
			recursive: true,
		})
		await writeFile(file, body, 'utf8')
	}

	async remove(keys: readonly string[]): Promise<void> {
		for (const key of keys) {
			await rm(this.pathOf(key), {
				force: true,
			})
		}
	}
}
