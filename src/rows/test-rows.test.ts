import { defineReaders, getRepositoryToken } from '@turystack/nestjs-database'
import { passThroughTransactions } from '@turystack/nestjs-database/testing'
import { boolean, pgTable, text } from 'drizzle-orm/pg-core'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import {
	TestFrozenScenarioException,
	TestOutOfRunScopeException,
	TestRunNotFoundException,
	TestTableNotSeedableException,
} from '@/test-audience.exceptions.js'
import type { ResolvedTestAudienceOptions } from '@/test-audience.types.js'

import { TestRows } from '@/rows/test-rows.js'

type Row = Record<string, unknown>

const RUN_ID = 'e2e-202612160100-1a2b3c4d'

function widgetTable(name: string) {
	return pgTable(name, {
		is_test: boolean('is_test').notNull().default(false),
		organization_id: text('organization_id').notNull(),
		role_id: text('role_id').notNull(),
		widget_id: text('widget_id').primaryKey(),
	})
}

/** Declares readers with the system among them, as every product table does. */
const scoped = widgetTable('scoped_widget')
/** Declares no readers: the repository takes none. */
const open = widgetTable('open_widget')
/** Declares readers without the system one. */
const teamOnly = widgetTable('team_only_widget')

defineReaders(scoped, {
	system: () => undefined,
	team: () => undefined,
})
defineReaders(teamOnly, {
	team: () => undefined,
})

/** What a repository answers: the entity, which does not declare the mark. */
const stored: Row = {
	organization_id: 'org_1',
	role_id: 'rol_old',
	widget_id: 'wdg_1',
}

type RowsSetup = {
	/** The rows of the run it froze. */
	frozenIds?: string[]
	/** Whether the run exists. */
	isOpen?: boolean
	/** The mark the table holds. */
	isTest?: boolean
	/** What a select of the database answers. */
	selected?: Row[]
	stage?: string
}

function rowsOver({
	frozenIds = [],
	isOpen = true,
	isTest = true,
	selected = [],
	stage = 'dev',
}: RowsSetup = {}) {
	const repositories = new Map<
		string,
		{
			findById: ReturnType<typeof vi.fn>
			softDeleteById: ReturnType<typeof vi.fn>
			updateById: ReturnType<typeof vi.fn>
		}
	>()

	for (const name of [
		'scoped_widget',
		'open_widget',
		'team_only_widget',
		'organization',
		'user',
	]) {
		repositories.set(String(getRepositoryToken(name)), {
			findById: vi.fn(async () => ({
				...stored,
			})),
			softDeleteById: vi.fn(async () => undefined),
			updateById: vi.fn(async (_id: string, changes: Row) => ({
				...stored,
				...changes,
			})),
		})
	}

	const testRows = new TestRows(
		{
			model: {
				tenantColumn: 'organization_id',
				tenantTable: 'organization',
				testMarkerColumn: 'is_test',
				userColumn: 'user_id',
				userTable: 'user',
			},
			stage,
			tables: {
				open_widget: open,
				organization: open,
				scoped_widget: scoped,
				team_only_widget: teamOnly,
				uninjected_widget: open,
				user: open,
			},
		} as unknown as ResolvedTestAudienceOptions,
		{
			get: (token: unknown) => {
				const repository = repositories.get(String(token))

				if (!repository) {
					throw new Error('Nest could not find the element')
				}

				return repository
			},
		} as never,
		{
			find: async () =>
				isOpen
					? {
							run_id: RUN_ID,
						}
					: undefined,
			frozenOf: async (_runId: string, _table: string, ids: string[]) =>
				ids.filter((id) => frozenIds.includes(id)),
		} as never,
		{
			assertTrackable: async () => undefined,
			ownershipOf: async () => ({}),
			seedable: async (_table: string, rows: Row[]) => rows,
		} as never,
		{
			raw: {
				select: (fields?: Row) => ({
					from: () => ({
						where: async () =>
							fields
								? [
										{
											mark: isTest,
										},
									]
								: selected,
					}),
				}),
			},
		} as never,
	)

	return {
		repositoryOf: (name: string) =>
			repositories.get(String(getRepositoryToken(name))),
		testRows,
	}
}

const AS_SYSTEM = {
	reader: {
		kind: 'system',
	},
}

