import { BadRequestException } from '@nestjs/common'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import {
	TestFactoryUnknownException,
	TestFrozenScenarioException,
	TestOutOfRunScopeException,
} from '@/test-audience.exceptions.js'
import type {
	ResolvedTestAudienceOptions,
	TestFactory,
} from '@/test-audience.types.js'

import { currentTestRunId } from '@/context/test-run-context.js'
import { TestFactories } from '@/factory/test-factories.js'

vi.mock('@turystack/nestjs-database', async (original) => ({
	...(await original<object>()),
	Transactional: () => () => undefined,
}))

const RUN_ID = 'e2e-202612161200-1a2b3c4d'
const ORGANIZATION_ID = 'org_run'
const USER_ID = 'usr_run'

const stockInput = z.object({
	level: z.number().int().min(0),
	organization_id: z.string().min(1),
	user_id: z.string().min(1).optional(),
})

type StockInput = z.infer<typeof stockInput>

/** Uma factory neutra: põe o estoque de uma organização num nível. */
function stockFactoryOf(
	options: { name?: string; scopeOf?: TestFactory<StockInput>['scopeOf'] } = {},
) {
	const runs: (string | undefined)[] = []
	const factory = {
		input: stockInput,
		name: options.name ?? 'stock-level.set',
		run: vi.fn(async (input: StockInput) => {
			runs.push(currentTestRunId())
			return {
				level: input.level,
				organization_id: input.organization_id,
				stock_id: 'stk_1',
			}
		}),
		scopeOf:
			options.scopeOf ??
			((input: StockInput) => ({
				organization_ids: [
					input.organization_id,
				],
				user_ids: input.user_id
					? [
							input.user_id,
						]
					: [],
			})),
	} satisfies TestFactory<StockInput>

	return {
		factory,
		runs,
	}
}

function factoriesOf(input: {
	factories?: TestFactory[]
	frozen?: Partial<Record<string, string[]>>
	organizationIds?: string[]
	stage?: string
	userIds?: string[]
}) {
	const frozenOf = vi.fn(async (_runId: string, table: string, ids: string[]) =>
		(input.frozen?.[table] ?? []).filter((id) => ids.includes(id)),
	)
	const ownershipOf = vi.fn(async () => ({
		organizationIds: new Set(
			input.organizationIds ?? [
				ORGANIZATION_ID,
			],
		),
		runId: RUN_ID,
		userIds: new Set(
			input.userIds ?? [
				USER_ID,
			],
		),
	}))
	const factories = new TestFactories(
		{
			model: {
				tenantTable: 'organization',
				userTable: 'user',
			},
			stage: input.stage ?? 'local',
		} as ResolvedTestAudienceOptions,
		{
			frozenOf,
		} as never,
		{
			ownershipOf,
		} as never,
		input.factories ?? [],
	)

	return {
		factories,
		frozenOf,
		ownershipOf,
	}
}

const BODY = {
	level: 3,
	organization_id: ORGANIZATION_ID,
}

