import { inject } from 'vitest'

import { ApiClient, type E2eSdkConfig } from '@/e2e/api-client.js'
import { type StageTarget, workersStageOf } from '@/e2e/stage-target.js'
import {
	TestAudienceClient,
	type TestRunClient,
	type TestRunHandle,
} from '@/e2e/test-audience.client.js'

/**
 * What the global setup reached: the API of the target — the stage, or the
 * app the local target started — with its key and stage.
 */
export function testTarget(): StageTarget {
	return inject('e2eTarget')
}

/**
 * The run this execution opened in its global setup: one per `test:e2e`,
 * `test:smoke` or `test:e2e:full`, closed — everything it created removed —
 * when the execution ends. A file takes its tenant from it with
 * `useTenant()`, and its addresses with `run.address(label)`.
 */
export function testRun(): TestRunClient {
	const target = testTarget()

	return new TestAudienceClient({
		apiKey: target.apiKey,
		apiUrl: target.apiUrl,
	}).run(inject('testRun'))
}

/**
 * The product's API of the target, with the production edge of this config,
 * naming the execution's run on every product route (`x-test-run-id` and
 * `x-api-key`): what a test creates through the product is the run's.
 */
export function apiClient(): ApiClient {
	return new ApiClient(
		testTarget(),
		inject('productionWriteRoutes'),
		inject('testRun').run_id,
	)
}

/**
 * `fetch` as the run sends it (see `ApiClient.fetch`): the run's headers on
 * the target's product routes, and the production edge. For any client that
 * takes a `fetch`; a generated SDK takes it through {@link e2eSdk}.
 */
export function testFetch(
	input: string | URL | Request,
	init?: RequestInit,
): Promise<Response> {
	return apiClient().fetch(input, init)
}

/**
 * The config of a generated SDK (`@turystack/openapi-sdk`) for this run:
 * the target's API, `returns: 'result'`, the session's bearer token when
 * given, and {@link testFetch}.
 *
 * @example
 * ```ts
 * const member = createMember(e2eSdk(owner))
 * const read = await member.order.get({ path: { id } })
 * ```
 */
export function e2eSdk(session?: { access_token: string }): E2eSdkConfig {
	return {
		...apiClient().sdkConfig(session),
		fetch: testFetch,
	}
}

/**
 * Whether the target is not `prd`: a smoke case that writes outside the
 * production edge runs as `smoke.runIf(outsideProduction())(…)`.
 */
export function outsideProduction(): boolean {
	return testTarget().stage !== 'prd'
}

/**
 * The stage of the workers' functions this execution invokes
 * (`createHandlerInvoker({ stage: workersStage(), target: 'stage' })`).
 */
export function workersStage(): string {
	return workersStageOf(testTarget())
}

declare module 'vitest' {
	export interface ProvidedContext {
		/** The contract module the setup holds the published OpenAPI to, or empty. */
		contractModule: string
		/** The module of the contract's pending operations, or empty. */
		contractPendingModule: string
		/** The module of the stage's dead-letter queues the run's end reads, or empty. */
		deadLetterQueuesModule: string
		/** The API the suite reaches: its address, key, stage and sites. */
		e2eTarget: StageTarget
		/** Whether the suite runs on the local target, as its config says. */
		localTarget: boolean
		/** `METHOD /path/{param}` a `prd` smoke may write through. */
		productionWriteRoutes: string[]
		/** An attached run (`e2e:run`): the state file of the standing environment, or empty. */
		standingEnvironmentFile: string
		/** The run of the execution. */
		testRun: TestRunHandle
	}
}
