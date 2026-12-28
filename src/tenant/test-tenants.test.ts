import { passThroughTransactions } from '@turystack/nestjs-database/testing'
import { getTableName } from 'drizzle-orm'
import { boolean, type PgTable, pgTable, text } from 'drizzle-orm/pg-core'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import {
	TestFrozenScenarioException,
	TestOutOfRunScopeException,
} from '@/test-audience.exceptions.js'
import { DEFAULT_TEST_AUDIENCE_MODEL } from '@/test-audience.module.js'
import type { ResolvedTestAudienceOptions } from '@/test-audience.types.js'

import { escapeLikePattern } from '@/support/test-audience.tables.js'
import { TestTenants, tenantLabel } from '@/tenant/test-tenants.js'

describe('tenantLabel', () => {
	it.each([
		{
			expected: 'member',
			label: 'member.e2e.test.ts',
		},
		{
			expected: 'iam',
			label: 'iam.smoke.e2e.ts',
		},
		{
			expected: 'test-audience',
			label: 'test-audience.e2e.test.ts',
		},
		{
			expected: 'billing-flow',
			label: 'Billing Flow!',
		},
		{
			expected: 'tenant',
			label: '***',
		},
		{
			expected: 'a'.repeat(40),
			label: 'a'.repeat(80),
		},
	])('reads $label as $expected', ({ expected, label }) => {
		expect(tenantLabel(label)).toBe(expected)
	})
})

describe('the address of a run', () => {
	const runId = 'e2e-202611231200-1a2b3c4d'
	const testTenants = new TestTenants(
		{
			emailDomain: 'E2E.Acme.Test',
			stage: 'dev',
		} as ResolvedTestAudienceOptions,
		undefined as never,
		undefined as never,
		undefined as never,
	)

	it('is e2e+<stage>-<run_id>-<label>@<domain>, lowercase', () => {
		expect(testTenants.addressOf(runId, 'member.e2e.test.ts')).toBe(
			`e2e+dev-${runId}-member@e2e.acme.test`,
		)
	})

	it.each([
		`e2e+dev-${runId}-member@e2e.acme.test`,
		`E2E+DEV-${runId.toUpperCase()}-Member@E2E.ACME.TEST`,
		`e2e+dev-${runId}-a-b-c@e2e.acme.test`,
	])('names its run in %s', (email) => {
		expect(testTenants.runOfAddress(email)).toBe(runId)
		expect(testTenants.isRunAddress(runId, email)).toBe(true)
	})

	it.each([
		{
			case: 'another run',
			email: 'e2e+dev-e2e-202611231200-ffffffff-member@e2e.acme.test',
		},
		{
			case: 'another stage',
			email: `e2e+prd-${runId}-member@e2e.acme.test`,
		},
		{
			case: 'another domain',
			email: `e2e+dev-${runId}-member@acme.test`,
		},
		{
			case: 'a domain that only ends like it',
			email: `e2e+dev-${runId}-member@evil-e2e.acme.test`,
		},
		{
			case: 'no label',
			email: `e2e+dev-${runId}-@e2e.acme.test`,
		},
		{
			case: 'a label with an @',
			email: `e2e+dev-${runId}-a@b@e2e.acme.test`,
		},
		{
			case: 'a customer',
			email: 'someone@customer.com',
		},
	])("is not the run's for $case", ({ email }) => {
		expect(testTenants.isRunAddress(runId, email)).toBe(false)
	})
})

