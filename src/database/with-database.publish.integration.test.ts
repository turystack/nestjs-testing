import { Inject, Injectable } from '@nestjs/common'
import {
	defineDatabaseSchema,
	getRepositoryToken,
	Transactional,
} from '@turystack/nestjs-database'
import { defineEvent } from '@turystack/nestjs-events'
import {
	PUBLISHER_ADAPTER,
	PublisherService,
} from '@turystack/nestjs-events/publisher'
import {
	type MemoryPublisherAdapter,
	PublisherTestingModule,
} from '@turystack/nestjs-events/testing'
import { describe, expect } from 'vitest'
import { z } from 'zod'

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

// Typed loosely: this package's zod is another copy than the events library's.
const NoteCreated = defineEvent(
	'note.note_created',
	z.object({
		identifier: z.string(),
	}) as never,
)

@Injectable()
class CreateNoteUseCase {
	constructor(
		@Inject(getRepositoryToken('note' as never))
		private readonly noteRepository: NoteRepository,
		@Inject(PublisherService)
		private readonly publisherService: PublisherService,
	) {}

	readonly seenInside: number[] = []

	countPublished: () => number = () => 0

	@Transactional()
	async execute(title: string): Promise<void> {
		await this.noteRepository.insert({
			title,
		})
		this.publisherService.publish(NoteCreated, {
			identifier: title,
		} as never)
		this.seenInside.push(this.countPublished())
	}
}

@Injectable()
class CreateNotesOrchestrator {
	constructor(
		@Inject(CreateNoteUseCase)
		private readonly createNoteUseCase: CreateNoteUseCase,
	) {}

	@Transactional()
	async execute(titles: string[], refuse: boolean): Promise<void> {
		for (const title of titles) {
			await this.createNoteUseCase.execute(title)
		}

		if (refuse) {
			throw new Error('refused')
		}
	}
}

const databaseTest = withDatabase({
	imports: [
		PublisherTestingModule.register({
			project: 'acme',
		}),
	],
	providers: [
		CreateNoteUseCase,
		CreateNotesOrchestrator,
	],
	schemaResolver: schema as never,
	tables: {
		note: {},
	} as never,
})

function published(database: { get(type: never): unknown }) {
	return (
		database.get(PUBLISHER_ADAPTER as never) as MemoryPublisherAdapter
	).records.map((record) => record.data)
}

describe('publishing on the database', () => {
	databaseTest(
		'holds the events of the use-cases an orchestrator wraps until its commit',
		async ({ database }) => {
			const memoryPublisherAdapter = database.get(
				PUBLISHER_ADAPTER as never,
			) as MemoryPublisherAdapter

			memoryPublisherAdapter.clear()
			database.get(CreateNoteUseCase).countPublished = () =>
				memoryPublisherAdapter.records.length
			await database.get(CreateNotesOrchestrator).execute(
				[
					'first',
					'second',
				],
				false,
			)
			await database.get(PublisherService).flush()

			expect(database.get(CreateNoteUseCase).seenInside.slice(-2)).toEqual([
				0,
				0,
			])
			expect(published(database)).toEqual([
				{
					identifier: 'first',
				},
				{
					identifier: 'second',
				},
			])
		},
	)

	databaseTest(
		'publishes nothing when the orchestrator rolls back',
		async ({ database }) => {
			const memoryPublisherAdapter = database.get(
				PUBLISHER_ADAPTER as never,
			) as MemoryPublisherAdapter

			memoryPublisherAdapter.clear()
			await expect(
				database.get(CreateNotesOrchestrator).execute(
					[
						'third',
					],
					true,
				),
			).rejects.toThrow('refused')
			await database.get(PublisherService).flush()

			expect(published(database)).toEqual([])
			await expect(
				(database.repository('note' as never) as NoteRepository).findMany(),
			).resolves.toEqual([])
		},
	)
})
