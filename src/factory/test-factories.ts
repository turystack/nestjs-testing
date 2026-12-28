import { Inject, Injectable } from '@nestjs/common'
import { Transactional } from '@turystack/nestjs-database'
import { createZodValidationException } from '@turystack/nestjs-server'

import {
	PRODUCTION_STAGE,
	TEST_AUDIENCE_OPTIONS,
	TEST_FACTORIES,
	TEST_FACTORY_NAME_PATTERN,
} from '@/test-audience.constants.js'
import {
	TestFactoryUnknownException,
	TestFrozenScenarioException,
	TestOutOfRunScopeException,
} from '@/test-audience.exceptions.js'
import type {
	ResolvedTestAudienceOptions,
	TestFactory,
	TestFactoryScope,
} from '@/test-audience.types.js'

import { runInTestRun } from '@/context/test-run-context.js'
import { TestRunLedger } from '@/ledger/test-run-ledger.js'
import { TestRunScope } from '@/scope/test-run-scope.js'

/**
 * Roda uma `TestFactory` do projeto pelo nome, para uma rodada. A lib não
 * sabe o que a factory monta: só prova, antes, que ela pode rodar ali.
 *
 * Fora de `prd` e com o nome registrado (senão `404 testing.factory_unknown`),
 * o corpo válido no `input` dela (senão `400 validation.invalid_payload`, o
 * mesmo corpo de erro da validação de rota), o escopo não vazio e cada id
 * dele da rodada (senão `403 testing.out_of_run_scope`) e fora de um cenário
 * congelado (senão `409 testing.frozen_scenario`). A factory roda dentro da
 * rodada — o que ela grava é `is_test` — e numa transação: se ela falha, nada
 * fica.
 */
@Injectable()
export class TestFactories {
	private readonly byName: ReadonlyMap<string, TestFactory>

	constructor(
		@Inject(TEST_AUDIENCE_OPTIONS)
		private readonly options: ResolvedTestAudienceOptions,
		@Inject(TestRunLedger)
		private readonly testRunLedger: TestRunLedger,
		@Inject(TestRunScope)
		private readonly testRunScope: TestRunScope,
		@Inject(TEST_FACTORIES)
		factories: readonly TestFactory[],
	) {
		this.byName = byNameOf(factories)
	}

	async run(
		runId: string,
		name: string,
		body: unknown,
	): Promise<Record<string, unknown>> {
		const factory = this.byName.get(name)

		if (!factory || this.options.stage === PRODUCTION_STAGE) {
			throw new TestFactoryUnknownException()
		}

		const parsed = factory.input.safeParse(body)

		if (!parsed.success) {
			throw createZodValidationException(parsed.error)
		}

		await this.checkIfOfRun(runId, factory.scopeOf(parsed.data))

		return runInTestRun(runId, () => this.runInRun(factory, parsed.data))
	}

	/**
	 * Cada organização e cada pessoa do escopo são da rodada, e nenhuma está
	 * num cenário congelado. Um escopo vazio é recusado: a factory que não
	 * nomeia o que toca poderia tocar qualquer coisa.
	 */
	private async checkIfOfRun(
		runId: string,
		scope: TestFactoryScope,
	): Promise<void> {
		const organizationIds = [
			...(scope.organization_ids ?? []),
		]
		const userIds = [
			...(scope.user_ids ?? []),
		]

		if (organizationIds.length === 0 && userIds.length === 0) {
			throw new TestOutOfRunScopeException()
		}

		const ownership = await this.testRunScope.ownershipOf(runId)
		const isTheRuns =
			organizationIds.every((id) => ownership.organizationIds.has(id)) &&
			userIds.every((id) => ownership.userIds.has(id))

		if (!isTheRuns) {
			throw new TestOutOfRunScopeException()
		}

		const { tenantTable, userTable } = this.options.model
		const frozen = [
			...(await this.testRunLedger.frozenOf(
				runId,
				tenantTable,
				organizationIds,
			)),
			...(await this.testRunLedger.frozenOf(runId, userTable, userIds)),
		]

		if (frozen.length > 0) {
			throw new TestFrozenScenarioException()
		}
	}

	@Transactional()
	private async runInRun(
		factory: TestFactory,
		input: unknown,
	): Promise<Record<string, unknown>> {
		return factory.run(input)
	}
}

/**
 * As factories pelo nome. Um nome fora de `TEST_FACTORY_NAME_PATTERN` (que a
 * rota nunca alcançaria) ou dois com o mesmo nome param o boot.
 */
function byNameOf(
	factories: readonly TestFactory[],
): ReadonlyMap<string, TestFactory> {
	const byName = new Map<string, TestFactory>()

	for (const factory of factories) {
		if (!TEST_FACTORY_NAME_PATTERN.test(factory.name)) {
			throw new Error(
				`[TestAudienceModule] test factory name '${factory.name}' is not lowercase words joined by '-' and '.'`,
			)
		}

		if (byName.has(factory.name)) {
			throw new Error(
				`[TestAudienceModule] two test factories named '${factory.name}'`,
			)
		}

		byName.set(factory.name, factory)
	}

	return byName
}