describe('the phone range of a run', () => {
	const runId = 'e2e-202611231200-1a2b3c4d'
	const tenantsOf = (stage: string) =>
		new TestTenants(
			{
				emailDomain: 'e2e.acme.test',
				stage,
			} as ResolvedTestAudienceOptions,
			undefined as never,
			undefined as never,
			undefined as never,
		)
	const testTenants = tenantsOf('dev')

	it('is forty area codes of the NANP fiction block, the same every time it is asked', () => {
		const prefixes = testTenants.phonePrefixesOf(runId)

		expect(prefixes).toHaveLength(40)
		expect(new Set(prefixes).size).toBe(40)

		for (const prefix of prefixes) {
			expect(prefix).toMatch(/^\+1[2-9]\d{2}55501$/u)
			expect(prefix.slice(3, 5)).not.toBe('11')
		}

		expect(testTenants.phonePrefixesOf(runId)).toEqual(prefixes)
	})

	it('changes with the run and with the stage', () => {
		const runs = Array.from(
			{
				length: 20,
			},
			(_, index) =>
				testTenants
					.phonePrefixesOf(
						`e2e-202611231200-${index.toString(16).padStart(8, '0')}`,
					)
					.join(),
		)

		expect(new Set(runs).size).toBeGreaterThan(1)
		expect(
			[
				'dev',
				'stg',
				'prd',
				'e2e',
			].map((stage) => tenantsOf(stage).phonePrefixesOf(runId).join()),
		).not.toEqual(Array(4).fill(testTenants.phonePrefixesOf(runId).join()))
	})

	it.each([
		'',
		' ',
		'(',
		'-',
	])(
		'holds every number of it, written with %j between the digits',
		(separator) => {
			const [prefix = ''] = testTenants.phonePrefixesOf(runId)
			const area = prefix.slice(2, 5)

			expect(testTenants.isRunPhone(runId, `${prefix}00`)).toBe(true)
			expect(testTenants.isRunPhone(runId, `${prefix}99`)).toBe(true)
			expect(
				testTenants.isRunPhone(
					runId,
					`+1${separator}${area}${separator}555${separator}0142`,
				),
			).toBe(true)
		},
	)

	it('holds no number outside it', () => {
		const prefixes = testTenants.phonePrefixesOf(runId)
		const [prefix = ''] = prefixes
		const other = [
			'dev',
			'stg',
			'prd',
		]
			.flatMap((stage) =>
				Array.from(
					{
						length: 30,
					},
					(_, index) =>
						tenantsOf(stage).phonePrefixesOf(
							`e2e-202611231200-${index.toString(16).padStart(8, '0')}`,
						),
				),
			)
			.find((candidate) => !candidate.some((each) => prefixes.includes(each)))

		expect(other).toBeDefined()

		for (const phone of [
			`${other?.[0]}00`,
			`${prefix}0`,
			`${prefix}000`,
			`${prefix.replace('55501', '55502')}00`,
			'+5511987654321',
			`e2e+dev-${runId}-ana@e2e.acme.test`,
		]) {
			expect(testTenants.isRunPhone(runId, phone)).toBe(false)
		}
	})
})

describe('escapeLikePattern', () => {
	it('keeps % and _ literal, and the escape itself', () => {
		expect(escapeLikePattern('e2e_dev%@a\\b')).toBe('e2e\\_dev\\%@a\\\\b')
	})
})

