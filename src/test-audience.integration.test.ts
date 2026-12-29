import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
	type INestApplication,
	Inject,
	Injectable,
	Module,
} from '@nestjs/common'
import { ClockService, ContextModule } from '@turystack/nestjs-context'
import {
	DatabaseModule,
	DatabaseService,
	defineDatabaseSchema,
	InjectRepository,
	isInTestContext,
	onAfterCommit,
	onBeforeCommit,
} from '@turystack/nestjs-database'
import {
	createSchemaBuilder,
	materializeSchema,
} from '@turystack/nestjs-database/postgresql'
import { PublisherService } from '@turystack/nestjs-events/publisher'
import { PublisherTestingModule } from '@turystack/nestjs-events/testing'
import {
	defineTopic,
	NotificationService,
	NotificationsModule,
} from '@turystack/nestjs-notifications'
import { defineEmail, EmailOutbox } from '@turystack/nestjs-notifications/email'
import {
	keyTranslator,
	MemoryNotificationRecipients,
} from '@turystack/nestjs-notifications/testing'
import {
	Controller,
	createRequestSchema,
	Request,
	type RequestInput,
	Route,
	Server,
} from '@turystack/nestjs-server'
import { sql } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest'
import { z } from 'zod'

import { TEST_CLIENT_IP_HEADER } from '@/test-audience.constants.js'
import { TestAudienceModule, TestRunMarker } from '@/test-audience.module.js'
import { testAudienceTables } from '@/test-audience.schema.js'
import type {
	TestFactory,
	TestMessageSource,
	TestOperator,
	TestOperatorFactory,
	TestOperatorRequest,
	TestResourceCleaner,
	TestSentMessage,
	TestTenant,
	TestTenantFactory,
	TestTenantRequest,
} from '@/test-audience.types.js'

import { RegisterTestResourceCleaner } from '@/cleaners/test-resource-cleaners.js'
import { TestRunPurge } from '@/cleanup/test-run-purge.js'
import { currentTestRunId } from '@/context/test-run-context.js'
import { ApiClient } from '@/e2e/api-client.js'
import {
	TestAudienceClient,
	TestAudienceRequestError,
	type TestRunClient,
} from '@/e2e/test-audience.client.js'
import { useTenant } from '@/e2e/use-tenant.js'
import { TEST_RUN_EMAIL_HEADER } from '@/inbox/test-inbox.email.js'
import { TestInbox, type TestInboxEmail } from '@/inbox/test-inbox.js'
import {
	encodeTestMessage,
	renderTestInboxMessage,
	TEST_MESSAGE_HEADER,
	testInboxKey,
} from '@/inbox/test-inbox.message.js'
import { DirectoryTestInboxStore } from '@/inbox/test-inbox.store.js'
import { RegisterTestMessageSource } from '@/messages/test-message-sources.js'
import { testClientIp } from '@/support/test-client-ip.js'
import { TestTenants } from '@/tenant/test-tenants.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? ''
const API_KEY = 'k'.repeat(40)
const EMAIL_DOMAIN = 'e2e.acme.test'
/** The test inbox every task of the API shares, as a stage's bucket is. */
const INBOX_DIRECTORY = mkdtempSync(path.join(tmpdir(), 'test-inbox-'))

const databaseSchema = defineDatabaseSchema((schema) => ({
	// The platform's record of a customer tenant, and a charge that hangs from it.
	account: schema.table(
		{
			account_id: schema.id('acc'),
			customer_organization_id: schema.idRef('org').notNull(),
			organization_id: schema.idRef('org').notNull(),
		},
		(table, tables) => [
			schema
				.foreignKey({
					columns: [
						table.organization_id,
					],
					foreignColumns: [
						tables.organization.organization_id,
					],
					name: 'account_organization_fk',
				})
				.onDelete('restrict'),
			schema
				.foreignKey({
					columns: [
						table.customer_organization_id,
					],
					foreignColumns: [
						tables.organization.organization_id,
					],
					name: 'account_customer_organization_fk',
				})
				.onDelete('restrict'),
		],
	),
	account_charge: schema.table(
		{
			account_charge_id: schema.id('chg'),
			account_id: schema.idRef('acc').notNull(),
			organization_id: schema.idRef('org').notNull(),
			reviewed_by_organization_id: schema.idRef('org'),
		},
		(table, tables) => [
			schema
				.foreignKey({
					columns: [
						table.organization_id,
					],
					foreignColumns: [
						tables.organization.organization_id,
					],
					name: 'account_charge_organization_fk',
				})
				.onDelete('restrict'),
			schema
				.foreignKey({
					columns: [
						table.account_id,
					],
					foreignColumns: [
						tables.account.account_id,
					],
					name: 'account_charge_account_fk',
				})
				.onDelete('restrict'),
			schema
				.foreignKey({
					columns: [
						table.reviewed_by_organization_id,
					],
					foreignColumns: [
						tables.organization.organization_id,
					],
					name: 'account_charge_reviewer_fk',
				})
				.onDelete('set null'),
		],
	),
	// Uma vaga de equipe: a pessoa proposta e a hora da proposta existem juntas.
	crew_member: schema.table(
		{
			candidate_user_id: schema.idRef('usr'),
			crew_member_id: schema.id('crw'),
			nickname: schema.text(),
			organization_id: schema.idRef('org').notNull(),
			proposed_at: schema.timestamp({
				withTimezone: true,
			}),
		},
		(table, tables) => [
			schema
				.foreignKey({
					columns: [
						table.organization_id,
					],
					foreignColumns: [
						tables.organization.organization_id,
					],
					name: 'crew_member_organization_fk',
				})
				.onDelete('restrict'),
			schema
				.foreignKey({
					columns: [
						table.candidate_user_id,
					],
					foreignColumns: [
						tables.user.user_id,
					],
					name: 'crew_member_candidate_user_fk',
				})
				.onDelete('restrict'),
			schema.check(
				'crew_member_proposal_whole',
				sql`(candidate_user_id is null) = (proposed_at is null)`,
			),
		],
	),
	// O material de uma pessoa, guardado na vaga de uma equipe: sem coluna de organização.
	kit: schema.table(
		{
			crew_member_id: schema.idRef('crw'),
			kit_id: schema.id('kit'),
			user_id: schema.idRef('usr'),
		},
		(table, tables) => [
			schema
				.foreignKey({
					columns: [
						table.user_id,
					],
					foreignColumns: [
						tables.user.user_id,
					],
					name: 'kit_user_fk',
				})
				.onDelete('cascade'),
			schema
				.foreignKey({
					columns: [
						table.crew_member_id,
					],
					foreignColumns: [
						tables.crew_member.crew_member_id,
					],
					name: 'kit_crew_member_fk',
				})
				.onDelete('restrict'),
		],
	),
	membership: schema.table(
		{
			deleted_at: schema.timestamp({
				withTimezone: true,
			}),
			membership_id: schema.id('mbr'),
			organization_id: schema.idRef('org').notNull(),
			role_id: schema.idRef('rol').notNull(),
			user_id: schema.idRef('usr').notNull(),
		},
		(table, tables) => [
			schema
				.foreignKey({
					columns: [
						table.organization_id,
					],
					foreignColumns: [
						tables.organization.organization_id,
					],
					name: 'membership_organization_fk',
				})
				.onDelete('restrict'),
			schema
				.foreignKey({
					columns: [
						table.user_id,
					],
					foreignColumns: [
						tables.user.user_id,
					],
					name: 'membership_user_fk',
				})
				.onDelete('restrict'),
			schema
				.foreignKey({
					columns: [
						table.role_id,
					],
					foreignColumns: [
						tables.role.role_id,
					],
					name: 'membership_role_fk',
				})
				.onDelete('restrict'),
		],
	),
	organization: schema.table({
		created_at: schema
			.timestamp({
				withTimezone: true,
			})
			.notNull()
			.defaultNow(),
		created_by: schema.text(),
		kind: schema.text().notNull().default('customer'),
		name: schema.text().notNull(),
		organization_id: schema.id('org'),
	}),
	// A tenant's place, and an outing any tenant — or none — holds at it.
	outing: schema.table(
		{
			organization_id: schema.idRef('org'),
			outing_id: schema.id('out'),
			place_id: schema.idRef('plc').notNull(),
		},
		(table, tables) => [
			schema
				.foreignKey({
					columns: [
						table.organization_id,
					],
					foreignColumns: [
						tables.organization.organization_id,
					],
					name: 'outing_organization_fk',
				})
				.onDelete('restrict'),
			schema
				.foreignKey({
					columns: [
						table.place_id,
					],
					foreignColumns: [
						tables.place.place_id,
					],
					name: 'outing_place_fk',
				})
				.onDelete('restrict'),
		],
	),
	permission: schema.table({
		created_by: schema.text(),
		key: schema.text().notNull(),
		permission_id: schema.id('prm'),
	}),
	place: schema.table(
		{
			// Pessoa a quem o lugar foi proposto: opcional, e trava o delete dela.
			candidate_user_id: schema.idRef('usr'),
			organization_id: schema.idRef('org').notNull(),
			place_id: schema.id('plc'),
		},
		(table, tables) => [
			schema
				.foreignKey({
					columns: [
						table.organization_id,
					],
					foreignColumns: [
						tables.organization.organization_id,
					],
					name: 'place_organization_fk',
				})
				.onDelete('restrict'),
			schema
				.foreignKey({
					columns: [
						table.candidate_user_id,
					],
					foreignColumns: [
						tables.user.user_id,
					],
					name: 'place_candidate_user_fk',
				})
				.onDelete('restrict'),
		],
	),
	role: schema.table(
		{
			created_by: schema.text(),
			key: schema.text().notNull(),
			kind: schema.text().notNull().default('customer'),
			organization_id: schema.idRef('org'),
			role_id: schema.id('rol'),
		},
		(table, tables) => [
			schema
				.foreignKey({
					columns: [
						table.organization_id,
					],
					foreignColumns: [
						tables.organization.organization_id,
					],
					name: 'role_organization_fk',
				})
				.onDelete('restrict'),
		],
	),
	role_permission: schema.table(
		{
			created_by: schema.text(),
			permission_id: schema.idRef('prm').notNull(),
			role_id: schema.idRef('rol').notNull(),
			role_permission_id: schema.id('rlp'),
		},
		(table, tables) => [
			schema
				.foreignKey({
					columns: [
						table.role_id,
					],
					foreignColumns: [
						tables.role.role_id,
					],
					name: 'role_permission_role_fk',
				})
				.onDelete('restrict'),
			schema
				.foreignKey({
					columns: [
						table.permission_id,
					],
					foreignColumns: [
						tables.permission.permission_id,
					],
					name: 'role_permission_permission_fk',
				})
				.onDelete('restrict'),
		],
	),
	session: schema.table(
		{
			organization_id: schema.idRef('org'),
			session_id: schema.id('ses'),
			user_id: schema.idRef('usr').notNull(),
		},
		(table, tables) => [
			schema
				.foreignKey({
					columns: [
						table.user_id,
					],
					foreignColumns: [
						tables.user.user_id,
					],
					name: 'session_user_fk',
				})
				.onDelete('restrict'),
			schema
				.foreignKey({
					columns: [
						table.organization_id,
					],
					foreignColumns: [
						tables.organization.organization_id,
					],
					name: 'session_organization_fk',
				})
				.onDelete('restrict'),
		],
	),
	trail: schema.table(
		{
			actor_user_id: schema.idRef('usr').notNull(),
			organization_id: schema.idRef('org'),
			trail_id: schema.id('trl'),
		},
		(table, tables) => [
			schema
				.foreignKey({
					columns: [
						table.actor_user_id,
					],
					foreignColumns: [
						tables.user.user_id,
					],
					name: 'trail_actor_fk',
				})
				.onDelete('restrict'),
			schema
				.foreignKey({
					columns: [
						table.organization_id,
					],
					foreignColumns: [
						tables.organization.organization_id,
					],
					name: 'trail_organization_fk',
				})
				.onDelete('restrict'),
		],
	),
	user: schema.table({
		created_at: schema
			.timestamp({
				withTimezone: true,
			})
			.notNull()
			.defaultNow(),
		email: schema.text(),
		name: schema.text(),
		phone: schema.text(),
		user_id: schema.id('usr'),
	}),
	workspace: schema.table(
		{
			created_by: schema.text(),
			name: schema.text().notNull(),
			organization_id: schema.idRef('org').notNull(),
			workspace_id: schema.id('wks'),
		},
		(table, tables) => [
			schema
				.foreignKey({
					columns: [
						table.organization_id,
					],
					foreignColumns: [
						tables.organization.organization_id,
					],
					name: 'workspace_organization_fk',
				})
				.onDelete('restrict'),
		],
	),
	...testAudienceTables(schema),
}))

const tables = materializeSchema(databaseSchema(createSchemaBuilder()))

const DDL = `
drop table if exists test_run_entry, test_run, outing, kit, crew_member, place, account_charge, account, trail, session, workspace, membership, role_permission, permission, role, "user", organization cascade;
-- A table's own id for the raw inserts below, shaped as the repository makes it.
create or replace function test_id(prefix text) returns text language sql volatile as $$ select prefix || '_' || string_agg(substr('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', 1 + floor(random() * 62)::int, 1), '') from generate_series(1, 24) $$;
create table organization (organization_id text COLLATE "C" primary key, name text not null, kind text not null default 'customer', is_test boolean not null default false, created_at timestamptz not null default now(), created_by text);
create table "user" (user_id text COLLATE "C" primary key, email text, name text, phone text, created_at timestamptz not null default now(), is_test boolean not null default false);
create table role (role_id text COLLATE "C" primary key, organization_id text COLLATE "C" references organization (organization_id) on delete restrict, key text not null, kind text not null default 'customer', created_by text, is_test boolean not null default false);
create table permission (permission_id text COLLATE "C" primary key, key text not null, created_by text, is_test boolean not null default false);
create table role_permission (role_permission_id text COLLATE "C" primary key, role_id text COLLATE "C" not null references role (role_id) on delete restrict, permission_id text COLLATE "C" not null references permission (permission_id) on delete restrict, created_by text, is_test boolean not null default false);
create table membership (membership_id text COLLATE "C" primary key, organization_id text COLLATE "C" not null references organization (organization_id) on delete restrict, user_id text COLLATE "C" not null references "user" (user_id) on delete restrict, role_id text COLLATE "C" not null references role (role_id) on delete restrict, deleted_at timestamptz, is_test boolean not null default false);
create table workspace (workspace_id text COLLATE "C" primary key, organization_id text COLLATE "C" not null references organization (organization_id) on delete restrict, name text not null, created_by text, is_test boolean not null default false);
create table session (session_id text COLLATE "C" primary key, user_id text COLLATE "C" not null references "user" (user_id) on delete restrict, organization_id text COLLATE "C" references organization (organization_id) on delete restrict, is_test boolean not null default false);
create table trail (trail_id text COLLATE "C" primary key, actor_user_id text COLLATE "C" not null references "user" (user_id) on delete restrict, organization_id text COLLATE "C" references organization (organization_id) on delete restrict, is_test boolean not null default false);
create table account (account_id text COLLATE "C" primary key, organization_id text COLLATE "C" not null references organization (organization_id) on delete restrict, customer_organization_id text COLLATE "C" not null references organization (organization_id) on delete restrict, is_test boolean not null default false);
create table account_charge (account_charge_id text COLLATE "C" primary key, organization_id text COLLATE "C" not null references organization (organization_id) on delete restrict, account_id text COLLATE "C" not null references account (account_id) on delete restrict, reviewed_by_organization_id text COLLATE "C" references organization (organization_id) on delete set null, is_test boolean not null default false);
create table place (place_id text COLLATE "C" primary key, organization_id text COLLATE "C" not null references organization (organization_id) on delete restrict, candidate_user_id text COLLATE "C" references "user" (user_id) on delete restrict, is_test boolean not null default false);
create table crew_member (crew_member_id text COLLATE "C" primary key, organization_id text COLLATE "C" not null references organization (organization_id) on delete restrict, candidate_user_id text COLLATE "C" references "user" (user_id) on delete restrict, proposed_at timestamptz, nickname text, is_test boolean not null default false, constraint crew_member_proposal_whole check ((candidate_user_id is null) = (proposed_at is null)));
create table kit (kit_id text COLLATE "C" primary key, user_id text COLLATE "C" references "user" (user_id) on delete cascade, crew_member_id text COLLATE "C" references crew_member (crew_member_id) on delete restrict, is_test boolean not null default false);
create table outing (outing_id text COLLATE "C" primary key, organization_id text COLLATE "C" references organization (organization_id) on delete restrict, place_id text COLLATE "C" not null references place (place_id) on delete restrict, is_test boolean not null default false);
create table test_run (test_run_id text primary key, created_at timestamptz not null default now(), last_activity_at timestamptz not null default now(), is_test boolean not null default false);
create table test_run_entry (test_run_entry_id text COLLATE "C" primary key, test_run_id text not null references test_run (test_run_id) on delete cascade, table_name text not null, row_key text not null, source text not null default 'track', created_at timestamptz not null default now(), is_test boolean not null default false, unique (test_run_id, table_name, row_key));
`

