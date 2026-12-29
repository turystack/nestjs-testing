import {
	type DynamicModule,
	Inject,
	Injectable,
	type MiddlewareConsumer,
	Module,
	type NestModule,
	type OnApplicationBootstrap,
	type Provider,
	RequestMethod,
} from '@nestjs/common'
import { APP_INTERCEPTOR, DiscoveryModule, ModuleRef } from '@nestjs/core'
import { ConfigService } from '@turystack/nestjs-config'
import { runInTest } from '@turystack/nestjs-context'
import { IS_TEST_COLUMN, isInTestContext } from '@turystack/nestjs-database'

import {
	TEST_AUDIENCE_API_KEY,
	TEST_AUDIENCE_OPTIONS,
	TEST_FACTORIES,
	TEST_INBOX_STORE,
	TEST_OPERATOR_FACTORY,
	TEST_TENANT_FACTORY,
} from '@/test-audience.constants.js'
import type {
	ResolvedTestAudienceOptions,
	TestAudienceModel,
	TestAudienceOptions,
	TestAudienceOptionsInput,
	TestInboxOptions,
	TestRunMark,
} from '@/test-audience.types.js'

import { TestResourceCleaners } from '@/cleaners/test-resource-cleaners.js'
import { TestRunCleanup } from '@/cleanup/test-run-cleanup.js'
import { TestRunPurge } from '@/cleanup/test-run-purge.js'
import { TestRunContextMiddleware } from '@/context/test-run-context.middleware.js'
import { TestRowController } from '@/controllers/test-row.controller.js'
import { TestRunController } from '@/controllers/test-run.controller.js'
import { TestSeedController } from '@/controllers/test-seed.controller.js'
import { TestSweepController } from '@/controllers/test-sweep.controller.js'
import { TestFactories } from '@/factory/test-factories.js'
import { TestRunFrozenInterceptor } from '@/frozen/test-run-frozen.interceptor.js'
import {
	EMAIL_HEADERS_TOKEN,
	TestInboxEmailCapture,
	testRunEmailHeaders,
} from '@/inbox/test-inbox.email.js'
import { EmulatorSesTestInboxStore } from '@/inbox/test-inbox.emulator-store.js'
import { TestInbox } from '@/inbox/test-inbox.js'
import { S3TestInboxStore } from '@/inbox/test-inbox.s3-store.js'
import {
	DirectoryTestInboxStore,
	MemoryTestInboxStore,
	type TestInboxStore,
} from '@/inbox/test-inbox.store.js'
import {
	TestInboxWhatsAppCapture,
	testRunWhatsAppMetadata,
	WHATSAPP_METADATA_TOKEN,
} from '@/inbox/test-inbox.whatsapp.js'
import { TestRunLedger } from '@/ledger/test-run-ledger.js'
import { TestMessageSources } from '@/messages/test-message-sources.js'
import { TestOperators } from '@/operator/test-operators.js'
import { TestRows } from '@/rows/test-rows.js'
import { TestRunScope } from '@/scope/test-run-scope.js'
import { TestSeed } from '@/seed/test-seed.js'
import {
	assertLedgerTables,
	assertReleasedWith,
	columnOf,
	requiredColumnOf,
} from '@/support/test-audience.tables.js'
import { TestTenants } from '@/tenant/test-tenants.js'

/** Internal token: the options as `register` received them, resolved once. */
const TEST_AUDIENCE_RAW_OPTIONS = Symbol('TEST_AUDIENCE_RAW_OPTIONS')

/** The IAM model Turystack generates: an `organization` tenant and a `user`. */
export const DEFAULT_TEST_AUDIENCE_MODEL: TestAudienceModel = {
	createdByColumn: 'created_by',
	foundedTenantKinds: [
		'customer',
	],
	kindColumn: 'kind',
	kindTables: [
		'organization',
		'role',
	],
	memberTable: 'membership',
	privilegedKinds: [
		'platform',
	],
	tenantColumn: 'organization_id',
	tenantCreatedAtColumn: 'created_at',
	tenantTable: 'organization',
	testMarkerColumn: IS_TEST_COLUMN,
	userColumn: 'user_id',
	userCreatedAtColumn: 'created_at',
	userEmailColumn: 'email',
	userPhoneColumn: 'phone',
	userTable: 'user',
}

/** The model over its defaults: a people table with a phone and no e-mail column has no address to name a person by. */
function modelOf(options: TestAudienceOptions): TestAudienceModel {
	const model = {
		...DEFAULT_TEST_AUDIENCE_MODEL,
		...options.model,
	}
	const userTable = options.tables[model.userTable]
	const isPhoneOnly =
		options.model?.userEmailColumn === undefined &&
		userTable !== undefined &&
		columnOf(userTable, model.userEmailColumn as string) === undefined &&
		columnOf(userTable, model.userPhoneColumn) !== undefined

	return {
		...model,
		userEmailColumn: isPhoneOnly ? undefined : model.userEmailColumn,
	}
}

