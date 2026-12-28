import { Inject, Injectable } from '@nestjs/common'
import {
	defineDatabaseSchema,
	getRepositoryToken,
	Transactional,
} from '@turystack/nestjs-database'
import { passThroughTransactions } from '@turystack/nestjs-database/testing'
import { afterAll, describe, expect, it, vi } from 'vitest'

import { withDatabase } from '@/database.js'

type NoteRepository = {
	findMany(): Promise<
		{
			title: string
		}[]
	>
	insert(row: { title: string }): Promise<unknown>
}

const schema = defineDatabaseSchema((builder) => ({
	note: builder.table({
		note_id: builder.uuid().primaryKey().defaultRandom(),
		title: builder.text().notNull(),
	}),
}))

@Injectable()
class WriteNotes {
	constructor(
		@Inject(getRepositoryToken('note' as never))
		private readonly noteRepository: NoteRepository,
	) {}

	@Transactional()
	async execute(titles: string[], refuse: boolean): Promise<void> {
		for (const title of titles) {
			await this.noteRepository.insert({
				title,
			})
		}

		if (refuse) {
			throw new Error('refused')
		}
	}
}

const databaseTest = withDatabase({
	providers: [
		WriteNotes,
	],
	schemaResolver: schema as never,
	seed: (database) =>
		(database.repository('note' as never) as NoteRepository).insert({
			title: 'seeded',
		}),
	tables: {
		note: {},
	} as never,
})

function titles(database: {
	repository(name: never): unknown
}): Promise<string[]> {
	return (database.repository('note' as never) as NoteRepository)
		.findMany()
		.then((rows) => rows.map((row) => row.title).sort())
}

describe('withDatabase', () => {
	databaseTest('starts every case from the seed', async ({ database }) => {
		await expect(titles(database)).resolves.toEqual([
			'seeded',
		])
		await database.get(WriteNotes).execute(
			[
				'first',
			],
			false,
		)
		await expect(titles(database)).resolves.toEqual([
			'first',
			'seeded',
		])
	})

	databaseTest(
		'rolls back what the case before wrote',
		async ({ database }) => {
			await expect(titles(database)).resolves.toEqual([
				'seeded',
			])
		},
	)

	databaseTest(
		'keeps a refused transactional method atomic, under the case’s own transaction',
		async ({ database }) => {
			await database.get(WriteNotes).execute(
				[
					'kept',
				],
				false,
			)
			await expect(
				database.get(WriteNotes).execute(
					[
						'lost',
						'also lost',
					],
					true,
				),
			).rejects.toThrow('refused')
			await expect(titles(database)).resolves.toEqual([
				'kept',
				'seeded',
			])
		},
	)

	databaseTest(
		'lets a committed case write on its own connections',
		{
			meta: {
				committed: true,
			},
		},
		async ({ database }) => {
			await Promise.all([
				database.get(WriteNotes).execute(
					[
						'racing one',
					],
					false,
				),
				database.get(WriteNotes).execute(
					[
						'racing two',
					],
					false,
				),
			])
			await expect(titles(database)).resolves.toEqual([
				'racing one',
				'racing two',
				'seeded',
			])
		},
	)

	databaseTest(
		'starts from the seed again after a committed case',
		async ({ database }) => {
			await expect(titles(database)).resolves.toEqual([
				'seeded',
			])
		},
	)

	databaseTest.fails(
		'reports the failure of the case itself, its rows rolled back',
		async ({ database }) => {
			await database.get(WriteNotes).execute(
				[
					'written by the failed case',
				],
				false,
			)
			throw new Error('the case failed')
		},
	)

	databaseTest(
		'starts from the seed again after a failed case',
		async ({ database }) => {
			await expect(titles(database)).resolves.toEqual([
				'seeded',
			])
		},
	)

	it('leaves a unit case without a database, its transactional methods running as written', async () => {
		passThroughTransactions()

		const written: string[] = []
		const writeNotes = new WriteNotes({
			findMany: async () => [],
			insert: async (row) => {
				written.push(row.title)
			},
		})

		await writeNotes.execute(
			[
				'unit',
			],
			false,
		)
		expect(written).toEqual([
			'unit',
		])
	})
})

describe('withDatabase, declared inside a describe', () => {
	const scopedTest = withDatabase({
		providers: [
			WriteNotes,
		],
		schemaResolver: schema as never,
		tables: {
			note: {},
		} as never,
	})

	scopedTest(
		'boots a database of its own for the describe',
		async ({ database }) => {
			await expect(titles(database)).resolves.toEqual([])
		},
	)
})

describe('withDatabase, where no database case runs', () => {
	const seed = vi.fn(async () => undefined)

	// Declared first, so it runs after the one of `withDatabase`.
	afterAll(() => {
		expect(seed).not.toHaveBeenCalled()
	})

	const unusedTest = withDatabase({
		providers: [
			WriteNotes,
		],
		schemaResolver: schema as never,
		seed,
		tables: {
			note: {},
		} as never,
	})

	unusedTest.skip('is not chosen', () => undefined)

	it('boots no database for the unit cases', () => {
		expect(seed).not.toHaveBeenCalled()
	})
})