describe('the rows of a run, through the real repository', () => {
	beforeAll(() => {
		passThroughTransactions()
	})

	it('reads and writes a row of a table with readers as the system', async () => {
		const { repositoryOf, testRows } = rowsOver()

		const changed = await testRows.change(RUN_ID, 'scoped_widget', 'wdg_1', {
			role_id: 'rol_new',
		})
		await testRows.remove(RUN_ID, 'scoped_widget', 'wdg_1')

		const repository = repositoryOf('scoped_widget')

		expect(changed).toEqual({
			...stored,
			role_id: 'rol_new',
		})
		expect(repository?.findById.mock.calls).toEqual([
			[
				'wdg_1',
				AS_SYSTEM,
			],
			[
				'wdg_1',
				AS_SYSTEM,
			],
		])
		expect(repository?.updateById.mock.calls).toEqual([
			[
				'wdg_1',
				{
					role_id: 'rol_new',
				},
				AS_SYSTEM,
			],
		])
		expect(repository?.softDeleteById.mock.calls).toEqual([
			[
				'wdg_1',
				AS_SYSTEM,
			],
		])
	})

	it('passes no reader to a table that declares none', async () => {
		const { repositoryOf, testRows } = rowsOver()

		await testRows.change(RUN_ID, 'open_widget', 'wdg_1', {
			role_id: 'rol_new',
		})
		await testRows.remove(RUN_ID, 'open_widget', 'wdg_1')

		const repository = repositoryOf('open_widget')

		expect(repository?.findById.mock.calls).toEqual([
			[
				'wdg_1',
				undefined,
			],
			[
				'wdg_1',
				undefined,
			],
		])
		expect(repository?.updateById.mock.calls[0]?.[2]).toBeUndefined()
		expect(repository?.softDeleteById.mock.calls).toEqual([
			[
				'wdg_1',
				undefined,
			],
		])
	})

	it('refuses a table whose readers leave the system out, touching nothing', async () => {
		const { repositoryOf, testRows } = rowsOver()

		await expect(
			testRows.change(RUN_ID, 'team_only_widget', 'wdg_1', {
				role_id: 'rol_new',
			}),
		).rejects.toThrow(
			'"team_only_widget" declares readers (team) without the system one',
		)

		const repository = repositoryOf('team_only_widget')

		expect(repository?.findById).not.toHaveBeenCalled()
		expect(repository?.updateById).not.toHaveBeenCalled()
	})

	it('answers 404 for a run that is not open, whatever is asked', async () => {
		const { repositoryOf, testRows } = rowsOver({
			isOpen: false,
		})

		await expect(
			testRows.find(RUN_ID, 'open_widget', {
				widget_id: 'wdg_1',
			}),
		).rejects.toBeInstanceOf(TestRunNotFoundException)
		await expect(
			testRows.remove(RUN_ID, 'open_widget', 'wdg_1'),
		).rejects.toBeInstanceOf(TestRunNotFoundException)
		expect(repositoryOf('open_widget')?.softDeleteById).not.toHaveBeenCalled()
	})

	it.each([
		'unknown_widget',
		'uninjected_widget',
	])('refuses %s: a table the product has no repository of', async (table) => {
		const { testRows } = rowsOver()

		await expect(
			testRows.find(RUN_ID, table, {
				widget_id: 'wdg_1',
			}),
		).rejects.toBeInstanceOf(TestTableNotSeedableException)
		await expect(testRows.read(RUN_ID, table, 'wdg_1')).rejects.toBeInstanceOf(
			TestTableNotSeedableException,
		)
	})

	it('reads the row as stored, and refuses one that is gone', async () => {
		await expect(
			rowsOver({
				selected: [
					stored,
				],
			}).testRows.read(RUN_ID, 'open_widget', 'wdg_1'),
		).resolves.toEqual(stored)
		await expect(
			rowsOver().testRows.read(RUN_ID, 'open_widget', 'wdg_1'),
		).rejects.toBeInstanceOf(TestOutOfRunScopeException)
	})

	it('refuses a change whose row is removed before it is written', async () => {
		const { repositoryOf, testRows } = rowsOver()

		repositoryOf('open_widget')?.updateById.mockResolvedValueOnce(null)

		await expect(
			testRows.change(RUN_ID, 'open_widget', 'wdg_1', {
				role_id: 'rol_new',
			}),
		).rejects.toBeInstanceOf(TestOutOfRunScopeException)
	})

	it('never changes nor removes a real row, which the table does not mark', async () => {
		const { repositoryOf, testRows } = rowsOver({
			isTest: false,
		})

		await expect(
			testRows.change(RUN_ID, 'open_widget', 'wdg_1', {
				role_id: 'rol_new',
			}),
		).rejects.toBeInstanceOf(TestOutOfRunScopeException)
		await expect(
			testRows.remove(RUN_ID, 'open_widget', 'wdg_1'),
		).rejects.toBeInstanceOf(TestOutOfRunScopeException)
		expect(repositoryOf('open_widget')?.updateById).not.toHaveBeenCalled()
		expect(repositoryOf('open_widget')?.softDeleteById).not.toHaveBeenCalled()
	})

	it('never changes nor removes a row of a tenant, or of a person, the run froze', async () => {
		const ofTenant = rowsOver({
			frozenIds: [
				'org_1',
			],
		})
		const ofPerson = rowsOver({
			frozenIds: [
				'usr_1',
			],
		})

		await expect(
			ofTenant.testRows.change(RUN_ID, 'open_widget', 'wdg_1', {
				role_id: 'rol_new',
			}),
		).rejects.toBeInstanceOf(TestFrozenScenarioException)
		await expect(
			ofPerson.testRows.remove(RUN_ID, 'user', 'usr_1'),
		).rejects.toBeInstanceOf(TestFrozenScenarioException)
		expect(
			ofTenant.repositoryOf('open_widget')?.updateById,
		).not.toHaveBeenCalled()
		expect(ofPerson.repositoryOf('user')?.softDeleteById).not.toHaveBeenCalled()
	})

	it('in prd removes a row of a tenant, never the tenant nor a person', async () => {
		const { repositoryOf, testRows } = rowsOver({
			stage: 'prd',
		})

		await testRows.remove(RUN_ID, 'open_widget', 'wdg_1')
		expect(repositoryOf('open_widget')?.softDeleteById).toHaveBeenCalledTimes(1)

		for (const table of [
			'organization',
			'user',
		]) {
			await expect(
				testRows.remove(RUN_ID, table, 'id_1'),
			).rejects.toBeInstanceOf(TestOutOfRunScopeException)
			expect(repositoryOf(table)?.softDeleteById).not.toHaveBeenCalled()
		}
	})
})