function resolveOptions(
	input: TestAudienceOptionsInput,
	config: ConfigService | undefined,
): ResolvedTestAudienceOptions {
	if (typeof input === 'function' && !config) {
		throw new Error(
			'[TestAudienceModule] register((config) => ...) requires ConfigModule (@turystack/nestjs-config) to be registered',
		)
	}

	const options: TestAudienceOptions =
		typeof input === 'function' ? input(config as ConfigService) : input
	assertLedgerTables(options.tables)

	const model = modelOf(options)

	for (const [table, column] of [
		[
			model.tenantTable,
			model.testMarkerColumn,
		],
		[
			model.tenantTable,
			model.tenantCreatedAtColumn,
		],
		[
			model.userTable,
			model.userEmailColumn ?? model.userPhoneColumn,
		],
		[
			model.userTable,
			model.userCreatedAtColumn,
		],
	] as const) {
		requiredColumnOf(options.tables, table, column)
	}

	// An operator is proven to have joined a tenant of a privileged kind:
	// without the kind column there is nothing to prove it by.
	if (options.operatorFactory) {
		requiredColumnOf(options.tables, model.tenantTable, model.kindColumn)
	}

	assertReleasedWith(options.tables, model, options.releasedWith ?? {})

	return {
		...options,
		model,
	}
}

/** The store `inbox` names: a stage's bucket, the local emulator's SES, a directory, a given store, or memory. */
function inboxStoreOf(
	inbox: TestInboxOptions | undefined,
): TestInboxStore | Promise<TestInboxStore> {
	if (!inbox) {
		return new MemoryTestInboxStore()
	}

	if ('store' in inbox) {
		return inbox.store
	}

	if ('directory' in inbox) {
		return new DirectoryTestInboxStore(inbox.directory)
	}

	if ('emulator' in inbox) {
		return new EmulatorSesTestInboxStore(inbox.emulator)
	}

	return S3TestInboxStore.create(inbox)
}

/**
 * The mark a production adapter stamps on what it creates for a test tenant
 * (`{ e2e_run_id, tenant_id }`), or undefined for a real tenant. Inject it
 * `@Optional()` where the test audience may not be registered (a worker).
 */
@Injectable()
export class TestRunMarker {
	constructor(
		@Inject(TestTenants)
		private readonly testTenants: TestTenants,
	) {}

	markOf(organizationId: string): Promise<TestRunMark | undefined> {
		return this.testTenants.markOf(organizationId)
	}
}

/**
 * The test audience: `/api/v1/test/…`, the surface only the E2E suite speaks
 * to, behind the stage's `TEST_API_KEY` (`x-api-key`).
 *
 * - `runs` — open, describe and clean up a run; create its tenants and its
 *   platform operators; run the project's test factories by name; track rows;
 * - `runs/{run_id}/messages` — the test mailbox: what the product sent to
 *   the run's people;
 * - `seed` — rows through the real repositories, recorded in the ledger;
 * - `rows` — one row of the run read, changed or removed through its real
 *   repository, for a state the product cannot reach from the outside;
 * - `sweeps` — the Test Sweeper, for runs idle past the cut (24 h at least).
 *
 * Every row it writes, tracks or removes is proven to be the run's: a row of
 * one of the run's own `is_test` tenants, or a person at the run's own
 * address (`e2e+<stage>-<run_id>-…@<domain>`). Anything else answers 403.
 * Every row it writes is written inside the run, so the repositories stamp
 * it `is_test` (`nestjs-database`).
 *
 * On every route of the app — the product's, and the audience's own, which
 * run inside the run anyway — a request that names an open run
 * (`x-test-run-id`) with the stage's key (`x-api-key`) runs inside that run
 * (`TestRunContextMiddleware`): what the product writes for it is `is_test`,
 * what it emails carries the run. One that names a run it does not prove is
 * refused.
 *
 * Emails and WhatsApp: the module provides `EMAIL_HEADERS` and
 * `WHATSAPP_METADATA` of `@turystack/nestjs-notifications` (the run's marks),
 * and where that lib keeps messages in memory (no `EMAIL_FROM`;
 * `WHATSAPP_DELIVERY=local`) its inbox keeps each rendered email to a run's
 * address and each WhatsApp message sent in a run. Push and realtime are
 * not kept: see the README (Push and realtime).
 *
 * Registered in the API of every stage. Without a key it is closed: every
 * route answers 401. Its `TestInbox` is the mailbox every task reads —
 * `inbox: { bucket: TEST_INBOX_BUCKET }` on a stage, memory without it.
 * Provider cleaners are found where the domains register them
 * (`@RegisterTestResourceCleaner()`), so the module needs no list.
 *
 * @example
 * ```ts
 * TestAudienceModule.register((config) => ({
 *   apiKey: config.get('TEST_API_KEY'),
 *   emailDomain: config.get('TEST_EMAIL_DOMAIN') ?? 'e2e.acme.dev',
 *   factories: [StockLevelTestFactory], // optional: POST /test/runs/{run_id}/factories/{name}:run
 *   inbox: bucket ? { bucket } : undefined, // config.get('TEST_INBOX_BUCKET')
 *   operatorFactory: IamTestOperatorFactory,
 *   releasedWith: { place: { candidate_user_id: ['proposed_at'] } }, // optional: cleared with the key
 *   stage: config.get('STAGE'),
 *   tables,
 *   tenantFactory: IamTestTenantFactory,
 * }))
 * ```
 */