describe('the tenants a run creates and owns', () => {
	const runId = 'e2e-202611231200-1a2b3c4d'
	const otherRunId = 'e2e-202611231200-ffffffff'
	const organization = pgTable('organization', {
		is_test: boolean('is_test').notNull(),
		organization_id: text('organization_id').primaryKey(),
	})
	const membership = pgTable('membership', {
		organization_id: text('organization_id').notNull(),
		user_id: text('user_id').notNull(),
	})
	const user = pgTable('user', {
		email: text('email'),
		is_test: boolean('is_test').notNull(),
		phone: text('phone'),
		user_id: text('user_id').primaryKey(),
	})
	const addressOnlyUser = pgTable('user', {
		email: text('email').notNull(),
		is_test: boolean('is_test').notNull(),
		user_id: text('user_id').primaryKey(),
	})
	/** A member table that names neither the tenant nor the person. */
	const strangeMembership = pgTable('membership', {
		membership_id: text('membership_id').primaryKey(),
	})

	/** The tenants over a database that answers each table's rows, and a ledger that records. */
	function tenantsOver(
		setup: {
			answered?: {
				organization_id?: string
				user_id: string
			}
			frozenIds?: string[]
			people?: string[]
			recordedBy?: string
			rows?: Record<string, Record<string, unknown>[]>
			tables?: Record<string, PgTable>
		} = {},
	) {
		const create = vi.fn(async () => ({
			email: 'answered',
			...(setup.answered ?? {
				organization_id: 'org_1',
				user_id: 'usr_1',
			}),
		}))
		const record = vi.fn(async () => undefined)
		const select = vi.fn(() => ({
			from: (table: PgTable) => {
				const where = async () => setup.rows?.[getTableName(table)] ?? []

				return {
					innerJoin: () => ({
						where,
					}),
					where,
				}
			},
		}))
		const testTenants = new TestTenants(
			{
				emailDomain: 'e2e.acme.test',
				model: DEFAULT_TEST_AUDIENCE_MODEL,
				stage: 'dev',
				tables: setup.tables ?? {
					membership,
					organization,
					user,
				},
			} as unknown as ResolvedTestAudienceOptions,
			{
				raw: {
					select,
					selectDistinct: select,
				},
			} as never,
			{
				frozenOf: async (_runId: string, _table: string, ids: string[]) =>
					ids.filter((id) => setup.frozenIds?.includes(id)),
				peopleOf: async () => setup.people ?? [],
				record,
				runIds: async () => [
					runId,
				],
				runRecording: async () => setup.recordedBy,
			} as never,
			{
				create,
			} as never,
		)

		return {
			create,
			record,
			select,
			testTenants,
		}
	}

	beforeAll(() => {
		passThroughTransactions()
	})

	it('records a person the factory gave no organization, and only them', async () => {
		const { create, record, testTenants } = tenantsOver({
			answered: {
				user_id: 'usr_1',
			},
		})

		await testTenants.create(runId, 'guest')

		expect(create).toHaveBeenCalledWith({
			email: `e2e+dev-${runId}-guest@e2e.acme.test`,
			name: `${runId}-guest`,
			phone: expect.stringMatching(/^\+1\d{10}$/u),
			slug: `${runId}-guest`,
		})
		expect(record.mock.calls).toEqual([
			[
				runId,
				[
					{
						id: 'usr_1',
						table: 'user',
					},
				],
				'tenant',
			],
		])
	})

	it("hands the factory the test's attributes and authorization when their contacts are the run's", async () => {
		const { create, testTenants } = tenantsOver({
			answered: {
				user_id: 'usr_1',
			},
		})
		const contacts = [
			{
				email: testTenants.addressOf(runId, 'ana'),
				phone: `${testTenants.phonePrefixesOf(runId)[0]}00`,
			},
			{
				email: null,
			},
			{
				kind: 'team',
			},
		]

		for (const attributes of contacts) {
			await testTenants.create(runId, 'ana', {
				attributes,
				transaction_id: 'txn_1',
			})
			expect(create).toHaveBeenLastCalledWith(
				expect.objectContaining({
					attributes,
					transaction_id: 'txn_1',
				}),
			)
		}
	})

	it.each([
		{
			email: 'someone@customer.com',
		},
		{
			email: 42,
		},
		{
			phone: '+5511987654321',
		},
		{
			phone: null,
		},
	])(
		"never hands the factory a contact that is not the run's: %j",
		async (attributes) => {
			const { create, record, testTenants } = tenantsOver()

			await expect(
				testTenants.create(runId, 'ana', {
					attributes,
				}),
			).rejects.toBeInstanceOf(TestOutOfRunScopeException)
			expect(create).not.toHaveBeenCalled()
			expect(record).not.toHaveBeenCalled()
		},
	)

	it('takes an organization the call founded, or the run already recorded', async () => {
		const marked = {
			organization: [
				{
					id: 'org_1',
				},
			],
		}

		for (const setup of [
			{
				rows: marked,
			},
			{
				recordedBy: runId,
				rows: marked,
			},
			{
				rows: marked,
				tables: {
					organization,
					user,
				},
			},
		]) {
			const { record, testTenants } = tenantsOver(setup)

			await testTenants.create(runId, 'ana')
			expect(record).toHaveBeenCalledWith(
				runId,
				[
					{
						id: 'org_1',
						table: 'organization',
					},
					{
						id: 'usr_1',
						table: 'user',
					},
				],
				'tenant',
			)
		}
	})

	it('refuses an organization of another run, or one others hold, and one the run froze', async () => {
		const marked = [
			{
				id: 'org_1',
			},
		]
		const ofAnotherRun = tenantsOver({
			recordedBy: otherRunId,
			rows: {
				organization: marked,
			},
		})
		const heldByOthers = tenantsOver({
			rows: {
				membership: [
					{
						id: 'org_1',
					},
					{
						id: 'org_1',
					},
				],
				organization: marked,
			},
		})
		const frozen = tenantsOver({
			frozenIds: [
				'org_1',
			],
			recordedBy: runId,
			rows: {
				organization: marked,
			},
		})

		for (const { testTenants } of [
			ofAnotherRun,
			heldByOthers,
		]) {
			await expect(testTenants.create(runId, 'ana')).rejects.toThrow(
				"organization org_1, which is not this run's",
			)
		}
		await expect(
			frozen.testTenants.create(runId, 'ana'),
		).rejects.toBeInstanceOf(TestFrozenScenarioException)

		for (const { record } of [
			ofAnotherRun,
			heldByOthers,
			frozen,
		]) {
			expect(record).not.toHaveBeenCalled()
		}
	})

	it('asks no phone of a people table that has none', async () => {
		const { select, testTenants } = tenantsOver({
			people: [
				'usr_1',
			],
			rows: {
				user: [
					{
						email: 'someone@customer.com',
						id: 'usr_1',
					},
				],
			},
			tables: {
				membership,
				organization,
				user: addressOnlyUser,
			},
		})

		await expect(testTenants.takenPhonesOf(runId)).resolves.toEqual([])
		await expect(
			testTenants.isTestPersonAt('usr_1', '+5511987654321'),
		).resolves.toBe(false)
		expect(select).not.toHaveBeenCalled()
		await expect(
			testTenants.isRunContact(runId, '+5511987654321'),
		).resolves.toBe(false)
	})

	it.each<{
		case: string
		tables: Record<string, PgTable>
	}>([
		{
			case: 'no member table',
			tables: {
				organization,
				user,
			},
		},
		{
			case: 'a member table naming neither tenant nor person',
			tables: {
				membership: strangeMembership,
				organization,
				user,
			},
		},
	])(
		'knows no founder nor member in a model with $case',
		async ({ tables }) => {
			const { testTenants } = tenantsOver({
				rows: {
					organization: [
						{
							id: 'org_1',
						},
					],
				},
				tables,
			})

			await expect(
				testTenants.foundedBy([
					'usr_1',
				]),
			).resolves.toEqual([])
			await expect(
				testTenants.membersWithoutAddressOf([
					'org_1',
				]),
			).resolves.toEqual([])
			await expect(testTenants.markOf('org_1')).resolves.toBeUndefined()
		},
	)

	it("marks a test tenant with the ledger's run, or the one all its members name", async () => {
		const rows = (people: Record<string, unknown>[]) => ({
			membership: [
				{
					id: 'usr_1',
				},
			],
			organization: [
				{
					id: 'org_1',
				},
			],
			user: people,
		})
		const mark = {
			e2e_run_id: runId,
			tenant_id: 'org_1',
		}
		const { testTenants } = tenantsOver()
		const ofTheRun = {
			email: testTenants.addressOf(runId, 'ana'),
		}
		const byPhone = {
			email: null,
			phone: `${testTenants.phonePrefixesOf(runId)[0]}00`,
		}

		await expect(
			tenantsOver({
				recordedBy: runId,
				rows: rows([]),
			}).testTenants.markOf('org_1'),
		).resolves.toEqual(mark)
		await expect(
			tenantsOver({
				rows: rows([
					ofTheRun,
					byPhone,
				]),
			}).testTenants.markOf('org_1'),
		).resolves.toEqual(mark)
		await expect(
			tenantsOver({
				rows: rows([
					ofTheRun,
					{
						email: 'someone@customer.com',
					},
				]),
			}).testTenants.markOf('org_1'),
		).resolves.toBeUndefined()
		await expect(
			tenantsOver({
				rows: rows([
					{
						email: null,
						phone: null,
					},
				]),
			}).testTenants.markOf('org_1'),
		).resolves.toBeUndefined()
		// A customer's tenant is not marked at all.
		await expect(
			tenantsOver({
				recordedBy: runId,
			}).testTenants.markOf('org_1'),
		).resolves.toBeUndefined()
	})
})