/** What each tenant factory's after-commit hook saw. */
const afterCommitRuns: {
	isTest: boolean
	organizationId: string
	runId: string | undefined
}[] = []

/** Whether the tenant factory writes the organization around the repositories. */
const tenantMode = {
	aroundTheRepositories: false,
}

/** As every domain registers one: the entity does not declare the test mark. */
class UserEntity {
	constructor({ is_test: _mark, ...row }: Record<string, unknown>) {
		Object.assign(this, row)
	}
}

/** The product's sign-up, as a project's factory would call it. */
@Injectable()
class SignUpTestTenantFactory implements TestTenantFactory {
	constructor(
		@InjectRepository('organization' as never)
		private readonly organizationRepository: unknown,
		@InjectRepository('user' as never)
		private readonly userRepository: unknown,
		@InjectRepository('role' as never)
		private readonly roleRepository: unknown,
		@InjectRepository('membership' as never)
		private readonly membershipRepository: unknown,
		@Inject(DatabaseService)
		private readonly databaseService: DatabaseService,
		@InjectRepository('workspace' as never)
		private readonly workspaceRepository: unknown,
	) {}

	async create(request: TestTenantRequest): Promise<TestTenant> {
		const insert = (repository: unknown, row: Record<string, unknown>) =>
			(
				repository as {
					insert(row: Record<string, unknown>): Promise<Record<string, string>>
				}
			).insert(row)
		// A factory that writes around the repositories: no test mark is stamped.
		const organization = tenantMode.aroundTheRepositories
			? ((
					await (this.databaseService.raw as unknown as NodePgDatabase).execute(
						sql`insert into organization (organization_id, name) values (test_id('org'), ${request.name}) returning organization_id`,
					)
				).rows[0] as Record<string, string>)
			: await insert(this.organizationRepository, {
					name: request.name,
				})
		const user = await insert(this.userRepository, {
			email: request.email,
		})
		const role = await insert(this.roleRepository, {
			key: 'owner',
			organization_id: organization.organization_id,
		})

		await insert(this.membershipRepository, {
			organization_id: organization.organization_id,
			role_id: role.role_id,
			user_id: user.user_id,
		})
		// What a use-case queues for the commit: a row before it, a send after.
		onBeforeCommit(async () => {
			await insert(this.workspaceRepository, {
				name: 'made before the commit',
				organization_id: organization.organization_id,
			})
		})
		onAfterCommit(() => {
			afterCommitRuns.push({
				isTest: isInTestContext(),
				organizationId: String(organization.organization_id),
				runId: currentTestRunId(),
			})
		})

		return {
			email: request.email,
			organization_id: String(organization.organization_id),
			user_id: String(user.user_id),
		}
	}
}

/** A provider that only exists in memory: what it holds carries the run's mark. */
@RegisterTestResourceCleaner()
@Injectable()
class FakePaymentsCleaner implements TestResourceCleaner {
	readonly provider = 'fake-payments'
	failing = false
	objects: {
		created_at: Date
		e2e_run_id: string
	}[] = []

	async purge(runId: string) {
		if (this.failing) {
			throw new Error('fake-payments is unreachable')
		}

		const before = this.objects.length

		this.objects = this.objects.filter((object) => object.e2e_run_id !== runId)

		return {
			purged: before - this.objects.length,
		}
	}

	async sweep({ createdBefore }: { createdBefore: Date }) {
		const before = this.objects.length

		this.objects = this.objects.filter(
			(object) => object.created_at >= createdBefore,
		)

		return {
			purged: before - this.objects.length,
		}
	}
}

/** A sender that keeps what it sent: the run's mailbox reads it. */
@RegisterTestMessageSource()
@Injectable()
class FakeMailbox implements TestMessageSource {
	readonly provider = 'fake-mailbox'
	sent: TestSentMessage[] = []

	async messagesTo(to: string) {
		return this.sent.filter((message) => message.to === to)
	}
}

/**
 * The tables the suite seeds that the sign-up does not write: a repository
 * exists only for a table some provider injects.
 */
@Injectable()
class WorkspaceDomainService {
	constructor(
		@InjectRepository('workspace' as never)
		readonly workspaceRepository: unknown,
		@InjectRepository('permission' as never)
		readonly permissionRepository: unknown,
		@InjectRepository('session' as never)
		readonly sessionRepository: unknown,
	) {}
}

@Module({
	exports: [
		FakePaymentsCleaner,
		FakeMailbox,
	],
	providers: [
		FakePaymentsCleaner,
		FakeMailbox,
		WorkspaceDomainService,
	],
})
class PaymentsDomainModule {}

/** The one email of the suite: a code, as the product's sign-up sends it. */
const codeEmail = defineEmail<{
	code: string
}>({
	id: 'iam.code',
	// A text node is all React needs to render; this package has no JSX.
	render: ((
		_t: unknown,
		properties: {
			code: string
		},
	) => `Your code is ${properties.code}`) as never,
	subject: (_t, properties) => `Code ${properties.code}`,
})

// The linked checkout puts two zod copies side by side (the lib's and this
// package's): the payload is typed loosely so their versions never meet in
// the type check. One install resolves a single copy.
// biome-ignore lint/suspicious/noExplicitAny: see above
const codePayload: any = z.object({
	code: z.string(),
})

/** The topic the sign-up sends the code on: e-mail only, to an address. */
const codeRequested = defineTopic({
	category: 'iam',
	channels: {
		email: {
			template: codeEmail,
		},
	},
	id: 'iam.code_requested',
	mandatory: true,
	payload: codePayload,
	recipients: 'listed',
})

/** The app's directory: none here — the code goes to an address, not a person. */
@Injectable()
class NoDirectory extends MemoryNotificationRecipients {}

/** Translations for the email, as `I18nService` would give them: keys and params. */
@Injectable()
class KeyI18n {
	resolve() {
		return 'en'
	}

	async get() {
		return keyTranslator()
	}
}

const signUpBody = z.object({
	email: z.string(),
})

const signUpResponse = z.object({
	client_ip: z.string().nullable(),
	is_test: z.boolean(),
	user_id: z.string(),
})

type SignUpRequest = {
	body: typeof signUpBody
}

const signUpRequest: SignUpRequest = createRequestSchema({
	body: signUpBody,
})

/** A product route: a person signs up, and gets a code by email. */
@Controller({
	path: 'sign-ups',
	prefix: 'console',
	tag: 'Sign-ups',
})
class SignUpController {
	constructor(
		@InjectRepository('user' as never)
		private readonly userRepository: unknown,
		@Inject(NotificationService)
		private readonly notificationService: NotificationService,
	) {}

	@Route({
		description: 'Signs a person up and sends them a code.',
		method: 'POST',
		parameters: {
			body: signUpBody,
		},
		responses: {
			201: signUpResponse,
		},
		summary: 'Sign up',
	})
	async signUp(@Request(signUpRequest) request: RequestInput<SignUpRequest>) {
		const user = await (
			this.userRepository as {
				insert(row: Record<string, unknown>): Promise<Record<string, unknown>>
			}
		).insert({
			email: request.body.email,
		})

		this.notificationService.send(codeRequested, {
			identifier: request.body.email,
			payload: {
				code: '424242',
			},
			recipient_contacts: [
				{
					email: request.body.email,
					locale: 'en',
				},
			],
		})

		return {
			client_ip: request.ip,
			is_test: isInTestContext() === true,
			user_id: String(user.user_id),
		}
	}
}

/**
 * What the operator factory does next: right, or one of the ways it could go
 * wrong — `liar` answers keys other than the ones its role grants.
 */
type OperatorMode = 'customer' | 'liar' | 'own' | 'platform' | 'stranger'

/** The permission catalogue of the suite's product: two platform keys, one of a customer. */
const OPERATOR_CATALOGUE = {
	keys: [
		'backoffice:organization.read',
		'backoffice:user.read',
		'console:profile.read',
	],
	platformKeys: [
		'backoffice:organization.read',
		'backoffice:user.read',
	],
}

const operatorMode: {
	current: OperatorMode
} = {
	current: 'platform',
}

type FactoryRepository = {
	insert(row: Record<string, unknown>): Promise<Record<string, string>>
	findMany(options: {
		where: (
			fields: Record<string, unknown>,
			operators: {
				eq: (field: unknown, value: unknown) => unknown
			},
		) => unknown
	}): Promise<Record<string, string>[]>
}

/**
 * The product's way to a platform operator: the person at the run's address,
 * a membership with the platform role in the seeded platform organization —
 * or, given keys, with a role of their own granting only those, written with
 * the person as its author — and the authorization in progress completed for
 * them. The same address is the same person: asked again, it answers the keys
 * they hold. `operatorMode` makes it go wrong the ways the audience must
 * refuse.
 */
@Injectable()
class PlatformTestOperatorFactory implements TestOperatorFactory {
	readonly catalogue = OPERATOR_CATALOGUE

	constructor(
		@InjectRepository('organization' as never)
		private readonly organizationRepository: FactoryRepository,
		@InjectRepository('user' as never)
		private readonly userRepository: FactoryRepository,
		@InjectRepository('role' as never)
		private readonly roleRepository: FactoryRepository,
		@InjectRepository('membership' as never)
		private readonly membershipRepository: FactoryRepository,
		@InjectRepository('permission' as never)
		private readonly permissionRepository: FactoryRepository,
		@InjectRepository('role_permission' as never)
		private readonly rolePermissionRepository: FactoryRepository,
	) {}

	/** The keys the role grants, or none when it is the platform's own. */
	private async keysOf(roleId: string): Promise<string[] | undefined> {
		const [role] = await this.roleRepository.findMany({
			where: (fields, { eq }) => eq(fields.role_id, roleId),
		})

		if (role?.key === 'operator') {
			return undefined
		}

		const grants = await this.rolePermissionRepository.findMany({
			where: (fields, { eq }) => eq(fields.role_id, roleId),
		})
		const permissions = await this.permissionRepository.findMany({
			where: () => sql`true`,
		})

		return grants.map(
			(grant) =>
				permissions.find(
					(permission) => permission.permission_id === grant.permission_id,
				)?.key ?? '',
		)
	}

	/** A role of the platform of the person's own, granting only the keys, authored by them. */
	private async narrowedRole(
		platformId: string,
		request: TestOperatorRequest,
		userId: string,
	): Promise<Record<string, string>> {
		const role = await this.roleRepository.insert({
			created_by: userId,
			key: request.name,
			kind: 'platform',
			organization_id: platformId,
		})
		const permissions = await this.permissionRepository.findMany({
			where: () => sql`true`,
		})

		for (const key of request.keys ?? []) {
			await this.rolePermissionRepository.insert({
				created_by: userId,
				permission_id: permissions.find((permission) => permission.key === key)
					?.permission_id,
				role_id: role.role_id,
			})
		}

		return role
	}

	async create(request: TestOperatorRequest): Promise<TestOperator> {
		const [platform] = await this.organizationRepository.findMany({
			where: (fields, { eq }) => eq(fields.name, 'The platform'),
		})
		const [customer] = await this.organizationRepository.findMany({
			where: (fields, { eq }) => eq(fields.name, 'Customer of the operators'),
		})
		const [operatorRole] = await this.roleRepository.findMany({
			where: (fields, { eq }) => eq(fields.key, 'operator'),
		})
		const organization =
			operatorMode.current === 'own'
				? await this.organizationRepository.insert({
						kind: 'platform',
						name: 'A platform of its own',
					})
				: operatorMode.current === 'customer'
					? customer
					: platform
		const [found] = await this.userRepository.findMany({
			where: (fields, { eq }) => eq(fields.email, request.email),
		})
		const user =
			found && operatorMode.current !== 'stranger'
				? found
				: await this.userRepository.insert({
						email:
							operatorMode.current === 'stranger'
								? 'someone@customer.com'
								: request.email,
						name: request.name,
					})
		const [member] = await this.membershipRepository.findMany({
			where: (fields, { eq }) => eq(fields.user_id, user.user_id),
		})
		let roleId = member?.role_id

		if (!member) {
			const role =
				request.keys === undefined || !organization
					? operatorRole
					: await this.narrowedRole(
							organization.organization_id,
							request,
							user.user_id,
						)

			roleId = role?.role_id

			await this.membershipRepository.insert({
				organization_id: organization?.organization_id,
				role_id: roleId,
				user_id: user.user_id,
			})
		}

		const held = roleId ? await this.keysOf(roleId) : undefined
		const keys =
			operatorMode.current === 'liar'
				? [
						...(held ?? []),
						'backoffice:organization.read',
					]
				: held

		return {
			email: String(user.email),
			...(keys === undefined
				? {}
				: {
						keys,
					}),
			organization_id: String(organization?.organization_id),
			user_id: String(user.user_id),
			...(request.transaction_id
				? {
						redirect_to: `https://backoffice.acme.test/callback?code=${request.transaction_id}-completed`,
					}
				: {}),
		}
	}
}

const renameInput = z.object({
	name: z.string().min(1),
	organization_id: z.string().min(1),
})

/** A state the product has no route for: an organization renamed. */
@Injectable()
class RenameOrganizationTestFactory
	implements TestFactory<z.infer<typeof renameInput>>
{
	readonly name = 'organization.rename'
	readonly input: TestFactory<z.infer<typeof renameInput>>['input'] =
		renameInput as never

	constructor(
		@Inject(DatabaseService)
		private readonly databaseService: DatabaseService,
	) {}

	scopeOf(input: z.infer<typeof renameInput>) {
		return {
			organization_ids: [
				input.organization_id,
			],
		}
	}

	async run(input: z.infer<typeof renameInput>) {
		await (this.databaseService.raw as unknown as NodePgDatabase).execute(
			sql`update organization set name = ${input.name} where organization_id = ${input.organization_id}`,
		)

		return {
			renamed: input.organization_id,
		}
	}
}

function appModuleOf(stage: 'dev' | 'prd', operators = true) {
	@Module({
		controllers: [
			SignUpController,
		],
		imports: [
			ContextModule.register(),
			DatabaseModule.register(
				{
					adapter: 'postgresql',
					postgresql: {
						url: DATABASE_URL,
					},
					schemaResolver: databaseSchema,
				},
				{
					tables: {
						membership: {
							softDelete: 'deleted_at',
						},
						organization: {},
						permission: {},
						role: {},
						role_permission: {},
						session: {},
						trail: {},
						user: {
							entity: UserEntity,
						},
						workspace: {},
					},
				},
			),
			PaymentsDomainModule,
			// No bus: the worker runs in this process once the event is out.
			PublisherTestingModule.register({
				project: 'acme',
			}),
			NotificationsModule.forRoot({
				i18n: KeyI18n,
				recipients: NoDirectory,
				topics: [
					codeRequested,
				],
			}),
			TestAudienceModule.register({
				apiKey: API_KEY,
				emailDomain: EMAIL_DOMAIN,
				factories: [
					RenameOrganizationTestFactory,
				],
				inbox: {
					directory: INBOX_DIRECTORY,
				},
				...(operators
					? {
							operatorFactory: PlatformTestOperatorFactory,
						}
					: {}),
				releasedWith: {
					crew_member: {
						candidate_user_id: [
							'proposed_at',
						],
					},
				},
				stage,
				tables,
				tenantFactory: SignUpTestTenantFactory,
			}),
		],
		providers: [
			KeyI18n,
		],
	})
	class AppModule {}

	return AppModule
}

