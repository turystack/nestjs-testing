/**
 * The E2E suite's side of the test audience: the API client, the config of a
 * generated SDK (`e2eSdk`, `invalid`, `expectSuccess`,
 * `expectFailure`), the run of the
 * execution, `useTenant()`, `smoke()` and `eventually()`. Imported by test
 * files only — it needs `vitest`. The suite's Vitest config is
 * `@turystack/nestjs-testing/e2e/vitest`.
 */

export { TEST_CLIENT_IP_HEADER } from '@/test-audience.constants.js'
export type {
	TestOperator,
	TestPerson,
	TestRunFrozen,
	TestTenant,
} from '@/test-audience.types.js'

export {
	type ApiBody,
	ApiClient,
	type ApiMethod,
	ApiRequest,
	type ApiResponse,
	cookiesOf,
	type E2eSdkConfig,
	expectFailure,
	expectSuccess,
	invalid,
} from '@/e2e/api-client.js'
export {
	type EventuallyOptions,
	EventuallyTimeout,
	eventually,
} from '@/e2e/eventually.js'
export {
	apiClient,
	e2eSdk,
	outsideProduction,
	testFetch,
	testRun,
	testTarget,
	workersStage,
} from '@/e2e/execution.js'
export { localOnly } from '@/e2e/local-only.js'
export {
	assertWithinProductionEdge,
	ProductionEdgeRefusal,
} from '@/e2e/production-edge.js'
export {
	forgetSharedFixtures,
	type SharedFixtureOptions,
	sharedFixture,
} from '@/e2e/shared-fixture.js'
export { smoke } from '@/e2e/smoke.js'
export { SMOKE_TAG } from '@/e2e/smoke-tag.js'
export {
	readStageTarget,
	type StageEnvironment,
	type StageTarget,
	siteOrigin,
	workersStageOf,
} from '@/e2e/stage-target.js'
export {
	TestAudienceClient,
	type TestAudienceClientOptions,
	TestAudienceRequestError,
	type TestMessage,
	TestRunClient,
	type TestRunDescription,
	type TestRunHandle,
	type TestRunOpened,
} from '@/e2e/test-audience.client.js'
export { currentTestFileLabel, useTenant } from '@/e2e/use-tenant.js'
export { isDocumentationIp, testClientIp } from '@/support/test-client-ip.js'
export { testPhoneOf } from '@/support/test-run-phones.js'
