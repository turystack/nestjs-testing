import { describe, expect, it, vi } from 'vitest'

import {
	TestOperatorKeyOutsidePlatformException,
	TestOperatorKeysNotOfferedException,
	TestOperatorKeyUnknownException,
	TestOperatorsNotOfferedException,
} from '@/test-audience.exceptions.js'
import type {
	ResolvedTestAudienceOptions,
	TestOperatorFactory,
} from '@/test-audience.types.js'

import { TestOperators } from '@/operator/test-operators.js'

const RUN_ID = 'e2e-202611281200-1a2b3c4d'

const CATALOGUE = {
	keys: [
		'backoffice:organization.read',
		'backoffice:profile.read',
		'backoffice:user.read',
		'console:profile.read',
	],
	platformKeys: [
		'backoffice:organization.read',
		'backoffice:profile.read',
		'backoffice:user.read',
	],
}

function operatorsOf(factory: TestOperatorFactory | undefined) {
	return new TestOperators(
		{} as ResolvedTestAudienceOptions,
		undefined as never,
		undefined as never,
		undefined as never,
		factory,
	)
}

function factoryOf(catalogue?: TestOperatorFactory['catalogue']) {
	return {
		...(catalogue
			? {
					catalogue,
				}
			: {}),
		create: vi.fn(),
	} satisfies TestOperatorFactory
}

/**
 * The keys are checked before the run is entered: a refusal writes nothing
 * and never reaches the factory. The proof of what the factory answers runs
 * in the transaction, against a real database (the Integration Tests).
 */
describe('the keys of a narrowed operator', () => {
	it('answers 404 when the project offers no operator at all', () => {
		expect(() =>
			operatorsOf(undefined).create(RUN_ID, 'operator', {
				keys: [],
			}),
		).toThrow(TestOperatorsNotOfferedException)
	})

	it('refuses keys when the factory declares no catalogue to check them against', () => {
		const factory = factoryOf()

		expect(() =>
			operatorsOf(factory).create(RUN_ID, 'operator', {
				keys: [
					'backoffice:user.read',
				],
			}),
		).toThrow(TestOperatorKeysNotOfferedException)
		expect(factory.create).not.toHaveBeenCalled()
	})

	it.each([
		{
			case: 'a key the product does not ship',
			keys: [
				'backoffice:user.read',
				'backoffice:user.delete',
			],
			refusal: TestOperatorKeyUnknownException,
		},
		{
			case: 'a key of a customer audience',
			keys: [
				'backoffice:user.read',
				'console:profile.read',
			],
			refusal: TestOperatorKeyOutsidePlatformException,
		},
	])('refuses $case before the factory runs', ({ keys, refusal }) => {
		const factory = factoryOf(CATALOGUE)

		expect(() =>
			operatorsOf(factory).create(RUN_ID, 'operator', {
				keys,
			}),
		).toThrow(refusal)
		expect(factory.create).not.toHaveBeenCalled()
	})

	it.each([
		{
			code: 'testing.operator_keys_not_offered',
			refusal: new TestOperatorKeysNotOfferedException(),
			status: 400,
		},
		{
			code: 'testing.operator_key_unknown',
			refusal: new TestOperatorKeyUnknownException(),
			status: 400,
		},
		{
			code: 'testing.operator_key_outside_platform',
			refusal: new TestOperatorKeyOutsidePlatformException(),
			status: 400,
		},
	])('answers $code as $status', ({ code, refusal, status }) => {
		expect(refusal).toMatchObject({
			code,
			statusCode: status,
		})
	})
})