async function bootApplication(stage: 'dev' | 'prd', operators = true) {
	return Server.create(appModuleOf(stage, operators), {
		description: 'test audience',
		port: 0,
		title: 'test audience',
	})
}

let app: INestApplication
let client: pg.Client
let audience: TestAudienceClient
let run: TestRunClient

/** An email as the in-memory transport keeps it, marked as the test audience marks it. */
function emailTo(
	to: string,
	properties: Record<string, unknown> = {
		code: '111111',
	},
	template = 'iam.code',
): TestInboxEmail {
	return {
		bcc: [],
		cc: [],
		from: 'no-reply@localhost',
		headers: {
			[TEST_MESSAGE_HEADER]: encodeTestMessage({
				...properties,
				template,
				to,
			}),
		},
		html: '<p>message</p>',
		locale: 'en',
		subject: template,
		template,
		text: 'message',
		to: [
			to,
		],
	}
}

async function rows(query: string, values: unknown[] = []) {
	return (await client.query(query, values)).rows
}

async function refusalOf(attempt: Promise<unknown>) {
	const refusal = await attempt.then(
		() => undefined,
		(error: unknown) => error,
	)

	if (!(refusal instanceof TestAudienceRequestError)) {
		return 'accepted'
	}

	return `${refusal.status} ${
		(
			refusal.body as {
				code: string
			}
		).code
	}`
}

beforeAll(async () => {
	if (!DATABASE_URL) {
		throw new Error(
			'TEST_DATABASE_URL is not set: these Integration Tests run against a real Postgres (pnpm services:up). They never skip.',
		)
	}

	client = new pg.Client({
		connectionString: DATABASE_URL,
	})
	await client.connect()
	await client.query(DDL)

	app = await bootApplication('dev')
	audience = new TestAudienceClient({
		apiKey: API_KEY,
		apiUrl: await app.getUrl(),
	})
	run = await audience.openRun()
})

afterAll(async () => {
	await app?.close()
	await client?.end()
	rmSync(INBOX_DIRECTORY, {
		force: true,
		recursive: true,
	})
})

describe('the key', () => {
	it.each([
		{
			case: 'no key',
			key: '',
		},
		{
			case: 'a wrong key',
			key: 'w'.repeat(40),
		},
	])('answers 401 to $case', async ({ key }) => {
		const stranger = new TestAudienceClient({
			apiKey: key,
			apiUrl: await app.getUrl(),
		})
		const refused = await stranger.openRun().catch((error: unknown) => error)

		expect(refused).toBeInstanceOf(TestAudienceRequestError)
		expect(refused).toMatchObject({
			body: {
				code: 'api_key.unauthorized',
			},
			status: 401,
		})
	})
})

describe('a run', () => {
	const tenant = useTenant(() => run)

	it('creates the tenant through the factory, marked as test, under the test domain', async () => {
		const [organization] = await rows(
			'select is_test, name from organization where organization_id = $1',
			[
				tenant.organization_id,
			],
		)

		expect(organization).toEqual({
			is_test: true,
			name: `${run.runId}-test-audience`,
		})
		expect(tenant.email).toBe(
			`e2e+dev-${run.runId}-test-audience@${EMAIL_DOMAIN}`,
		)
		await expect(run.describe()).resolves.toMatchObject({
			rows: {
				organization: 1,
				user: 1,
			},
			run_id: run.runId,
		})
	})

	it('gives a production adapter the mark of a test tenant, and none for a real one', async () => {
		const marker = app.get(TestRunMarker)
		const [real] = await rows(
			"insert into organization (organization_id, name) values (test_id('org'), 'Real') returning organization_id",
		)

		await expect(marker.markOf(tenant.organization_id)).resolves.toEqual({
			e2e_run_id: run.runId,
			tenant_id: tenant.organization_id,
		})
		await expect(marker.markOf(real.organization_id)).resolves.toBeUndefined()
	})

	it("gives the run's mark to a tenant its person founded through the product, which no ledger names", async () => {
		const marker = app.get(TestRunMarker)
		const [founded] = await rows(
			"insert into organization (organization_id, name, is_test) values (test_id('org'), 'Signed up in the run', true) returning organization_id",
		)
		const [founder] = await rows(
			'insert into "user" (user_id, email, is_test) values (test_id(\'usr\'), $1, true) returning user_id',
			[
				run.address('founder-mark'),
			],
		)
		const [role] = await rows(
			"insert into role (role_id, organization_id, key) values (test_id('rol'), $1, 'owner') returning role_id",
			[
				founded.organization_id,
			],
		)

		await rows(
			"insert into membership (membership_id, organization_id, user_id, role_id) values (test_id('mbr'), $1, $2, $3)",
			[
				founded.organization_id,
				founder.user_id,
				role.role_id,
			],
		)

		await expect(marker.markOf(founded.organization_id)).resolves.toEqual({
			e2e_run_id: run.runId,
			tenant_id: founded.organization_id,
		})
	})

	it('seeds through the repository and keeps the seed inside the run', async () => {
		const [role] = await run.seed<{
			role_id: string
		}>('role', [
			{
				key: 'seeded',
				organization_id: tenant.organization_id,
			},
		])

		expect(role?.role_id).toBeDefined()
		await expect(run.describe()).resolves.toMatchObject({
			rows: {
				role: 1,
			},
		})

		const [stranger] = await rows(
			"insert into organization (organization_id, name) values (test_id('org'), 'Stranger') returning organization_id",
		)
		const refusals = await Promise.all([
			run
				.seed('role', [
					{
						key: 'theirs',
						organization_id: stranger.organization_id,
					},
				])
				.catch((error: unknown) => error),
			run
				.seed('user', [
					{
						email: 'someone@customer.com',
					},
				])
				.catch((error: unknown) => error),
			run
				.seed('ghost', [
					{
						key: 'x',
					},
				])
				.catch((error: unknown) => error),
			audience
				.run({
					address_domain: 'e2e.acme.dev',
					address_prefix: 'e2e+dev-e2e-202001010000-00000000-',
					run_id: 'e2e-202001010000-00000000',
				})
				.seed('role', [
					{
						key: 'x',
						organization_id: tenant.organization_id,
					},
				])
				.catch((error: unknown) => error),
		])

		expect(
			refusals.map((refusal) => [
				(refusal as TestAudienceRequestError).status,
				(
					(refusal as TestAudienceRequestError).body as {
						code: string
					}
				).code,
			]),
		).toEqual([
			[
				403,
				'testing.out_of_run_scope',
			],
			[
				403,
				'testing.out_of_run_scope',
			],
			[
				404,
				'testing.table_not_seedable',
			],
			[
				404,
				'testing.run_not_found',
			],
		])
	})
})

describe('a run that was never opened', () => {
	it('is not found by any route that reads or writes in one', async () => {
		const unopened = audience.run({
			...run,
			address_domain: EMAIL_DOMAIN,
			address_prefix: 'e2e+dev-e2e-202601010000-00000000-',
			run_id: 'e2e-202601010000-00000000',
		} as never)

		for (const attempt of [
			() => unopened.describe(),
			() => unopened.messagesTo('someone@customer.com'),
			() => unopened.createTenant('owner'),
			() => unopened.createOperator('operator'),
			() =>
				unopened.freeze({
					user_ids: [
						'usr_1',
					],
				}),
			() =>
				unopened.track([
					{
						id: 'org_1',
						table: 'organization',
					},
				]),
			() =>
				unopened.factory('organization.rename', {
					name: 'Renamed',
					organization_id: 'org_1',
				}),
			() =>
				unopened.seed('workspace', [
					{
						name: 'never',
					},
				]),
			() => unopened.readRow('user', 'usr_1'),
		]) {
			await expect(refusalOf(attempt())).resolves.toBe(
				'404 testing.run_not_found',
			)
		}
	})
})

describe('the factories and the frozen scenarios of a run', () => {
	const tenant = useTenant(() => run, {
		label: 'frozen',
	})
	const free = useTenant(() => run, {
		label: 'not-frozen',
	})

	it("runs a factory of the project by its name, on the run's own tenants only", async () => {
		await expect(
			run.factory('organization.rename', {
				name: 'Renamed by a factory',
				organization_id: tenant.organization_id,
			}),
		).resolves.toEqual({
			renamed: tenant.organization_id,
		})
		await expect(
			rows('select name from organization where organization_id = $1', [
				tenant.organization_id,
			]),
		).resolves.toEqual([
			{
				name: 'Renamed by a factory',
			},
		])
		await expect(
			refusalOf(run.factory('organization.close', {})),
		).resolves.toBe('404 testing.factory_unknown')
		await expect(
			refusalOf(
				run.factory('organization.rename', {
					name: 'Never',
					organization_id: 'org_000000000000000000000000',
				}),
			),
		).resolves.toBe('403 testing.out_of_run_scope')
	})

	it("freezes only the run's own tenants and people, and refuses every write in them from then on", async () => {
		const frozen = {
			organization_ids: [
				tenant.organization_id,
			],
			user_ids: [
				tenant.user_id,
			],
		}

		for (const stranger of [
			{
				organization_ids: [
					tenant.organization_id,
					'org_000000000000000000000000',
				],
			},
			{
				user_ids: [
					'usr_000000000000000000000000',
				],
			},
		]) {
			await expect(refusalOf(run.freeze(stranger))).resolves.toBe(
				'403 testing.out_of_run_scope',
			)
		}

		await expect(run.freeze(frozen)).resolves.toEqual(frozen)

		for (const attempt of [
			() =>
				run.changeRow('user', tenant.user_id, {
					name: 'Never',
				}),
			() => run.removeRow('organization', tenant.organization_id),
			() =>
				run.seed('workspace', [
					{
						name: 'never',
						organization_id: tenant.organization_id,
					},
				]),
			() =>
				run.factory('organization.rename', {
					name: 'Never',
					organization_id: tenant.organization_id,
				}),
		]) {
			await expect(refusalOf(attempt())).resolves.toBe(
				'409 testing.frozen_scenario',
			)
		}

		await expect(
			refusalOf(
				run.changeRow('user', free.user_id, {
					name: 'Ana',
				}),
			),
		).resolves.toBe('accepted')
	})
})

describe('the test mark', () => {
	afterEach(() => {
		tenantMode.aroundTheRepositories = false
	})

	it('stamps every row the seed and the tenant factory write, through the repositories', async () => {
		const markRun = await audience.openRun()
		const tenant = await markRun.createTenant('mark')
		const [workspace] = await markRun.seed<{
			workspace_id: string
		}>('workspace', [
			{
				name: 'seeded',
				organization_id: tenant.organization_id,
			},
		])

		await expect(
			rows(
				`select
					(select is_test from organization where organization_id = $1) as organization,
					(select is_test from "user" where user_id = $2) as owner,
					(select bool_and(is_test) from membership where user_id = $2) as membership,
					(select is_test from workspace where workspace_id = $3) as workspace`,
				[
					tenant.organization_id,
					tenant.user_id,
					workspace?.workspace_id,
				],
			),
		).resolves.toEqual([
			{
				membership: true,
				organization: true,
				owner: true,
				workspace: true,
			},
		])

		await markRun.cleanup()
	})

	it('runs the hooks a use-case queues for the commit inside the run: a row before it is is_test, a send after it names the run', async () => {
		const hookRun = await audience.openRun()
		const tenant = await hookRun.createTenant('hooks')

		await expect(
			rows(
				"select is_test from workspace where organization_id = $1 and name = 'made before the commit'",
				[
					tenant.organization_id,
				],
			),
		).resolves.toEqual([
			{
				is_test: true,
			},
		])
		expect(
			afterCommitRuns.find(
				(seen) => seen.organizationId === tenant.organization_id,
			),
		).toEqual({
			isTest: true,
			organizationId: tenant.organization_id,
			runId: hookRun.runId,
		})

		await hookRun.cleanup()
	})

	it('refuses a seed or a change that names the mark itself, on any table', async () => {
		const markRun = await audience.openRun()
		const tenant = await markRun.createTenant('named-mark')

		for (const attempt of [
			() =>
				markRun.seed('workspace', [
					{
						is_test: true,
						name: 'self-marked',
						organization_id: tenant.organization_id,
					},
				]),
			() =>
				markRun.changeRow('user', tenant.user_id, {
					is_test: false,
				}),
		]) {
			await expect(refusalOf(attempt())).resolves.toBe(
				'403 testing.out_of_run_scope',
			)
		}

		await markRun.cleanup()
	})

	it('fails, and leaves nothing, when the tenant factory writes the tenant around the repositories — unmarked', async () => {
		const markRun = await audience.openRun()

		tenantMode.aroundTheRepositories = true

		await expect(refusalOf(markRun.createTenant('unmarked'))).resolves.toMatch(
			/^500 /u,
		)
		await expect(
			rows('select count(*)::int as rows from organization where name = $1', [
				`${markRun.runId}-unmarked`,
			]),
		).resolves.toEqual([
			{
				rows: 0,
			},
		])

		await markRun.cleanup()
	})
})

