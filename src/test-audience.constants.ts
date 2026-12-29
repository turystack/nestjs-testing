import type { Stage } from '@turystack/nestjs-config/env'

/** The route prefix of the test audience: `/api/v1/test/…`. */
export const TEST_AUDIENCE_PREFIX = 'test'

/** A run id: `e2e-<yyyymmddhhmm>-<8 hex>`, sortable by when it opened. */
export const TEST_RUN_ID_PATTERN = /^e2e-\d{12}-[a-f0-9]{8}$/u

/**
 * The header the E2E client names its run in: on the test audience's routes
 * that touch a run's data, and — beside {@link TEST_API_KEY_HEADER} — on
 * every product route it calls, so what the call writes is the run's.
 */
export const TEST_RUN_HEADER = 'x-test-run-id'

/**
 * The header the stage's `TEST_API_KEY` travels in: what opens the test
 * audience, and what makes {@link TEST_RUN_HEADER} count on a product route.
 */
export const TEST_API_KEY_HEADER = 'x-api-key'

/**
 * The header a run's request names the client address it simulates in: an
 * IP of a documentation range (`2001:db8::/32`, `192.0.2.0/24`,
 * `198.51.100.0/24`, `203.0.113.0/24`). On a request proven to be of an open
 * run ({@link TEST_RUN_HEADER} and {@link TEST_API_KEY_HEADER}), it is the
 * `request.ip` the app reads — a limit per IP counts it as one person — on
 * every target, behind any proxy. Anything else ignores it.
 */
export const TEST_CLIENT_IP_HEADER = 'x-test-client-ip'

/**
 * The two headers a stage's CORS must let a browser send to the API, and
 * its edge (CloudFront) forward: the web E2E suite sends them on every call
 * the page makes to the API.
 */
export const TEST_RUN_REQUEST_HEADERS = [
	TEST_RUN_HEADER,
	TEST_API_KEY_HEADER,
] as const

/**
 * O nome de uma `TestFactory`: palavras minúsculas ligadas por `-`, em partes
 * separadas por `.` (`stock`, `stock-level.set`). Sem `/` nem
 * `:`, ele cabe num segmento da rota antes do `:run`.
 */
export const TEST_FACTORY_NAME_PATTERN =
	/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*)*$/u

/** As `TestFactory` do projeto, construídas pelo injetor do módulo (vazio quando ele não oferece nenhuma). */
export const TEST_FACTORIES = Symbol('TEST_FACTORIES')

/** The project's `TestOperatorFactory`, or undefined when it offers none. */
export const TEST_OPERATOR_FACTORY = Symbol('TEST_OPERATOR_FACTORY')

/** The API key the test audience answers to, as a provider (`@ApiKeyAuth`). */
export const TEST_AUDIENCE_API_KEY = Symbol('TEST_AUDIENCE_API_KEY')

/** The resolved options of `TestAudienceModule.register`. */
export const TEST_AUDIENCE_OPTIONS = Symbol('TEST_AUDIENCE_OPTIONS')

/** The project's `TestTenantFactory`, built through the module's injector. */
export const TEST_TENANT_FACTORY = Symbol('TEST_TENANT_FACTORY')

/** The store of the test inbox (`TestInboxStore`), as `register`'s `inbox` names it. */
export const TEST_INBOX_STORE = Symbol('TEST_INBOX_STORE')

/** Metadata a provider carries when it cleans what a run left in a provider. */
export const TEST_RESOURCE_CLEANER_METADATA = Symbol(
	'TEST_RESOURCE_CLEANER_METADATA',
)

/** Metadata a provider carries when it answers the test mailbox of a sender. */
export const TEST_MESSAGE_SOURCE_METADATA = Symbol(
	'TEST_MESSAGE_SOURCE_METADATA',
)

/**
 * How long a run sits idle — no ledger, seed or tenant call — before the
 * sweeper takes it as abandoned. Also the least it accepts: a shorter cut
 * could clean a suite that is still running.
 */
export const MINIMUM_SWEEP_IDLE_HOURS = 24

/**
 * The stage whose database holds real customers: the seed writes only rows of
 * the run's tenants there — never a tenant, a person or a table no tenant owns.
 */
export const PRODUCTION_STAGE = 'prd' satisfies Stage

/** A route of the test audience (`/api/v1/test/…`): it answers for the run itself, no header names it there. */
export const TEST_AUDIENCE_PATH = /^\/api\/v\d+\/test(?:[/?]|$)/u