describe('TestFactories', () => {
	it('answers 404 for a name no factory of the project has', async () => {
		const { factory } = stockFactoryOf()
		const { factories } = factoriesOf({
			factories: [
				factory,
			],
		})

		await expect(
			factories.run(RUN_ID, 'stock-level.reset', BODY),
		).rejects.toThrow(TestFactoryUnknownException)
	})

	it('answers 404 in prd, even for a registered name, and never runs it', async () => {
		const { factory } = stockFactoryOf()
		const { factories, ownershipOf } = factoriesOf({
			factories: [
				factory,
			],
			stage: 'prd',
		})

		await expect(
			factories.run(RUN_ID, 'stock-level.set', BODY),
		).rejects.toThrow(TestFactoryUnknownException)
		expect(ownershipOf).not.toHaveBeenCalled()
		expect(factory.run).not.toHaveBeenCalled()
	})

	it("answers 400 with the validation body for an input outside the factory's schema, before reading the run", async () => {
		const { factory } = stockFactoryOf()
		const { factories, ownershipOf } = factoriesOf({
			factories: [
				factory,
			],
		})

		const refused = await factories
			.run(RUN_ID, 'stock-level.set', {
				level: -1,
				organization_id: ORGANIZATION_ID,
			})
			.catch((error: unknown) => error)

		expect(refused).toBeInstanceOf(BadRequestException)
		expect((refused as BadRequestException).getResponse()).toMatchObject({
			code: 'validation.invalid_payload',
			errors: [
				expect.objectContaining({
					path: 'level',
				}),
			],
			status_code: 400,
		})
		expect(ownershipOf).not.toHaveBeenCalled()
		expect(factory.run).not.toHaveBeenCalled()
	})

	it('answers 403 for an organization that is not the run’s', async () => {
		const { factory } = stockFactoryOf()
		const { factories } = factoriesOf({
			factories: [
				factory,
			],
			organizationIds: [],
		})

		await expect(
			factories.run(RUN_ID, 'stock-level.set', BODY),
		).rejects.toThrow(TestOutOfRunScopeException)
		expect(factory.run).not.toHaveBeenCalled()
	})

	it('answers 403 for a person who is not the run’s', async () => {
		const { factory } = stockFactoryOf()
		const { factories } = factoriesOf({
			factories: [
				factory,
			],
			userIds: [],
		})

		await expect(
			factories.run(RUN_ID, 'stock-level.set', {
				...BODY,
				user_id: USER_ID,
			}),
		).rejects.toThrow(TestOutOfRunScopeException)
		expect(factory.run).not.toHaveBeenCalled()
	})

	it('answers 403 for a factory that names nothing it touches', async () => {
		const { factory } = stockFactoryOf({
			scopeOf: () => ({}),
		})
		const { factories, ownershipOf } = factoriesOf({
			factories: [
				factory,
			],
		})

		await expect(
			factories.run(RUN_ID, 'stock-level.set', BODY),
		).rejects.toThrow(TestOutOfRunScopeException)
		expect(ownershipOf).not.toHaveBeenCalled()
		expect(factory.run).not.toHaveBeenCalled()
	})

	it.each([
		{
			body: BODY,
			case: 'an organization',
			frozen: {
				organization: [
					ORGANIZATION_ID,
				],
			},
		},
		{
			body: {
				...BODY,
				user_id: USER_ID,
			},
			case: 'a person',
			frozen: {
				user: [
					USER_ID,
				],
			},
		},
	])('answers 409 for $case of a frozen scenario', async ({ body, frozen }) => {
		const { factory } = stockFactoryOf()
		const { factories, frozenOf } = factoriesOf({
			factories: [
				factory,
			],
			frozen,
		})

		await expect(
			factories.run(RUN_ID, 'stock-level.set', body),
		).rejects.toThrow(TestFrozenScenarioException)
		expect(frozenOf).toHaveBeenCalledWith(RUN_ID, 'organization', [
			ORGANIZATION_ID,
		])
		expect(factory.run).not.toHaveBeenCalled()
	})

	it('runs the factory inside the run with the parsed input and answers what it answered', async () => {
		const { factory, runs } = stockFactoryOf()
		const { factories } = factoriesOf({
			factories: [
				factory,
			],
		})

		await expect(
			factories.run(RUN_ID, 'stock-level.set', {
				...BODY,
				ignored: true,
			}),
		).resolves.toEqual({
			level: 3,
			organization_id: ORGANIZATION_ID,
			stock_id: 'stk_1',
		})
		expect(factory.run).toHaveBeenCalledWith(BODY)
		expect(runs).toEqual([
			RUN_ID,
		])
	})

	it('picks the factory by its name among several', async () => {
		const set = stockFactoryOf()
		const reset = stockFactoryOf({
			name: 'stock-level.reset',
		})
		const { factories } = factoriesOf({
			factories: [
				set.factory,
				reset.factory,
			],
		})

		await factories.run(RUN_ID, 'stock-level.reset', BODY)

		expect(reset.factory.run).toHaveBeenCalledTimes(1)
		expect(set.factory.run).not.toHaveBeenCalled()
	})

	it.each([
		'Stock.set',
		'stock/level',
		'stock:set',
		'stock..set',
		'',
	])('stops the boot on a name the route never reaches: %j', (name) => {
		const { factory } = stockFactoryOf({
			name,
		})

		expect(() =>
			factoriesOf({
				factories: [
					factory,
				],
			}),
		).toThrow(/lowercase words/u)
	})

	it('stops the boot on two factories with the same name', () => {
		const { factory } = stockFactoryOf()
		const { factory: twin } = stockFactoryOf()

		expect(() =>
			factoriesOf({
				factories: [
					factory,
					twin,
				],
			}),
		).toThrow(/two test factories named 'stock-level.set'/u)
	})
})