describe('the cleanup', () => {
	let cleanupRun: TestRunClient
	let fakePayments: FakePaymentsCleaner

	beforeAll(async () => {
		cleanupRun = await audience.openRun()
		fakePayments = app.get(FakePaymentsCleaner)
	})

	const tenant = useTenant(() => cleanupRun, {
		label: 'cleanup',
	})

	beforeEach(() => {
		fakePayments.failing = false
	})

	it('removes, for good, what the run and the API created — down the relations, then the providers, ledger last', async () => {
		const [shared] = await rows(
			"insert into permission (permission_id, key) values (test_id('prm'), 'shared.read') returning permission_id",
		)
		const [real] = await rows(
			"insert into organization (organization_id, name) values (test_id('org'), 'Customer') returning organization_id",
		)
		const [realRole] = await rows(
			"insert into role (role_id, organization_id, key) values (test_id('rol'), $1, 'owner') returning role_id",
			[
				real.organization_id,
			],
		)
		const [createdByTheApi] = await rows(
			"insert into role (role_id, organization_id, key) values (test_id('rol'), $1, 'custom') returning role_id",
			[
				tenant.organization_id,
			],
		)
		const [globalByTheRun] = await rows(
			"insert into permission (permission_id, key, created_by) values (test_id('prm'), 'run.made', $1) returning permission_id",
			[
				tenant.user_id,
			],
		)

		await rows(
			"insert into role_permission (role_permission_id, role_id, permission_id) values (test_id('rlp'), $1, $2), (test_id('rlp'), $1, $3), (test_id('rlp'), $4, $2)",
			[
				createdByTheApi.role_id,
				shared.permission_id,
				globalByTheRun.permission_id,
				realRole.role_id,
			],
		)
		await rows('update membership set deleted_at = now() where user_id = $1', [
			tenant.user_id,
		])
		fakePayments.objects.push(
			{
				created_at: new Date(),
				e2e_run_id: cleanupRun.runId,
			},
			{
				created_at: new Date(),
				e2e_run_id: 'e2e-209912312359-ffffffff',
			},
		)

		await app.get(TestInbox).keepEmail(emailTo(cleanupRun.address('owner')))

		const report = await cleanupRun.cleanup()

		expect(report).toEqual({
			ledger_removed: true,
			providers: [
				{
					provider: 'fake-payments',
					purged: 1,
					status: 'purged',
				},
				{
					provider: 'test-inbox',
					purged: 1,
					status: 'purged',
				},
			],
			refused_organization_ids: [],
			run_id: cleanupRun.runId,
			tables: {
				membership: 1,
				organization: 1,
				permission: 1,
				role: 2,
				role_permission: 2,
				user: 1,
				workspace: 1,
			},
		})

		const left = await rows(
			`select
				(select count(*) from organization where organization_id = $1)::int as organization,
				(select count(*) from "user" where user_id = $2)::int as "user",
				(select count(*) from membership where user_id = $2)::int as membership,
				(select count(*) from role where organization_id = $1)::int as role,
				(select count(*) from permission where created_by = $2::text)::int as permission,
				(select count(*) from test_run where test_run_id = $3)::int as test_run,
				(select count(*) from test_run_entry where test_run_id = $3)::int as test_run_entry`,
			[
				tenant.organization_id,
				tenant.user_id,
				cleanupRun.runId,
			],
		)

		expect(left).toEqual([
			{
				membership: 0,
				organization: 0,
				permission: 0,
				role: 0,
				test_run: 0,
				test_run_entry: 0,
				user: 0,
			},
		])
		await expect(
			rows(
				'select count(*)::int as rows from role_permission where role_id = $1',
				[
					realRole.role_id,
				],
			),
		).resolves.toEqual([
			{
				rows: 1,
			},
		])
		await expect(
			rows('select count(*)::int as rows from permission where key = $1', [
				'shared.read',
			]),
		).resolves.toEqual([
			{
				rows: 1,
			},
		])
		expect(fakePayments.objects).toEqual([
			expect.objectContaining({
				e2e_run_id: 'e2e-209912312359-ffffffff',
			}),
		])
	})

	it('is idempotent: a second cleanup removes nothing and answers the same shape', async () => {
		await expect(cleanupRun.cleanup()).resolves.toEqual({
			ledger_removed: true,
			providers: [
				{
					provider: 'fake-payments',
					purged: 0,
					status: 'purged',
				},
				{
					provider: 'test-inbox',
					purged: 0,
					status: 'purged',
				},
			],
			refused_organization_ids: [],
			run_id: cleanupRun.runId,
			tables: {},
		})
	})

	it('removes who signed up by phone alone into a tenant of the run, with what names them outside it — and never a real person', async () => {
		const phoneRun = await audience.openRun()
		const created = await phoneRun.createTenant('phone-only')
		const [role] = await rows(
			'select role_id from membership where user_id = $1',
			[
				created.user_id,
			],
		)
		const signUp = async (isTest: boolean) => {
			const [person] = await rows(
				"insert into \"user\" (user_id, phone, is_test) values (test_id('usr'), '+12015550142', $1) returning user_id",
				[
					isTest,
				],
			)

			await rows(
				"insert into membership (membership_id, organization_id, user_id, role_id) values (test_id('mbr'), $1, $2, $3)",
				[
					created.organization_id,
					person.user_id,
					role.role_id,
				],
			)
			await rows(
				"insert into trail (trail_id, actor_user_id) values (test_id('trl'), $1)",
				[
					person.user_id,
				],
			)

			return person.user_id as string
		}
		const invited = await signUp(true)
		const real = await signUp(false)

		await expect(phoneRun.cleanup()).resolves.toMatchObject({
			ledger_removed: true,
			tables: {
				membership: 3,
				trail: 1,
				user: 2,
			},
		})
		await expect(
			rows('select user_id from "user" where user_id = any($1)', [
				[
					invited,
					real,
				],
			]),
		).resolves.toEqual([
			{
				user_id: real,
			},
		])
		await rows('delete from trail where actor_user_id = $1', [
			real,
		])
		await rows('delete from "user" where user_id = $1', [
			real,
		])
	})

	it('removes who founded an organization by phone alone, with no address to name the run', async () => {
		const phoneRun = await audience.openRun()
		const [organization] = await rows(
			"insert into organization (organization_id, name, is_test) values (test_id('org'), 'Founded by phone', true) returning organization_id",
		)
		const [founder] = await rows(
			'insert into "user" (user_id, phone, is_test) values (test_id(\'usr\'), $1, true) returning user_id',
			[
				phoneRun.phone(),
			],
		)
		const [role] = await rows(
			"insert into role (role_id, organization_id, key) values (test_id('rol'), $1, 'owner') returning role_id",
			[
				organization.organization_id,
			],
		)

		await rows(
			"insert into membership (membership_id, organization_id, user_id, role_id) values (test_id('mbr'), $1, $2, $3)",
			[
				organization.organization_id,
				founder.user_id,
				role.role_id,
			],
		)
		await expect(
			app.get(TestRunMarker).markOf(organization.organization_id),
		).resolves.toEqual({
			e2e_run_id: phoneRun.runId,
			tenant_id: organization.organization_id,
		})
		await expect(phoneRun.cleanup()).resolves.toMatchObject({
			ledger_removed: true,
			tables: {
				membership: 1,
				organization: 1,
				role: 1,
				user: 1,
			},
		})
	})

	it('keeps the ledger when a provider fails, so the next cleanup finishes it', async () => {
		const failingRun = await audience.openRun()
		const created = await failingRun.createTenant('failing')

		fakePayments.objects.push({
			created_at: new Date(),
			e2e_run_id: failingRun.runId,
		})
		fakePayments.failing = true

		const first = await failingRun.cleanup()

		expect(first).toMatchObject({
			ledger_removed: false,
			providers: [
				{
					error: 'fake-payments is unreachable',
					provider: 'fake-payments',
					status: 'failed',
				},
				{
					provider: 'test-inbox',
					status: 'purged',
				},
			],
			tables: {
				organization: 1,
			},
		})
		await expect(failingRun.describe()).resolves.toMatchObject({
			run_id: failingRun.runId,
		})

		fakePayments.failing = false

		await expect(failingRun.cleanup()).resolves.toMatchObject({
			ledger_removed: true,
			providers: [
				{
					purged: 1,
					status: 'purged',
				},
				{
					provider: 'test-inbox',
					status: 'purged',
				},
			],
			tables: {},
		})
		await expect(
			rows(
				'select count(*)::int as rows from organization where organization_id = $1',
				[
					created.organization_id,
				],
			),
		).resolves.toEqual([
			{
				rows: 0,
			},
		])
	})

	it("purges a row with no tenant that a person of the run acted in, whatever its person column is called, and keeps a stranger's", async () => {
		const trailRun = await audience.openRun()
		const tenant = await trailRun.createTenant('trail')
		const [stranger] = await rows(
			"insert into \"user\" (user_id, email) values (test_id('usr'), 'trail-stranger@customer.com') returning user_id",
		)
		const [mine] = await rows(
			"insert into trail (trail_id, organization_id, actor_user_id) values (test_id('trl'), null, $1) returning trail_id",
			[
				tenant.user_id,
			],
		)
		const [theirs] = await rows(
			"insert into trail (trail_id, organization_id, actor_user_id) values (test_id('trl'), null, $1) returning trail_id",
			[
				stranger.user_id,
			],
		)

		const report = await trailRun.cleanup()

		expect(report.tables).toMatchObject({
			trail: 1,
			user: 1,
		})
		expect(
			await rows('select trail_id from trail where trail_id in ($1, $2)', [
				mine.trail_id,
				theirs.trail_id,
			]),
		).toEqual([
			{
				trail_id: theirs.trail_id,
			},
		])
	})

	it('refuses to purge an organization a forged ledger entry names that is not marked as test', async () => {
		const strayRun = await audience.openRun()
		const [real] = await rows(
			"insert into organization (organization_id, name) values (test_id('org'), 'Real customer') returning organization_id",
		)

		await rows(
			"insert into test_run_entry (test_run_entry_id, test_run_id, table_name, row_key) values (test_id('tre'), $1, 'organization', $2)",
			[
				strayRun.runId,
				real.organization_id,
			],
		)

		await expect(strayRun.cleanup()).resolves.toMatchObject({
			refused_organization_ids: [
				real.organization_id,
			],
			tables: {},
		})
		await expect(
			rows(
				'select count(*)::int as rows from organization where organization_id = $1',
				[
					real.organization_id,
				],
			),
		).resolves.toEqual([
			{
				rows: 1,
			},
		])
	})
})

describe('a test row outside the run that holds a row of the run', () => {
	async function placeOfRun(label: string) {
		const placeRun = await audience.openRun()
		const tenant = await placeRun.createTenant(label)
		const [place] = await rows(
			"insert into place (place_id, organization_id, is_test) values (test_id('plc'), $1, true) returning place_id",
			[
				tenant.organization_id,
			],
		)

		return {
			placeId: String(place.place_id),
			placeRun,
			tenant,
		}
	}

	async function realOrganization(name: string): Promise<string> {
		const [real] = await rows(
			"insert into organization (organization_id, name) values (test_id('org'), $1) returning organization_id",
			[
				name,
			],
		)

		return String(real.organization_id)
	}

	it("takes another run's test outing at the run's place, and one no tenant holds, and leaves everything else", async () => {
		const { placeId, placeRun, tenant } = await placeOfRun('place-owner')
		const otherRun = await audience.openRun()
		const other = await otherRun.createTenant('other-run')
		const real = await realOrganization('Real outings')
		const [elsewhere] = await rows(
			"insert into place (place_id, organization_id) values (test_id('plc'), $1) returning place_id",
			[
				real,
			],
		)

		await rows(
			"insert into outing (outing_id, organization_id, place_id, is_test) values (test_id('out'), $1, $2, true), (test_id('out'), null, $2, true), (test_id('out'), $1, $3, true), (test_id('out'), $4, $3, false)",
			[
				other.organization_id,
				placeId,
				elsewhere.place_id,
				real,
			],
		)

		const report = await placeRun.cleanup()

		expect(report.tables).toMatchObject({
			outing: 2,
			place: 1,
		})
		await expect(
			rows(
				`select
					(select count(*) from organization where organization_id = $1)::int as tenant,
					(select count(*) from place where place_id = $2)::int as place,
					(select count(*) from outing where place_id = $2)::int as at_the_place,
					(select count(*) from organization where organization_id = $3)::int as other_tenant,
					(select count(*) from outing where place_id = $4 and organization_id = $3)::int as other_elsewhere,
					(select count(*) from outing where place_id = $4 and organization_id = $5)::int as real_elsewhere`,
				[
					tenant.organization_id,
					placeId,
					other.organization_id,
					elsewhere.place_id,
					real,
				],
			),
		).resolves.toEqual([
			{
				at_the_place: 0,
				other_elsewhere: 1,
				other_tenant: 1,
				place: 0,
				real_elsewhere: 1,
				tenant: 0,
			},
		])

		await otherRun.cleanup()
	})

	it("clears another run's test place proposed to a person of the run, keeping the place; an unmarked one still fails the purge", async () => {
		const placeRun = await audience.openRun()
		const placeTenant = await placeRun.createTenant('place-proposer')
		const personRun = await audience.openRun()
		const person = await personRun.createTenant('proposed-person')
		const [proposed] = await rows(
			"insert into place (place_id, organization_id, candidate_user_id, is_test) values (test_id('plc'), $1, $2, true) returning place_id",
			[
				placeTenant.organization_id,
				person.user_id,
			],
		)

		await personRun.cleanup()

		await expect(
			rows(
				'select candidate_user_id, (select count(*) from "user" where user_id = $2)::int as person from place where place_id = $1',
				[
					proposed.place_id,
					person.user_id,
				],
			),
		).resolves.toEqual([
			{
				candidate_user_id: null,
				person: 0,
			},
		])

		const otherRun = await audience.openRun()
		const other = await otherRun.createTenant('proposed-to-real')
		const real = await realOrganization('Real proposer')
		const [unmarked] = await rows(
			"insert into place (place_id, organization_id, candidate_user_id) values (test_id('plc'), $1, $2) returning place_id",
			[
				real,
				other.user_id,
			],
		)

		await expect(refusalOf(otherRun.cleanup())).resolves.toMatch(/^500 /)
		await expect(
			rows('select candidate_user_id from place where place_id = $1', [
				unmarked.place_id,
			]),
		).resolves.toEqual([
			{
				candidate_user_id: other.user_id,
			},
		])

		// O lugar real deixa de apontar; a próxima limpeza termina.
		await rows('delete from place where place_id = $1', [
			unmarked.place_id,
		])
		await expect(otherRun.cleanup()).resolves.toMatchObject({
			ledger_removed: true,
		})
		await placeRun.cleanup()
	})

	it('clears, with the person, the columns the project declares go with them — a check that wants both or neither holds', async () => {
		const crewRun = await audience.openRun()
		const crewTenant = await crewRun.createTenant('crew-proposer')
		const personRun = await audience.openRun()
		const person = await personRun.createTenant('crew-candidate')
		const bystanderRun = await audience.openRun()
		const bystander = await bystanderRun.createTenant('crew-bystander')
		const [proposed, untouched] = await rows(
			"insert into crew_member (crew_member_id, organization_id, candidate_user_id, proposed_at, nickname, is_test) values (test_id('crw'), $1, $2, now(), 'Bia', true), (test_id('crw'), $1, $3, now(), 'Leo', true) returning crew_member_id",
			[
				crewTenant.organization_id,
				person.user_id,
				bystander.user_id,
			],
		)

		await expect(personRun.cleanup()).resolves.toMatchObject({
			ledger_removed: true,
		})

		await expect(
			rows(
				'select candidate_user_id, proposed_at is null as cleared, nickname, (select count(*) from "user" where user_id = $2)::int as person from crew_member where crew_member_id = $1',
				[
					proposed.crew_member_id,
					person.user_id,
				],
			),
		).resolves.toEqual([
			{
				candidate_user_id: null,
				cleared: true,
				nickname: 'Bia',
				person: 0,
			},
		])
		await expect(
			rows(
				'select candidate_user_id, proposed_at is null as cleared from crew_member where crew_member_id = $1',
				[
					untouched.crew_member_id,
				],
			),
		).resolves.toEqual([
			{
				candidate_user_id: bystander.user_id,
				cleared: false,
			},
		])

		await crewRun.cleanup()
		await bystanderRun.cleanup()
	})

	it("takes an outing no tenant holds at the run's place even unmarked, as a worker writes it outside the run", async () => {
		const { placeId, placeRun } = await placeOfRun('place-worker')

		await rows(
			"insert into outing (outing_id, organization_id, place_id) values (test_id('out'), null, $1)",
			[
				placeId,
			],
		)

		await expect(placeRun.cleanup()).resolves.toMatchObject({
			ledger_removed: true,
			tables: {
				outing: 1,
				place: 1,
			},
		})
	})

	it("takes a test row of a table without a tenant that ties a run's row to a person of another run, whichever run goes first", async () => {
		for (const first of [
			'crew',
			'person',
		]) {
			const crewRun = await audience.openRun()
			const crewTenant = await crewRun.createTenant('kit-crew')
			const personRun = await audience.openRun()
			const person = await personRun.createTenant('kit-person')
			const [member] = await rows(
				"insert into crew_member (crew_member_id, organization_id, is_test) values (test_id('crw'), $1, true) returning crew_member_id",
				[
					crewTenant.organization_id,
				],
			)
			const [kit] = await rows(
				"insert into kit (kit_id, crew_member_id, user_id, is_test) values (test_id('kit'), $1, $2, true) returning kit_id",
				[
					member.crew_member_id,
					person.user_id,
				],
			)

			await (first === 'crew' ? crewRun : personRun).cleanup()
			await expect(
				rows('select kit_id from kit where kit_id = $1', [
					kit.kit_id,
				]),
			).resolves.toEqual([])
			await expect(
				(first === 'crew' ? personRun : crewRun).cleanup(),
			).resolves.toMatchObject({
				ledger_removed: true,
			})
		}
	})

	it("never takes an unmarked kit that ties the run's row to a real person", async () => {
		const crewRun = await audience.openRun()
		const crewTenant = await crewRun.createTenant('kit-real')
		const [member] = await rows(
			"insert into crew_member (crew_member_id, organization_id, is_test) values (test_id('crw'), $1, true) returning crew_member_id",
			[
				crewTenant.organization_id,
			],
		)
		const [real] = await rows(
			"insert into \"user\" (user_id, email) values (test_id('usr'), 'real-kit@example.com') returning user_id",
			[],
		)
		const [kit] = await rows(
			"insert into kit (kit_id, crew_member_id, user_id) values (test_id('kit'), $1, $2) returning kit_id",
			[
				member.crew_member_id,
				real.user_id,
			],
		)

		await expect(refusalOf(crewRun.cleanup())).resolves.toMatch(/^500 /)
		await expect(
			rows('select kit_id from kit where kit_id = $1', [
				kit.kit_id,
			]),
		).resolves.toHaveLength(1)

		await rows('delete from kit where kit_id = $1', [
			kit.kit_id,
		])
		await expect(crewRun.cleanup()).resolves.toMatchObject({
			ledger_removed: true,
		})
	})

	it("never takes an unmarked outing at the run's place: the purge fails on its key and removes nothing", async () => {
		const { placeId, placeRun, tenant } = await placeOfRun('place-held')
		const real = await realOrganization('Real outing at a test place')
		const [held] = await rows(
			"insert into outing (outing_id, organization_id, place_id) values (test_id('out'), $1, $2) returning outing_id",
			[
				real,
				placeId,
			],
		)

		await expect(refusalOf(placeRun.cleanup())).resolves.toMatch(/^500 /)
		await expect(
			rows(
				`select
					(select count(*) from organization where organization_id = $1)::int as tenant,
					(select count(*) from place where place_id = $2)::int as place,
					(select count(*) from outing where outing_id = $3)::int as held`,
				[
					tenant.organization_id,
					placeId,
					held.outing_id,
				],
			),
		).resolves.toEqual([
			{
				held: 1,
				place: 1,
				tenant: 1,
			},
		])

		// The real outing moves away; the run's next cleanup finishes.
		await rows('delete from outing where outing_id = $1', [
			held.outing_id,
		])
		await expect(placeRun.cleanup()).resolves.toMatchObject({
			ledger_removed: true,
		})
	})
})