@Module({})
export class TestAudienceModule implements NestModule, OnApplicationBootstrap {
	/**
	 * What keeps a run's rows apart from the real ones is the database reading
	 * the mark. An API where it does not would write a run's data as a
	 * customer's, so it does not start.
	 */
	onApplicationBootstrap(): void {
		if (!runInTest({}, isInTestContext)) {
			throw new Error(
				'[nestjs-testing] the database does not see a test run — register ContextModule of @turystack/nestjs-context in this app',
			)
		}
	}

	configure(consumer: MiddlewareConsumer): void {
		consumer.apply(TestRunContextMiddleware).forRoutes({
			method: RequestMethod.ALL,
			path: '{*path}',
		})
	}

	static register(options: TestAudienceOptionsInput): DynamicModule {
		const providers: Provider[] = [
			{
				inject: [
					{
						optional: true,
						token: ConfigService,
					},
				],
				provide: TEST_AUDIENCE_RAW_OPTIONS,
				useFactory: (config?: ConfigService) => resolveOptions(options, config),
			},
			{
				inject: [
					TEST_AUDIENCE_RAW_OPTIONS,
				],
				provide: TEST_AUDIENCE_OPTIONS,
				useFactory: (resolved: ResolvedTestAudienceOptions) => resolved,
			},
			{
				inject: [
					TEST_AUDIENCE_OPTIONS,
				],
				provide: TEST_AUDIENCE_API_KEY,
				useFactory: (resolved: ResolvedTestAudienceOptions) =>
					resolved.apiKey ?? '',
			},
			{
				inject: [
					TEST_AUDIENCE_OPTIONS,
					ModuleRef,
				],
				provide: TEST_TENANT_FACTORY,
				useFactory: (
					resolved: ResolvedTestAudienceOptions,
					moduleRef: ModuleRef,
				) => moduleRef.create(resolved.tenantFactory),
			},
			{
				inject: [
					TEST_AUDIENCE_OPTIONS,
					ModuleRef,
				],
				provide: TEST_OPERATOR_FACTORY,
				useFactory: (
					resolved: ResolvedTestAudienceOptions,
					moduleRef: ModuleRef,
				) =>
					resolved.operatorFactory
						? moduleRef.create(resolved.operatorFactory)
						: undefined,
			},
			{
				inject: [
					TEST_AUDIENCE_OPTIONS,
					ModuleRef,
				],
				provide: TEST_FACTORIES,
				useFactory: (
					resolved: ResolvedTestAudienceOptions,
					moduleRef: ModuleRef,
				) =>
					Promise.all(
						(resolved.factories ?? []).map((factory) =>
							moduleRef.create(factory),
						),
					),
			},
			{
				inject: [
					TestTenants,
				],
				provide: EMAIL_HEADERS_TOKEN,
				useFactory: (testTenants: TestTenants) =>
					testRunEmailHeaders(testTenants),
			},
			{
				provide: WHATSAPP_METADATA_TOKEN,
				useFactory: () => testRunWhatsAppMetadata(),
			},
			{
				inject: [
					TEST_AUDIENCE_OPTIONS,
				],
				provide: TEST_INBOX_STORE,
				useFactory: (resolved: ResolvedTestAudienceOptions) =>
					inboxStoreOf(resolved.inbox),
			},
			TestInbox,
			TestInboxEmailCapture,
			TestInboxWhatsAppCapture,
			TestRunLedger,
			TestRunPurge,
			TestTenants,
			TestRunScope,
			TestResourceCleaners,
			TestRunCleanup,
			TestSeed,
			TestRows,
			TestMessageSources,
			TestRunMarker,
			TestOperators,
			TestFactories,
			TestRunContextMiddleware,
			// After the guards, once the session's actor is known: a write of the
			// run inside a scenario it froze never reaches the controller.
			{
				provide: APP_INTERCEPTOR,
				useClass: TestRunFrozenInterceptor,
			},
		]

		return {
			controllers: [
				TestRowController,
				TestRunController,
				TestSeedController,
				TestSweepController,
			],
			exports: [
				TestInbox,
				TestRunMarker,
				TestRunCleanup,
			],
			global: true,
			imports: [
				DiscoveryModule,
			],
			module: TestAudienceModule,
			providers,
		}
	}
}