describe('the sweeper', () => {
	it('cleans runs older than the cut, orphan test tenants and old provider objects — and leaves a fresh run alone', async () => {
		const fakePayments = app.get(FakePaymentsCleaner)
		const abandoned = await audience.openRun()
		const fresh = await audience.openRun()
		const abandonedTenant = await abandoned.createTenant('abandoned')
		const freshTenant = await fresh.createTenant('fresh')
		const [orphan] = await rows(
			"insert into organization (organization_id, name, is_test, created_at) values (test_id('org'), 'e2e-lost', true, now() - interval '3 days') returning organization_id",
		)

		await rows(
			"update test_run set created_at = now() - interval '25 hours', last_activity_at = now() - interval '25 hours' where test_run_id = $1",
			[
				abandoned.runId,
			],
		)
		fakePayments.objects = [
			{
				created_at: new Date(Date.now() - 30 * 60 * 60 * 1000),
				e2e_run_id: 'e2e-200001010000-00000000',
			},
			{
				created_at: new Date(),
				e2e_run_id: fresh.runId,
			},
		]

		const inbox = app.get(TestInbox)
		const abandonedAddress = abandoned.address('abandoned')

		await inbox.keepEmail(emailTo(abandonedAddress))
		// A message of a run that died long ago, received 30 hours before.
		const lostAddress = `e2e+dev-e2e-200001010000-00000000-lost@${EMAIL_DOMAIN}`
		const receivedAt = new Date(Date.now() - 30 * 60 * 60 * 1000)

		await new DirectoryTestInboxStore(INBOX_DIRECTORY).write(
			testInboxKey(lostAddress, receivedAt, 'lost'),
			renderTestInboxMessage({
				message: {
					template: 'iam.code',
					to: lostAddress,
				},
				messageId: 'lost',
				receivedAt,
				subject: 'code',
			}),
		)

		const report = await audience.sweep()

		expect(report.runs.map((swept) => swept.run_id)).toContain(abandoned.runId)
		expect(report.runs.map((swept) => swept.run_id)).not.toContain(fresh.runId)
		expect(report.orphan_organizations).toBe(1)
		expect(report.providers).toEqual([
			{
				provider: 'fake-payments',
				purged: 1,
				status: 'purged',
			},
			{
				provider: 'test-inbox',
				purged: 1,
				status: 'purged',
			},
		])
		await expect(inbox.messagesTo(abandonedAddress)).resolves.toEqual([])
		await expect(inbox.messagesTo(lostAddress)).resolves.toEqual([])

		const left = await rows(
			'select organization_id from organization where organization_id = any($1::text[])',
			[
				[
					abandonedTenant.organization_id,
					freshTenant.organization_id,
					orphan.organization_id,
				],
			],
		)

		expect(left).toEqual([
			{
				organization_id: freshTenant.organization_id,
			},
		])
		await expect(fresh.describe()).resolves.toMatchObject({
			run_id: fresh.runId,
		})

		await fresh.cleanup()
	})

	it.each([
		0,
		1,
		23,
	])(
		'refuses a cut of %i hours: under 24 hours a running suite could lose its rows',
		async (olderThanHours) => {
			const refused = await audience
				.sweep({
					olderThanHours,
				})
				.catch((error: unknown) => error)

			expect(refused).toMatchObject({
				status: 400,
			})
		},
	)

	it('leaves a run opened long ago that is still active, and sweeps it once it has been idle past the cut', async () => {
		const longRunning = await audience.openRun()
		const longRunningTenant = await longRunning.createTenant('long-running')

		await rows(
			"update test_run set created_at = now() - interval '30 hours', last_activity_at = now() - interval '30 hours' where test_run_id = $1",
			[
				longRunning.runId,
			],
		)
		await longRunning.seed('workspace', [
			{
				name: 'still working',
				organization_id: longRunningTenant.organization_id,
			},
		])

		const whileActive = await audience.sweep()

		expect(whileActive.runs.map((swept) => swept.run_id)).not.toContain(
			longRunning.runId,
		)

		await rows(
			"update test_run set last_activity_at = now() - interval '25 hours' where test_run_id = $1",
			[
				longRunning.runId,
			],
		)

		const onceIdle = await audience.sweep()

		expect(onceIdle.runs.map((swept) => swept.run_id)).toContain(
			longRunning.runId,
		)
	})

	it('goes on past a run whose purge throws — the other runs, the orphans, the providers — keeps its ledger, answers 500 with the report, and the next sweep finishes it', async () => {
		const broken = await audience.openRun()
		const healthy = await audience.openRun()
		const brokenTenant = await broken.createTenant('broken')
		const healthyTenant = await healthy.createTenant('healthy')
		const [orphan] = await rows(
			"insert into organization (organization_id, name, is_test, created_at) values (test_id('org'), 'e2e-orphan-unreachable', true, now() - interval '3 days') returning organization_id",
		)

		await rows(
			"update test_run set created_at = now() - interval '25 hours', last_activity_at = now() - interval '25 hours' where test_run_id = any($1::text[])",
			[
				[
					broken.runId,
					healthy.runId,
				],
			],
		)

		const testRunPurge = app.get(TestRunPurge)
		const purge = testRunPurge.purge.bind(testRunPurge)
		const unreachable = new Set([
			brokenTenant.organization_id,
			orphan.organization_id,
		])
		const failing = vi
			.spyOn(testRunPurge, 'purge')
			.mockImplementation(async (scope) => {
				if (scope.organizationIds.some((id) => unreachable.has(id))) {
					throw new Error('the database is unreachable')
				}

				return purge(scope)
			})
		const refused = await audience.sweep().catch((error: unknown) => error)

		failing.mockRestore()

		expect(refused).toBeInstanceOf(TestAudienceRequestError)
		expect(refused).toMatchObject({
			body: {
				code: 'testing.sweep_incomplete',
				failed_run_ids: [
					broken.runId,
				],
				orphans_purged: false,
				providers: [
					{
						status: 'purged',
					},
					{
						status: 'purged',
					},
				],
				status_code: 500,
			},
			status: 500,
		})

		const report = (
			refused as TestAudienceRequestError & {
				body: {
					runs: {
						run_id: string
					}[]
				}
			}
		).body

		expect(report.runs.map((swept) => swept.run_id)).toContain(healthy.runId)
		expect(report.runs.map((swept) => swept.run_id)).not.toContain(broken.runId)
		await expect(broken.describe()).resolves.toMatchObject({
			run_id: broken.runId,
		})

		const organizationsLeft = () =>
			rows(
				'select organization_id from organization where organization_id = any($1::text[]) order by organization_id',
				[
					[
						brokenTenant.organization_id,
						healthyTenant.organization_id,
						orphan.organization_id,
					],
				],
			)

		await expect(organizationsLeft()).resolves.toEqual(
			[
				brokenTenant.organization_id,
				orphan.organization_id,
			]
				.sort()
				.map((organization_id) => ({
					organization_id,
				})),
		)

		const next = await audience.sweep()

		expect(next).toMatchObject({
			failed_run_ids: [],
			orphans_purged: true,
		})
		expect(next.runs.map((swept) => swept.run_id)).toContain(broken.runId)
		await expect(organizationsLeft()).resolves.toEqual([])
	})

	it("removes an orphan tenant's people too — owner, sessions — by the address of a run that no longer exists, and leaves a live run's people", async () => {
		const deadRunId = 'e2e-202001010000-deadbeef'
		const live = await audience.openRun()
		const liveTenant = await live.createTenant('live')
		const [orphan] = await rows(
			"insert into organization (organization_id, name, is_test, created_at) values (test_id('org'), 'e2e-orphan', true, now() - interval '3 days') returning organization_id",
		)
		const [owner] = await rows(
			"insert into \"user\" (user_id, email, created_at) values (test_id('usr'), $1, now() - interval '3 days') returning user_id",
			[
				`e2e+dev-${deadRunId}-orphan@${EMAIL_DOMAIN}`,
			],
		)

		await rows(
			"insert into session (session_id, user_id, organization_id) values (test_id('ses'), $1, $2), (test_id('ses'), $1, null)",
			[
				owner.user_id,
				orphan.organization_id,
			],
		)
		await rows(
			'update "user" set created_at = now() - interval \'3 days\' where user_id = $1',
			[
				liveTenant.user_id,
			],
		)

		const report = await audience.sweep()

		expect(report.orphan_users).toBe(1)
		await expect(
			rows(
				`select
					(select count(*) from "user" where user_id = $1)::int as owner,
					(select count(*) from session where user_id = $1)::int as sessions,
					(select count(*) from organization where organization_id = $2)::int as organization,
					(select count(*) from "user" where user_id = $3)::int as live_owner`,
				[
					owner.user_id,
					orphan.organization_id,
					liveTenant.user_id,
				],
			),
		).resolves.toEqual([
			{
				live_owner: 1,
				organization: 0,
				owner: 0,
				sessions: 0,
			},
		])

		await live.cleanup()
	})
})

describe('the ledger', () => {
	it("refuses a row the run cannot prove is its own — a shared role, another tenant's workspace, a global row, another run's tenant or person — and records nothing", async () => {
		const ledgerRun = await audience.openRun()
		const ownTenant = await ledgerRun.createTenant('ledger')
		const otherRun = await audience.openRun()
		const otherTenant = await otherRun.createTenant('other')
		const [sharedRole] = await rows(
			"insert into role (role_id, organization_id, key) values (test_id('rol'), null, 'shared.member') returning role_id",
		)
		const [otherWorkspace] = await rows(
			"insert into workspace (workspace_id, organization_id, name) values (test_id('wks'), $1, 'theirs') returning workspace_id",
			[
				otherTenant.organization_id,
			],
		)
		const [customer] = await rows(
			"insert into organization (organization_id, name) values (test_id('org'), 'Customer') returning organization_id",
		)
		const [customerWorkspace] = await rows(
			"insert into workspace (workspace_id, organization_id, name) values (test_id('wks'), $1, 'customer') returning workspace_id",
			[
				customer.organization_id,
			],
		)
		const [globalPermission] = await rows(
			"insert into permission (permission_id, key) values (test_id('prm'), 'global.read') returning permission_id",
		)
		const [ownWorkspace] = await rows(
			"insert into workspace (workspace_id, organization_id, name) values (test_id('wks'), $1, 'ours') returning workspace_id",
			[
				ownTenant.organization_id,
			],
		)

		await rows(
			"insert into membership (membership_id, organization_id, user_id, role_id) values (test_id('mbr'), $1, $2, $3)",
			[
				otherTenant.organization_id,
				otherTenant.user_id,
				sharedRole.role_id,
			],
		)

		const attempts = [
			[
				{
					id: sharedRole.role_id,
					table: 'role',
				},
			],
			[
				{
					id: otherWorkspace.workspace_id,
					table: 'workspace',
				},
			],
			[
				{
					id: customerWorkspace.workspace_id,
					table: 'workspace',
				},
			],
			[
				{
					id: globalPermission.permission_id,
					table: 'permission',
				},
			],
			[
				{
					id: otherTenant.organization_id,
					table: 'organization',
				},
			],
			[
				{
					id: otherTenant.user_id,
					table: 'user',
				},
			],
			[
				{
					id: ownWorkspace.workspace_id,
					table: 'ghost',
				},
			],
			[
				{
					id: ownWorkspace.workspace_id,
					table: 'workspace',
				},
				{
					id: sharedRole.role_id,
					table: 'role',
				},
			],
		]

		for (const entries of attempts) {
			await expect(refusalOf(ledgerRun.track(entries))).resolves.toBe(
				'403 testing.out_of_run_scope',
			)
		}

		await expect(ledgerRun.describe()).resolves.toMatchObject({
			rows: {
				organization: 1,
				user: 1,
			},
		})
		expect((await ledgerRun.describe()).rows.workspace).toBeUndefined()

		await expect(
			refusalOf(
				ledgerRun.track([
					{
						id: ownWorkspace.workspace_id,
						table: 'workspace',
					},
				]),
			),
		).resolves.toBe('accepted')

		await otherRun.cleanup()
		await ledgerRun.cleanup()
	})

	it("deletes nothing a forged entry names outside the run, and never descends from it into another tenant's rows", async () => {
		const forgedRun = await audience.openRun()

		await forgedRun.createTenant('forged')

		const otherRun = await audience.openRun()
		const otherTenant = await otherRun.createTenant('victim')
		const [sharedRole] = await rows(
			"insert into role (role_id, organization_id, key) values (test_id('rol'), null, 'shared.viewer') returning role_id",
		)
		const [otherMembership] = await rows(
			"insert into membership (membership_id, organization_id, user_id, role_id) values (test_id('mbr'), $1, $2, $3) returning membership_id",
			[
				otherTenant.organization_id,
				otherTenant.user_id,
				sharedRole.role_id,
			],
		)
		const [customer] = await rows(
			"insert into organization (organization_id, name) values (test_id('org'), 'Customer') returning organization_id",
		)
		const [customerWorkspace] = await rows(
			"insert into workspace (workspace_id, organization_id, name) values (test_id('wks'), $1, 'customer') returning workspace_id",
			[
				customer.organization_id,
			],
		)
		const [globalPermission] = await rows(
			"insert into permission (permission_id, key) values (test_id('prm'), 'global.write') returning permission_id",
		)

		await rows(
			`insert into test_run_entry (test_run_entry_id, test_run_id, table_name, row_key) values
				(test_id('tre'), $1, 'role', $2),
				(test_id('tre'), $1, 'workspace', $3),
				(test_id('tre'), $1, 'permission', $4),
				(test_id('tre'), $1, 'organization', $5),
				(test_id('tre'), $1, 'user', $6)`,
			[
				forgedRun.runId,
				sharedRole.role_id,
				customerWorkspace.workspace_id,
				globalPermission.permission_id,
				otherTenant.organization_id,
				otherTenant.user_id,
			],
		)

		const report = await forgedRun.cleanup()

		expect(report.tables).toEqual({
			membership: 1,
			organization: 1,
			role: 1,
			user: 1,
			workspace: 1,
		})
		await expect(
			rows(
				`select
					(select count(*) from role where role_id = $1)::int as shared_role,
					(select count(*) from membership where membership_id = $2)::int as other_membership,
					(select count(*) from workspace where workspace_id = $3)::int as customer_workspace,
					(select count(*) from permission where permission_id = $4)::int as global_permission,
					(select count(*) from organization where organization_id = $5)::int as other_organization,
					(select count(*) from "user" where user_id = $6)::int as other_user`,
				[
					sharedRole.role_id,
					otherMembership.membership_id,
					customerWorkspace.workspace_id,
					globalPermission.permission_id,
					otherTenant.organization_id,
					otherTenant.user_id,
				],
			),
		).resolves.toEqual([
			{
				customer_workspace: 1,
				global_permission: 1,
				other_membership: 1,
				other_organization: 1,
				other_user: 1,
				shared_role: 1,
			},
		])

		await rows('delete from membership where membership_id = $1', [
			otherMembership.membership_id,
		])
		await otherRun.cleanup()
	})
	it('cleans, outside prd, a row its own seed wrote in a table no tenant owns — and answers 403, not 500, to an id its column cannot hold', async () => {
		const seededRun = await audience.openRun()

		await seededRun.createTenant('seeded')

		const [permission] = await seededRun.seed<{
			permission_id: string
		}>('permission', [
			{
				key: `${seededRun.runId}.read`,
			},
		])

		await expect(
			refusalOf(
				seededRun.track([
					{
						id: 'wks_not-an-id',
						table: 'workspace',
					},
				]),
			),
		).resolves.toBe('403 testing.out_of_run_scope')
		await expect(seededRun.cleanup()).resolves.toMatchObject({
			tables: {
				permission: 1,
			},
		})
		await expect(
			rows(
				'select count(*)::int as rows from permission where permission_id = $1',
				[
					permission?.permission_id,
				],
			),
		).resolves.toEqual([
			{
				rows: 0,
			},
		])
	})
})

describe('people', () => {
	it("are the run's own addresses, in any case — never another run's, even when the ledger names them", async () => {
		const peopleRun = await audience.openRun()

		await peopleRun.createTenant('people')

		const otherRun = await audience.openRun()
		const otherTenant = await otherRun.createTenant('neighbour')
		const [shouted] = await rows(
			'insert into "user" (user_id, email) values (test_id(\'usr\'), $1) returning user_id',
			[
				`E2E+DEV-${peopleRun.runId.toUpperCase()}-SIGNED-UP@${EMAIL_DOMAIN.toUpperCase()}`,
			],
		)

		await rows(
			"insert into test_run_entry (test_run_entry_id, test_run_id, table_name, row_key) values (test_id('tre'), $1, 'user', $2)",
			[
				peopleRun.runId,
				otherTenant.user_id,
			],
		)

		const report = await peopleRun.cleanup()

		expect(report.tables.user).toBe(2)
		await expect(
			rows(
				`select
					(select count(*) from "user" where user_id = $1)::int as shouted,
					(select count(*) from "user" where user_id = $2)::int as neighbour`,
				[
					shouted.user_id,
					otherTenant.user_id,
				],
			),
		).resolves.toEqual([
			{
				neighbour: 1,
				shouted: 0,
			},
		])

		await otherRun.cleanup()
	})
})

describe('privilege', () => {
	it("seeds a row with no tenant when every person it names is the run's, and refuses one naming a stranger", async () => {
		const personRun = await audience.openRun()
		const owner = await personRun.createTenant('tenantless')
		const [stranger] = await rows(
			"insert into \"user\" (user_id, email) values (test_id('usr'), 'stranger@customer.com') returning user_id",
		)

		await expect(
			refusalOf(
				personRun.seed('session', [
					{
						organization_id: null,
						user_id: owner.user_id,
					},
				]),
			),
		).resolves.toBe('accepted')
		await expect(
			refusalOf(
				personRun.seed('session', [
					{
						organization_id: null,
						user_id: stranger.user_id,
					},
				]),
			),
		).resolves.toBe('403 testing.out_of_run_scope')
	})

	it('refuses a platform organization and a membership that would hand the run a platform role — the owner never reaches the back office', async () => {
		const privilegeRun = await audience.openRun()
		const owner = await privilegeRun.createTenant('privilege')
		const [platformRole] = await rows(
			"insert into role (role_id, organization_id, key, kind) values (test_id('rol'), null, 'platform.admin', 'platform') returning role_id",
		)
		const [memberRole] = await rows(
			"insert into role (role_id, organization_id, key, kind) values (test_id('rol'), null, 'customer.member', 'customer') returning role_id",
		)
		const [stranger] = await rows(
			"insert into \"user\" (user_id, email) values (test_id('usr'), 'someone@customer.com') returning user_id",
		)
		const membership = (role_id: string, user_id = owner.user_id) => ({
			membership_id: undefined,
			organization_id: owner.organization_id,
			role_id,
			user_id,
		})

		await expect(
			refusalOf(
				privilegeRun.seed('organization', [
					{
						kind: 'platform',
						name: `${privilegeRun.runId}-backoffice`,
					},
				]),
			),
		).resolves.toBe('403 testing.out_of_run_scope')
		await expect(
			refusalOf(
				privilegeRun.seed('membership', [
					membership(platformRole.role_id),
				]),
			),
		).resolves.toBe('403 testing.out_of_run_scope')
		await expect(
			refusalOf(
				privilegeRun.seed('role', [
					{
						key: 'smuggled',
						kind: 'platform',
						organization_id: owner.organization_id,
					},
				]),
			),
		).resolves.toBe('403 testing.out_of_run_scope')
		await expect(
			refusalOf(
				privilegeRun.seed('membership', [
					membership(memberRole.role_id, stranger.user_id),
				]),
			),
		).resolves.toBe('403 testing.out_of_run_scope')
		await expect(
			refusalOf(
				privilegeRun.seed('membership', [
					membership(memberRole.role_id),
				]),
			),
		).resolves.toBe('accepted')

		await expect(
			rows(
				`select
					(select count(*) from membership join role using (role_id) where membership.user_id = $1 and role.kind = 'platform')::int as platform_roles,
					(select count(*) from organization where kind = 'platform')::int as platform_organizations,
					(select count(*) from role where key = 'smuggled')::int as smuggled`,
				[
					owner.user_id,
				],
			),
		).resolves.toEqual([
			{
				platform_organizations: 0,
				platform_roles: 0,
				smuggled: 0,
			},
		])

		await privilegeRun.cleanup()
	})
})

describe('in prd', () => {
	let productionApplication: INestApplication
	let productionAudience: TestAudienceClient

	beforeAll(async () => {
		productionApplication = await bootApplication('prd')
		productionAudience = new TestAudienceClient({
			apiKey: API_KEY,
			apiUrl: await productionApplication.getUrl(),
		})
	})

	afterAll(async () => {
		await productionApplication?.close()
	})

	it("seeds only rows of the run's tenants: never an organization, a person, or a table no tenant owns", async () => {
		const productionRun = await productionAudience.openRun()
		const tenant = await productionRun.createTenant('production')

		for (const [table, row] of [
			[
				'organization',
				{
					name: `${productionRun.runId}-direct`,
				},
			],
			[
				'user',
				{
					email: `e2e+prd-${productionRun.runId}-direct@${EMAIL_DOMAIN}`,
				},
			],
			[
				'permission',
				{
					key: 'production.read',
				},
			],
		] as const) {
			await expect(
				refusalOf(
					productionRun.seed(table, [
						row,
					]),
				),
			).resolves.toBe('403 testing.out_of_run_scope')
		}

		await expect(
			refusalOf(
				productionRun.seed('workspace', [
					{
						name: 'smoke',
						organization_id: tenant.organization_id,
					},
				]),
			),
		).resolves.toBe('accepted')
		await expect(productionRun.cleanup()).resolves.toMatchObject({
			ledger_removed: true,
			tables: {
				organization: 1,
				user: 1,
				// the factory's before-commit workspace, and the seeded one
				workspace: 2,
			},
		})
	})
})

describe('the schema', () => {
	it('carries the run id in the ledger tables only', () => {
		const withRunColumn = Object.entries(tables)
			.filter(([, table]) => 'test_run_id' in table)
			.map(([name]) => name)

		expect(withRunColumn.sort()).toEqual([
			'test_run',
			'test_run_entry',
		])
	})
})

describe("the run's taken phones", () => {
	const tenant = useTenant(() => run, {
		label: 'taken-phone',
	})

	it('answers, when a run opens, the numbers of its range a person already holds, and the client skips them', async () => {
		// The numbers handed on this machine are marked in its temporary folder:
		// one of its own, so no other run of the machine holds the range.
		const temporary = mkdtempSync(path.join(tmpdir(), 'taken-phones-'))
		vi.stubEnv('TMPDIR', temporary)

		const opened = await audience.openRun()

		try {
			expect(opened.handle.phone_taken).toEqual([])

			// A person an aborted run left behind, holding a number of the new range.
			await client.query('update "user" set phone = $1 where user_id = $2', [
				opened.phoneAt(0),
				tenant.user_id,
			])

			await expect(
				app.get(TestTenants).takenPhonesOf(opened.runId),
			).resolves.toEqual([
				opened.phoneAt(0),
			])

			const reopened = audience.run({
				...opened.handle,
				phone_taken: await app.get(TestTenants).takenPhonesOf(opened.runId),
			})

			expect(reopened.phone()).toBe(opened.phoneAt(1))
		} finally {
			await client.query('update "user" set phone = null where user_id = $1', [
				tenant.user_id,
			])
			await opened.cleanup()
			vi.unstubAllEnvs()
			rmSync(temporary, {
				force: true,
				recursive: true,
			})
		}
	})
})

describe('the test mailbox', () => {
	const tenant = useTenant(() => run, {
		label: 'mailbox',
	})

	it("answers what the product sent to an address of the run, a number of its range or a phone of its people, and refuses anyone else's", async () => {
		const mailbox = app.get(FakeMailbox)
		const phone = '+5511900001111'
		// A sign-up's number: nobody holds it yet, it is the run's by its range.
		const rangePhone = run.phone()
		// Another run's number: two runs share a range one time in 79, so a few are tried.
		const otherRunPhone = [
			'00000000',
			'11111111',
			'22222222',
		]
			.flatMap((hex) =>
				app.get(TestTenants).phonePrefixesOf(`e2e-202001010000-${hex}`),
			)
			.map((prefix) => `${prefix}00`)
			.find((number) => !app.get(TestTenants).isRunPhone(run.runId, number))

		await client.query('update "user" set phone = $1 where user_id = $2', [
			phone,
			tenant.user_id,
		])
		mailbox.sent.push(
			{
				template: 'iam.invitation',
				to: tenant.email,
				token: 'the-link-token',
			},
			{
				code: '111111',
				template: 'iam.code',
				to: tenant.email,
			},
			{
				code: '222222',
				template: 'iam.code',
				to: phone,
			},
			{
				code: '333333',
				template: 'iam.code',
				to: 'someone@customer.com',
			},
			{
				code: '444444',
				template: 'iam.code',
				to: rangePhone,
			},
		)

		expect(run.phoneCountry).toBe('us')
		expect(rangePhone).toMatch(/^\+1[2-9]\d{2}55501\d{2}$/u)
		await expect(
			run.lastMessage(rangePhone, 'iam.code'),
		).resolves.toMatchObject({
			code: '444444',
		})
		expect(otherRunPhone).toBeDefined()
		await expect(refusalOf(run.messagesTo(otherRunPhone ?? ''))).resolves.toBe(
			'403 testing.out_of_run_scope',
		)

		await expect(
			run.lastMessage(tenant.email, 'iam.code'),
		).resolves.toMatchObject({
			code: '111111',
		})
		await expect(run.lastMessage(phone, 'iam.code')).resolves.toMatchObject({
			code: '222222',
		})
		await expect(
			run.lastMessage(tenant.email, 'iam.invitation'),
		).resolves.toMatchObject({
			token: 'the-link-token',
		})
		await expect(run.lastMessage(phone, 'iam.invitation')).resolves.toBe(
			undefined,
		)

		// Another task of the API, on the same inbox: what it keeps, this one
		// answers — the mailbox is not one process's memory.
		const otherTask = new TestInbox(
			new DirectoryTestInboxStore(INBOX_DIRECTORY),
			app.get(TestTenants),
			app.get(ClockService),
		)

		await otherTask.keepEmail(
			emailTo(
				tenant.email,
				{
					link: 'https://auth.acme.test/magic?token=t',
				},
				'iam.magic_link',
			),
		)
		await expect(
			run.lastMessage(tenant.email, 'iam.magic_link'),
		).resolves.toMatchObject({
			link: 'https://auth.acme.test/magic?token=t',
			subject: 'iam.magic_link',
			template: 'iam.magic_link',
		})
		await expect(
			refusalOf(run.messagesTo('someone@customer.com')),
		).resolves.toBe('403 testing.out_of_run_scope')
		await expect(refusalOf(run.messagesTo('+5511900002222'))).resolves.toBe(
			'403 testing.out_of_run_scope',
		)
	})

	it('hands out addresses of the run: what the product creates there is the run’s', async () => {
		const address = run.address('Ana Ribeiro')

		expect(address).toBe(`e2e+dev-${run.runId}-ana-ribeiro@${EMAIL_DOMAIN}`)

		const [person] = await run.seed<{
			user_id: string
		}>('user', [
			{
				email: address,
			},
		])

		await expect(
			run.readRow('user', person?.user_id ?? ''),
		).resolves.toMatchObject({
			email: address,
		})
	})
})

describe('the rows of a run', () => {
	const tenant = useTenant(() => run, {
		label: 'rows',
	})

	it('changes a row of the run through its repository, and refuses a change that leaves the run or touches the key', async () => {
		await expect(
			run.changeRow('user', tenant.user_id, {
				name: 'Ana Souza',
			}),
		).resolves.toMatchObject({
			name: 'Ana Souza',
		})
		await expect(
			rows('select name from "user" where user_id = $1', [
				tenant.user_id,
			]),
		).resolves.toEqual([
			{
				name: 'Ana Souza',
			},
		])
		await expect(
			refusalOf(
				run.changeRow('user', tenant.user_id, {
					email: 'someone@customer.com',
				}),
			),
		).resolves.toBe('403 testing.out_of_run_scope')
		await expect(
			refusalOf(
				run.changeRow('user', tenant.user_id, {
					user_id: 'usr_000000000000000000000000',
				}),
			),
		).resolves.toBe('403 testing.out_of_run_scope')
	})

	it("never clears a tenant's test mark: the tenant stays the cleanup's, the sweeper's and markOf's", async () => {
		for (const isTest of [
			false,
			true,
		]) {
			await expect(
				refusalOf(
					run.changeRow('organization', tenant.organization_id, {
						is_test: isTest,
						name: 'Un-marked',
					}),
				),
			).resolves.toBe('403 testing.out_of_run_scope')
		}

		await expect(
			rows(
				'select is_test, name from organization where organization_id = $1',
				[
					tenant.organization_id,
				],
			),
		).resolves.toEqual([
			{
				is_test: true,
				name: expect.not.stringMatching('Un-marked'),
			},
		])
		await expect(
			app.get(TestRunMarker).markOf(tenant.organization_id),
		).resolves.toEqual({
			e2e_run_id: run.runId,
			tenant_id: tenant.organization_id,
		})
		await expect(
			run.changeRow('organization', tenant.organization_id, {
				name: 'Renamed, still a test tenant',
			}),
		).resolves.toMatchObject({
			is_test: true,
			name: 'Renamed, still a test tenant',
		})
	})

	it("finds the run's rows and the global ones by column, and leaves out another tenant's", async () => {
		const stranger = await audience.openRun()
		const theirs = await stranger.createTenant('rows-find')
		const permissionId = 'prm_0000000000000000000000e1'

		await client.query(
			"insert into permission (permission_id, key) values ($1, 'console:role.read')",
			[
				permissionId,
			],
		)

		await expect(
			run.findRows('membership', {
				user_id: [
					tenant.user_id,
					theirs.user_id,
				],
			}),
		).resolves.toEqual([
			expect.objectContaining({
				organization_id: tenant.organization_id,
				user_id: tenant.user_id,
			}),
		])
		await expect(
			run.findRows('permission', {
				key: 'console:role.read',
			}),
		).resolves.toEqual([
			expect.objectContaining({
				permission_id: permissionId,
			}),
		])
		await expect(
			run.findRows('user', {
				user_id: theirs.user_id,
			}),
		).resolves.toEqual([])
		await expect(
			refusalOf(
				run.findRows('user', {
					password_hash: 'x',
				}),
			),
		).resolves.toBe('403 testing.out_of_run_scope')

		await stranger.cleanup()
	})

	it('refuses a row of another tenant, read, changed or removed', async () => {
		const stranger = await audience.openRun()
		const theirs = await stranger.createTenant('rows-stranger')

		for (const attempt of [
			() => run.readRow('organization', theirs.organization_id),
			() =>
				run.changeRow('organization', theirs.organization_id, {
					name: 'taken',
				}),
			() => run.removeRow('user', theirs.user_id),
		]) {
			await expect(refusalOf(attempt())).resolves.toBe(
				'403 testing.out_of_run_scope',
			)
		}

		await stranger.cleanup()
	})

	it('removes a row of the run the way the product does: soft-deleted, then gone for good at the cleanup', async () => {
		const [membership] = await rows(
			'select membership_id from membership where user_id = $1',
			[
				tenant.user_id,
			],
		)

		await run.removeRow('membership', membership.membership_id)

		await expect(
			rows(
				'select deleted_at is not null as removed from membership where membership_id = $1',
				[
					membership.membership_id,
				],
			),
		).resolves.toEqual([
			{
				removed: true,
			},
		])
	})
})

describe('the tenants the run founds', () => {
	it("takes a tenant the product created for the run's people alone, and leaves one a stranger also belongs to", async () => {
		const foundingRun = await audience.openRun()
		const [founder] = await foundingRun.seed<{
			user_id: string
		}>('user', [
			{
				email: foundingRun.address('founder'),
			},
		])
		const stranger = 'usr_0000000000000000000000aa'
		const [alone, shared] = [
			'org_0000000000000000000000b1',
			'org_0000000000000000000000b2',
		]

		for (const statement of [
			[
				`insert into "user" (user_id, email) values ($1, 'stranger@customer.com')`,
				[
					stranger,
				],
			],
			[
				`insert into organization (organization_id, name, is_test) values ($1, 'Signed up', true), ($2, 'Shared', false)`,
				[
					alone,
					shared,
				],
			],
			[
				`insert into role (role_id, organization_id, key) values ('rol_0000000000000000000000c1', $1, 'owner'), ('rol_0000000000000000000000c2', $2, 'owner')`,
				[
					alone,
					shared,
				],
			],
			[
				`insert into membership (membership_id, organization_id, user_id, role_id) values ('mbr_0000000000000000000000d1', $1, $3, 'rol_0000000000000000000000c1'), ('mbr_0000000000000000000000d2', $2, $3, 'rol_0000000000000000000000c2'), ('mbr_0000000000000000000000d3', $2, $4, 'rol_0000000000000000000000c2')`,
				[
					alone,
					shared,
					founder?.user_id,
					stranger,
				],
			],
		] as const) {
			await client.query(statement[0], [
				...statement[1],
			])
		}

		await expect(
			foundingRun.changeRow('organization', alone, {
				name: 'Renamed by the run',
			}),
		).resolves.toMatchObject({
			name: 'Renamed by the run',
		})
		await expect(
			refusalOf(
				foundingRun.changeRow('organization', shared, {
					name: 'taken',
				}),
			),
		).resolves.toBe('403 testing.out_of_run_scope')
		// Theirs alone, and real: read, never written.
		await expect(
			refusalOf(
				foundingRun.changeRow('role', 'rol_0000000000000000000000c1', {
					key: 'taken',
				}),
			),
		).resolves.toBe('403 testing.out_of_run_scope')

		// A stranger's tenant is never the run's, so the founder leaves it
		// before the cleanup takes the founder.
		await client.query(
			"delete from membership where membership_id = 'mbr_0000000000000000000000d2'",
		)
		await expect(foundingRun.cleanup()).resolves.toMatchObject({
			ledger_removed: true,
			tables: {
				membership: 1,
				organization: 1,
				role: 1,
				user: 1,
			},
		})

		await expect(
			rows(
				'select organization_id from organization where organization_id = any($1)',
				[
					[
						alone,
						shared,
					],
				],
			),
		).resolves.toEqual([
			{
				organization_id: shared,
			},
		])
	})
})

describe('a product route', () => {
	const PRODUCT_ROUTE = '/api/v1/console/sign-ups'

	async function productClient(options: { apiKey?: string; runId?: string }) {
		return new ApiClient(
			{
				apiKey: options.apiKey ?? API_KEY,
				apiUrl: (await app.getUrl()).replace(/\/+$/u, ''),
				origins: {},
				stage: 'dev',
			},
			options.runId,
		)
	}

	async function signUp(
		client: ApiClient,
		email: string,
		headers: Record<string, string> = {},
	): Promise<{
		client_ip: string | null
		is_test: boolean
		user_id: string
	}> {
		const request = client.post(PRODUCT_ROUTE)

		for (const [name, value] of Object.entries(headers)) {
			request.set(name, value)
		}

		const answered = await request.send({
			email,
		})

		expect(answered.status).toBe(201)
		// The e-mail leaves after the response: the worker runs on the flush.
		await app.get(PublisherService).flush()

		return answered.body
	}

	async function storedMarkOf(userId: string) {
		const [row] = await rows('select is_test from "user" where user_id = $1', [
			userId,
		])

		return row?.is_test
	}

	function lastHeaders() {
		return app.get(EmailOutbox).messages().at(-1)?.headers
	}

	it("writes what a request naming an open run with the stage key creates as the run's, and its email carries the run", async () => {
		const address = run.address('signed-up')
		const created = await signUp(
			await productClient({
				runId: run.runId,
			}),
			address,
		)

		expect(created.is_test).toBe(true)
		await expect(storedMarkOf(created.user_id)).resolves.toBe(true)
		expect(lastHeaders()).toMatchObject({
			[TEST_RUN_EMAIL_HEADER]: run.runId,
		})
		await expect(run.lastMessage(address, 'iam.code')).resolves.toEqual({
			code: '424242',
			from: 'no-reply@localhost',
			html: expect.stringContaining('Your code is 424242'),
			locale: 'en',
			subject: 'Code 424242',
			template: 'iam.code',
			text: expect.stringContaining('Your code is 424242'),
			to: address,
		})
	})

	it('refuses a request naming a run it does not prove — nothing of a test is written as real', async () => {
		const closed = await audience.openRun()

		await closed.cleanup()

		for (const [index, options] of [
			{
				apiKey: 'w'.repeat(40),
				runId: run.runId,
			},
			{
				apiKey: '',
				runId: run.runId,
			},
			{
				runId: closed.runId,
			},
		].entries()) {
			const email = `unproven-${index}@customer.com`
			const refused = await (await productClient(options))
				.post(PRODUCT_ROUTE)
				.send({
					email,
				})

			expect(refused.status).toBe(403)
			expect(refused.body).toMatchObject({
				code: 'testing.run_not_proven',
			})
			await expect(
				rows('select user_id from "user" where email = $1', [
					email,
				]),
			).resolves.toEqual([])
		}
	})

	it('writes what names no run as anyone’s, unmarked', async () => {
		const email = 'person@customer.com'
		const created = await signUp(await productClient({}), email)

		expect(created.is_test).toBe(false)
		await expect(storedMarkOf(created.user_id)).resolves.toBe(false)
		expect(lastHeaders()).toEqual({})
		await expect(refusalOf(run.messagesTo(email))).resolves.toBe(
			'403 testing.out_of_run_scope',
		)
		await rows('delete from "user" where user_id = $1', [
			created.user_id,
		])
	})

	it('names the run back on any path: how a suite knows the edge lets it through', async () => {
		await expect(audience.assertRunIsSeen(run.runId)).resolves.toBeUndefined()
		await expect(
			audience.assertRunIsSeen('e2e-202612211200-ffffffff'),
		).rejects.toThrow('does not see the run a request names')
	})

	it('reads the client a run simulates as the request ip — the one the use-case sees — and never a stranger’s claim', async () => {
		const simulated = testClientIp()
		const inRun = await signUp(
			await productClient({
				runId: run.runId,
			}),
			run.address('simulated-client'),
			{
				[TEST_CLIENT_IP_HEADER]: simulated,
			},
		)

		expect(inRun.client_ip).toBe(simulated)

		// Locally, with no proxy in front, the one trusted hop is the socket:
		// the last X-Forwarded-For entry is the ip — the harness's old way.
		const forwarded = await signUp(
			await productClient({
				runId: run.runId,
			}),
			run.address('forwarded-client'),
			{
				'X-Forwarded-For': '2001:db8::77',
			},
		)

		expect(forwarded.client_ip).toBe('2001:db8::77')

		// A real address in the header, or the header without a run: the ip
		// stays the connection's.
		const realAddress = await signUp(
			await productClient({
				runId: run.runId,
			}),
			run.address('real-address'),
			{
				[TEST_CLIENT_IP_HEADER]: '189.40.12.77',
			},
		)
		const stranger = await signUp(
			await productClient({}),
			'stranger@customer.com',
			{
				[TEST_CLIENT_IP_HEADER]: '2001:db8::1',
			},
		)

		expect(realAddress.client_ip).toMatch(/127\.0\.0\.1|::1$/u)
		expect(stranger.client_ip).toMatch(/127\.0\.0\.1|::1$/u)
		await rows('delete from "user" where user_id = $1', [
			stranger.user_id,
		])
	})

	it("still files mail to a run's address sent without the headers, but nothing it writes is a test row", async () => {
		const address = run.address('unmarked')
		const created = await signUp(await productClient({}), address)

		expect(created.is_test).toBe(false)
		expect(lastHeaders()).not.toHaveProperty(TEST_RUN_EMAIL_HEADER)
		await expect(run.lastMessage(address, 'iam.code')).resolves.toMatchObject({
			code: '424242',
		})
	})
})

describe('the operators of a run', () => {
	const PLATFORM = 'org_00000000000000000000f001'
	const CUSTOMER = 'org_00000000000000000000f002'
	const OPERATOR_ROLE = 'rol_00000000000000000000f003'
	const OLGA = 'usr_00000000000000000000f004'
	const OLGA_MEMBERSHIP = 'mbr_00000000000000000000f005'
	const ORGANIZATION_READ = 'prm_00000000000000000000f006'
	const USER_READ = 'prm_00000000000000000000f007'
	const PROFILE_READ = 'prm_00000000000000000000f008'

	beforeAll(async () => {
		await rows(
			"insert into organization (organization_id, name, kind) values ($1, 'The platform', 'platform'), ($2, 'Customer of the operators', 'customer')",
			[
				PLATFORM,
				CUSTOMER,
			],
		)
		await rows(
			"insert into role (role_id, organization_id, key, kind) values ($1, $2, 'operator', 'platform')",
			[
				OPERATOR_ROLE,
				PLATFORM,
			],
		)
		await rows(
			"insert into permission (permission_id, key) values ($1, 'backoffice:organization.read'), ($2, 'backoffice:user.read'), ($3, 'console:profile.read')",
			[
				ORGANIZATION_READ,
				USER_READ,
				PROFILE_READ,
			],
		)
		await rows(
			'insert into "user" (user_id, email) values ($1, \'olga@acme.com\')',
			[
				OLGA,
			],
		)
		await rows(
			'insert into membership (membership_id, organization_id, user_id, role_id) values ($1, $2, $3, $4)',
			[
				OLGA_MEMBERSHIP,
				PLATFORM,
				OLGA,
				OPERATOR_ROLE,
			],
		)
	})

	afterEach(() => {
		operatorMode.current = 'platform'
	})

	/** The platform as the product left it: the tenant, its role, and the person who is not the run's. */
	async function platformLeft() {
		return rows(
			`select
				(select count(*) from organization where organization_id = $1)::int as platform,
				(select count(*) from role where role_id = $2)::int as operator_role,
				(select count(*) from membership where membership_id = $3)::int as olga_membership,
				(select count(*) from "user" where user_id = $4)::int as olga`,
			[
				PLATFORM,
				OPERATOR_ROLE,
				OLGA_MEMBERSHIP,
				OLGA,
			],
		)
	}

	it('hands the run an operator — at its address, in the platform, is_test, the authorization completed — and the cleanup takes them and nothing of the platform', async () => {
		const operatorRun = await audience.openRun()
		const operator = await operatorRun.createOperator('operator', {
			transactionId: 'tx-1',
		})

		expect(operator).toEqual({
			email: operatorRun.address('operator'),
			organization_id: PLATFORM,
			redirect_to: 'https://backoffice.acme.test/callback?code=tx-1-completed',
			user_id: expect.any(String),
		})
		await expect(
			rows(
				`select u.is_test as person, m.is_test as membership, m.organization_id, m.role_id
				from "user" u join membership m using (user_id) where u.user_id = $1`,
				[
					operator.user_id,
				],
			),
		).resolves.toEqual([
			{
				membership: true,
				organization_id: PLATFORM,
				person: true,
				role_id: OPERATOR_ROLE,
			},
		])
		await expect(operatorRun.describe()).resolves.toMatchObject({
			rows: {
				user: 1,
			},
		})

		// The operator signs in — a session in the platform, as the product
		// writes it — and works through marked requests: a workspace in the
		// platform, a session and a workspace in a customer's tenant. One
		// workspace they wrote unmarked, and one of someone else, stay.
		await rows(
			"insert into session (session_id, user_id, organization_id, is_test) values (test_id('ses'), $1, $2, true), (test_id('ses'), $1, $3, true)",
			[
				operator.user_id,
				PLATFORM,
				CUSTOMER,
			],
		)
		await rows(
			`insert into workspace (workspace_id, organization_id, name, created_by, is_test) values
				(test_id('wks'), $2, 'operator test platform', $1, true),
				(test_id('wks'), $3, 'operator test customer', $1, true),
				(test_id('wks'), $3, 'operator unmarked', $1, false),
				(test_id('wks'), $3, 'someone else', $4, true)`,
			[
				operator.user_id,
				PLATFORM,
				CUSTOMER,
				OLGA,
			],
		)

		await expect(operatorRun.cleanup()).resolves.toMatchObject({
			ledger_removed: true,
			refused_organization_ids: [],
			tables: {
				membership: 1,
				session: 2,
				user: 1,
				workspace: 2,
			},
		})
		await expect(
			rows(
				"select name from workspace where name like 'operator%' or name = 'someone else' order by name",
			),
		).resolves.toEqual([
			{
				name: 'operator unmarked',
			},
			{
				name: 'someone else',
			},
		])
		await expect(
			rows('select count(*)::int as rows from "user" where user_id = $1', [
				operator.user_id,
			]),
		).resolves.toEqual([
			{
				rows: 0,
			},
		])
		await expect(platformLeft()).resolves.toEqual([
			{
				olga: 1,
				olga_membership: 1,
				operator_role: 1,
				platform: 1,
			},
		])
	})

	it('takes the organization an operator opened and nobody joined, with what a worker recorded in it — never one somebody else belongs to, nor an unmarked one', async () => {
		const operatorRun = await audience.openRun()
		const operator = await operatorRun.createOperator('opener')

		await rows(
			`insert into organization (organization_id, name, created_by, is_test) values
				(test_id('org'), 'opened alone', $1, true),
				(test_id('org'), 'opened joined', $1, true),
				(test_id('org'), 'opened unmarked', $1, false)`,
			[
				operator.user_id,
			],
		)
		await rows(
			`insert into membership (membership_id, user_id, organization_id, role_id)
				select test_id('mem'), $1, organization_id, $2 from organization where name = 'opened joined'`,
			[
				OLGA,
				OPERATOR_ROLE,
			],
		)
		await rows(
			`insert into workspace (workspace_id, organization_id, name)
				select test_id('wks'), organization_id, 'opened by a worker' from organization where name = 'opened alone'`,
		)

		await expect(operatorRun.cleanup()).resolves.toMatchObject({
			ledger_removed: true,
			tables: {
				organization: 1,
				workspace: 1,
			},
		})
		await expect(
			rows(
				"select name from organization where name like 'opened%' order by name",
			),
		).resolves.toEqual([
			{
				name: 'opened joined',
			},
			{
				name: 'opened unmarked',
			},
		])
		await rows(
			"delete from membership where organization_id in (select organization_id from organization where name like 'opened%')",
		)
		await rows("delete from organization where name like 'opened%'")
	})

	it('takes what a worker recorded in the platform about a person of the run, unmarked, and leaves what names someone else', async () => {
		const joiningRun = await audience.openRun()
		const operator = await joiningRun.createOperator('joined')

		// Unmarked: the worker writes outside the run, from its events.
		await rows(
			`insert into crew_member (crew_member_id, organization_id, candidate_user_id, proposed_at, nickname) values
				(test_id('crw'), $1, $2, now(), 'trail of the run'),
				(test_id('crw'), $1, $3, now(), 'trail of olga')`,
			[
				PLATFORM,
				operator.user_id,
				OLGA,
			],
		)

		await expect(joiningRun.cleanup()).resolves.toMatchObject({
			ledger_removed: true,
			tables: {
				crew_member: 1,
				user: 1,
			},
		})
		await expect(
			rows("select nickname from crew_member where nickname like 'trail%'"),
		).resolves.toEqual([
			{
				nickname: 'trail of olga',
			},
		])
		await expect(platformLeft()).resolves.toEqual([
			{
				olga: 1,
				olga_membership: 1,
				operator_role: 1,
				platform: 1,
			},
		])
		await rows("delete from crew_member where nickname = 'trail of olga'")
	})

	it("takes the platform's record of a run's tenant and what hangs from it, and leaves the platform's records of everyone else", async () => {
		const buyingRun = await audience.openRun()
		const tenant = await buyingRun.createTenant('buyer')
		const [own] = await rows(
			"insert into account (account_id, organization_id, customer_organization_id) values (test_id('acc'), $1, $2) returning account_id",
			[
				PLATFORM,
				tenant.organization_id,
			],
		)
		const [other] = await rows(
			"insert into account (account_id, organization_id, customer_organization_id) values (test_id('acc'), $1, $2) returning account_id",
			[
				PLATFORM,
				CUSTOMER,
			],
		)

		await rows(
			"insert into account_charge (account_charge_id, organization_id, account_id) values (test_id('chg'), $1, $2)",
			[
				PLATFORM,
				own.account_id,
			],
		)
		// Reviewed by the run's tenant, by a key that clears itself: it stays.
		await rows(
			"insert into account_charge (account_charge_id, organization_id, account_id, reviewed_by_organization_id) values (test_id('chg'), $1, $2, $3)",
			[
				PLATFORM,
				other.account_id,
				tenant.organization_id,
			],
		)

		await buyingRun.cleanup()

		await expect(
			rows(
				`select
					(select count(*) from organization where organization_id = $1)::int as tenant,
					(select count(*) from account where account_id = $2)::int as own_account,
					(select count(*) from account_charge where account_id = $2)::int as own_charges,
					(select count(*) from account where account_id = $3)::int as other_account,
					(select count(*) from account_charge where account_id = $3 and reviewed_by_organization_id is null)::int as other_charges`,
				[
					tenant.organization_id,
					own.account_id,
					other.account_id,
				],
			),
		).resolves.toEqual([
			{
				other_account: 1,
				other_charges: 1,
				own_account: 0,
				own_charges: 0,
				tenant: 0,
			},
		])
		await expect(platformLeft()).resolves.toEqual([
			{
				olga: 1,
				olga_membership: 1,
				operator_role: 1,
				platform: 1,
			},
		])
	})

	it.each([
		{
			case: 'in a customer tenant',
			mode: 'customer',
		},
		{
			case: 'in a platform tenant the run made',
			mode: 'own',
		},
		{
			case: "at an address that is not the run's",
			mode: 'stranger',
		},
	] as const)(
		'refuses an operator $case, and leaves nothing behind',
		async ({ mode }) => {
			const refusedRun = await audience.openRun()
			const left = () =>
				rows(
					`select
					(select count(*) from "user" where email in ($1, 'someone@customer.com'))::int as people,
					(select count(*) from organization where name = 'A platform of its own')::int as own_platforms,
					(select count(*) from membership where organization_id = $2)::int as customer_memberships`,
					[
						refusedRun.address(`refused-${mode}`),
						CUSTOMER,
					],
				)
			const before = await left()

			operatorMode.current = mode

			await expect(
				refusalOf(refusedRun.createOperator(`refused-${mode}`)),
			).resolves.toBe('403 testing.out_of_run_scope')
			await expect(left()).resolves.toEqual(before)
			expect(before).toEqual([
				expect.objectContaining({
					customer_memberships: 0,
					own_platforms: 0,
				}),
			])

			await refusedRun.cleanup()
		},
	)

	it("keeps refusing every other privileged write: the seed never hands the operator's run the platform", async () => {
		const seedingRun = await audience.openRun()
		const operator = await seedingRun.createOperator('seeding-operator')

		await expect(
			refusalOf(
				seedingRun.seed('membership', [
					{
						organization_id: PLATFORM,
						role_id: OPERATOR_ROLE,
						user_id: operator.user_id,
					},
				]),
			),
		).resolves.toBe('403 testing.out_of_run_scope')
		await expect(
			refusalOf(
				seedingRun.track([
					{
						id: PLATFORM,
						table: 'organization',
					},
				]),
			),
		).resolves.toBe('403 testing.out_of_run_scope')
		await expect(
			refusalOf(
				seedingRun.changeRow('organization', PLATFORM, {
					name: 'taken',
				}),
			),
		).resolves.toBe('403 testing.out_of_run_scope')

		await seedingRun.cleanup()
		await expect(platformLeft()).resolves.toEqual([
			{
				olga: 1,
				olga_membership: 1,
				operator_role: 1,
				platform: 1,
			},
		])
	})

	it('hands one in prd too, and answers 404 where the project offers none', async () => {
		const production = await bootApplication('prd')
		const withoutOperators = await bootApplication('dev', false)

		try {
			const productionRun = await new TestAudienceClient({
				apiKey: API_KEY,
				apiUrl: await production.getUrl(),
			}).openRun()
			const operator = await productionRun.createOperator('prd-operator')

			expect(operator.email).toBe(
				`e2e+prd-${productionRun.runId}-prd-operator@${EMAIL_DOMAIN}`,
			)
			await expect(productionRun.cleanup()).resolves.toMatchObject({
				tables: {
					membership: 1,
					user: 1,
				},
			})

			const plainRun = await new TestAudienceClient({
				apiKey: API_KEY,
				apiUrl: await withoutOperators.getUrl(),
			}).openRun()

			await expect(refusalOf(plainRun.createOperator('nobody'))).resolves.toBe(
				'404 testing.operators_not_offered',
			)
			await plainRun.cleanup()
		} finally {
			await production.close()
			await withoutOperators.close()
		}
	})

	it('sweeps the operator of a run that died, with their platform rows, and leaves the platform', async () => {
		const deadRun = await audience.openRun()
		const operator = await deadRun.createOperator('dead-operator')

		await rows('delete from test_run where test_run_id = $1', [
			deadRun.runId,
		])
		await rows(
			'update "user" set created_at = now() - interval \'3 days\' where user_id = $1',
			[
				operator.user_id,
			],
		)

		const report = await audience.sweep()

		expect(report.orphan_users).toBeGreaterThanOrEqual(1)
		expect(report.orphans_purged).toBe(true)
		await expect(
			rows('select count(*)::int as rows from membership where user_id = $1', [
				operator.user_id,
			]),
		).resolves.toEqual([
			{
				rows: 0,
			},
		])
		await expect(platformLeft()).resolves.toEqual([
			{
				olga: 1,
				olga_membership: 1,
				operator_role: 1,
				platform: 1,
			},
		])
	})

	/** The role a person holds in the platform, and what it grants, as stored. */
	async function heldRole(userId: string) {
		const [role] = await rows(
			`select r.role_id, r.kind, r.organization_id, r.created_by, r.is_test
			from membership m join role r using (role_id) where m.user_id = $1`,
			[
				userId,
			],
		)
		const grants = await rows(
			`select p.key, rp.created_by, rp.is_test
			from role_permission rp join permission p using (permission_id)
			where rp.role_id = $1 order by p.key`,
			[
				role?.role_id,
			],
		)

		return {
			grants,
			role,
		}
	}

	it('hands a narrowed operator — a platform role of their own granting only the keys, is_test, authored by them — and the cleanup takes the role and its grants with them', async () => {
		const narrowedRun = await audience.openRun()
		const operator = await narrowedRun.createOperator('narrowed', {
			keys: [
				'backoffice:user.read',
				'backoffice:organization.read',
				'backoffice:user.read',
			],
			transactionId: 'tx-narrowed',
		})

		expect(operator).toEqual({
			email: narrowedRun.address('narrowed'),
			keys: [
				'backoffice:organization.read',
				'backoffice:user.read',
			],
			organization_id: PLATFORM,
			redirect_to:
				'https://backoffice.acme.test/callback?code=tx-narrowed-completed',
			user_id: expect.any(String),
		})

		const held = await heldRole(operator.user_id)

		expect(held.role).toEqual({
			created_by: operator.user_id,
			is_test: true,
			kind: 'platform',
			organization_id: PLATFORM,
			role_id: expect.not.stringMatching(OPERATOR_ROLE),
		})
		expect(held.grants).toEqual([
			{
				created_by: operator.user_id,
				is_test: true,
				key: 'backoffice:organization.read',
			},
			{
				created_by: operator.user_id,
				is_test: true,
				key: 'backoffice:user.read',
			},
		])

		// The same label is the same person: the same keys open another session.
		await expect(
			narrowedRun.createOperator('narrowed', {
				keys: [
					'backoffice:organization.read',
					'backoffice:user.read',
				],
			}),
		).resolves.toMatchObject({
			keys: [
				'backoffice:organization.read',
				'backoffice:user.read',
			],
			user_id: operator.user_id,
		})

		// An empty list is a role that grants nothing; another label, another person.
		const empty = await narrowedRun.createOperator('nothing', {
			keys: [],
		})

		expect(empty.keys).toEqual([])
		expect(empty.user_id).not.toBe(operator.user_id)

		const emptyHeld = await heldRole(empty.user_id)

		expect(emptyHeld).toMatchObject({
			grants: [],
			role: {
				created_by: empty.user_id,
				is_test: true,
				kind: 'platform',
			},
		})

		await expect(narrowedRun.cleanup()).resolves.toMatchObject({
			ledger_removed: true,
			tables: {
				membership: 2,
				role: 2,
				role_permission: 2,
				user: 2,
			},
		})
		await expect(
			rows(
				'select count(*)::int as rows from role where role_id = $1 or role_id = $2',
				[
					held.role?.role_id,
					emptyHeld.role?.role_id,
				],
			),
		).resolves.toEqual([
			{
				rows: 0,
			},
		])
		await expect(platformLeft()).resolves.toEqual([
			{
				olga: 1,
				olga_membership: 1,
				operator_role: 1,
				platform: 1,
			},
		])
	})

	it('refuses the same label with other keys, or none: one person holds one role in the platform', async () => {
		const conflictRun = await audience.openRun()
		const operator = await conflictRun.createOperator('one-role', {
			keys: [
				'backoffice:user.read',
			],
		})
		const full = await conflictRun.createOperator('full-role')

		expect(full).not.toHaveProperty('keys')

		await expect(
			refusalOf(
				conflictRun.createOperator('one-role', {
					keys: [
						'backoffice:organization.read',
					],
				}),
			),
		).resolves.toBe('409 testing.operator_keys_conflict')
		await expect(
			refusalOf(conflictRun.createOperator('one-role')),
		).resolves.toBe('409 testing.operator_keys_conflict')
		await expect(
			refusalOf(
				conflictRun.createOperator('full-role', {
					keys: [
						'backoffice:user.read',
					],
				}),
			),
		).resolves.toBe('409 testing.operator_keys_conflict')
		// Refused, the role the person holds stays as it was.
		await expect(heldRole(operator.user_id)).resolves.toMatchObject({
			grants: [
				{
					key: 'backoffice:user.read',
				},
			],
		})

		await conflictRun.cleanup()
	})

	it.each([
		{
			case: 'a key the product does not ship',
			code: '400 testing.operator_key_unknown',
			keys: [
				'backoffice:user.delete',
			],
		},
		{
			case: 'a key of a customer audience',
			code: '400 testing.operator_key_outside_platform',
			keys: [
				'backoffice:user.read',
				'console:profile.read',
			],
		},
	])('refuses $case, and writes nothing', async ({ code, keys }) => {
		const refusedRun = await audience.openRun()

		await expect(
			refusalOf(
				refusedRun.createOperator('refused-keys', {
					keys,
				}),
			),
		).resolves.toBe(code)
		await expect(
			rows('select count(*)::int as rows from "user" where email = $1', [
				refusedRun.address('refused-keys'),
			]),
		).resolves.toEqual([
			{
				rows: 0,
			},
		])

		await refusedRun.cleanup()
	})

	it('refuses a factory that answers keys its role does not grant, and rolls it all back', async () => {
		const lyingRun = await audience.openRun()

		operatorMode.current = 'liar'

		await expect(
			refusalOf(
				lyingRun.createOperator('liar', {
					keys: [
						'backoffice:user.read',
					],
				}),
			),
		).resolves.toBe('409 testing.operator_keys_conflict')
		await expect(
			rows("select count(*)::int as rows from role where key like '%-liar'"),
		).resolves.toEqual([
			{
				rows: 0,
			},
		])

		await lyingRun.cleanup()
	})

	it('sweeps the narrowed operator of a run that died, with their role and its grants', async () => {
		const deadRun = await audience.openRun()
		const operator = await deadRun.createOperator('dead-narrowed', {
			keys: [
				'backoffice:organization.read',
			],
		})
		const { role } = await heldRole(operator.user_id)

		await rows('delete from test_run where test_run_id = $1', [
			deadRun.runId,
		])
		await rows(
			'update "user" set created_at = now() - interval \'3 days\' where user_id = $1',
			[
				operator.user_id,
			],
		)

		await expect(audience.sweep()).resolves.toMatchObject({
			orphans_purged: true,
		})
		await expect(
			rows(
				`select
				(select count(*) from role where role_id = $1)::int as role,
				(select count(*) from role_permission where role_id = $1)::int as grants`,
				[
					role?.role_id,
				],
			),
		).resolves.toEqual([
			{
				grants: 0,
				role: 0,
			},
		])
		await expect(platformLeft()).resolves.toEqual([
			{
				olga: 1,
				olga_membership: 1,
				operator_role: 1,
				platform: 1,
			},
		])
	})
})
