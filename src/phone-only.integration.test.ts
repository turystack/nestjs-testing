import {
	type INestApplication,
	Inject,
	Injectable,
	Module,
} from '@nestjs/common'
import { ContextModule } from '@turystack/nestjs-context'
import {
	DatabaseModule,
	DatabaseService,
	defineDatabaseSchema,
	InjectRepository,
} from '@turystack/nestjs-database'
import {
	createSchemaBuilder,
	materializeSchema,
} from '@turystack/nestjs-database/postgresql'
import { Server } from '@turystack/nestjs-server'
import pg from 'pg'
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from 'vitest'

import { TestAudienceModule, TestRunMarker } from '@/test-audience.module.js'
import { testAudienceTables } from '@/test-audience.schema.js'
import type {
	TestOperator,
	TestOperatorFactory,
	TestOperatorRequest,
	TestTenant,
	TestTenantFactory,
	TestTenantRequest,
} from '@/test-audience.types.js'

import {
	TestAudienceClient,
	type TestRunClient,
} from '@/e2e/test-audience.client.js'
import { testPhoneOf } from '@/support/test-run-phones.js'
import { TestTenants } from '@/tenant/test-tenants.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? ''
const API_KEY = 'k'.repeat(40)

/** A product whose accounts are a phone: its people table has no e-mail column. */
const databaseSchema = defineDatabaseSchema((schema) => ({
	membership: schema.table(
		{
			membership_id: schema.id('mbr'),
			organization_id: schema.idRef('org').notNull(),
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
		],
	),
	organization: schema.table({
		created_at: schema
			.timestamp({
				withTimezone: true,
			})
			.notNull()
			.defaultNow(),
		kind: schema.text().notNull().default('customer'),
		name: schema.text().notNull(),
		organization_id: schema.id('org'),
	}),
	user: schema.table({
		created_at: schema
			.timestamp({
				withTimezone: true,
			})
			.notNull()
			.defaultNow(),
		phone: schema.text().notNull(),
		user_id: schema.id('usr'),
	}),
	...testAudienceTables(schema),
}))

const tables = materializeSchema(databaseSchema(createSchemaBuilder()))

const DDL = `
drop table if exists test_run_entry, test_run, membership, "user", organization cascade;
create table organization (organization_id text COLLATE "C" primary key, name text not null, kind text not null default 'customer', is_test boolean not null default false, created_at timestamptz not null default now());
create table "user" (user_id text COLLATE "C" primary key, phone text not null unique, created_at timestamptz not null default now(), is_test boolean not null default false);
create table membership (membership_id text COLLATE "C" primary key, organization_id text COLLATE "C" not null references organization (organization_id) on delete restrict, user_id text COLLATE "C" not null references "user" (user_id) on delete restrict, is_test boolean not null default false);
create table test_run (test_run_id text primary key, created_at timestamptz not null default now(), last_activity_at timestamptz not null default now(), is_test boolean not null default false);
create table test_run_entry (test_run_entry_id text COLLATE "C" primary key, test_run_id text not null references test_run (test_run_id) on delete cascade, table_name text not null, row_key text not null, source text not null default 'track', created_at timestamptz not null default now(), is_test boolean not null default false, unique (test_run_id, table_name, row_key));
`

type RowRepository = {
	insert(row: Record<string, unknown>): Promise<Record<string, string>>
}

/** The product's sign-up: a person, their organization, and the membership between them. */
@Injectable()
class PhoneTestTenantFactory implements TestTenantFactory {
	constructor(
		@InjectRepository('organization' as never)
		private readonly organizationRepository: RowRepository,
		@InjectRepository('user' as never)
		private readonly userRepository: RowRepository,
		@InjectRepository('membership' as never)
		private readonly membershipRepository: RowRepository,
	) {}

	async create(request: TestTenantRequest): Promise<TestTenant> {
		const organization = await this.organizationRepository.insert({
			name: request.name,
		})
		const user = await this.userRepository.insert({
			phone: request.phone,
		})

		await this.membershipRepository.insert({
			organization_id: organization.organization_id,
			user_id: user.user_id,
		})

		return {
			email: request.email,
			organization_id: String(organization.organization_id),
			phone: request.phone,
			user_id: String(user.user_id),
		}
	}
}

/** What the operator factory hands: the person asked for, or somebody else's number. */
const operatorMode = {
	isStranger: false,
}

@Injectable()
class PhoneTestOperatorFactory implements TestOperatorFactory {
	constructor(
		@InjectRepository('user' as never)
		private readonly userRepository: RowRepository,
		@Inject(DatabaseService)
		private readonly databaseService: DatabaseService,
	) {}

	async create(request: TestOperatorRequest): Promise<TestOperator> {
		const user = await this.userRepository.insert({
			phone: operatorMode.isStranger ? '+5511900001111' : request.phone,
		})
		const [platform] = await (
			this.databaseService.raw as unknown as {
				select(): {
					from(table: unknown): Promise<
						{
							kind: string
							organization_id: string
						}[]
					>
				}
			}
		)
			.select()
			.from(tables.organization)
			.then((organizations) =>
				organizations.filter(({ kind }) => kind === 'platform'),
			)

		return {
			email: request.email,
			organization_id: String(platform?.organization_id),
			phone: request.phone,
			user_id: String(user.user_id),
		}
	}
}

@Module({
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
					membership: {},
					organization: {},
					user: {},
				},
			},
		),
		TestAudienceModule.register({
			apiKey: API_KEY,
			emailDomain: 'e2e.acme.test',
			operatorFactory: PhoneTestOperatorFactory,
			stage: 'dev',
			tables,
			tenantFactory: PhoneTestTenantFactory,
		}),
	],
})
class AppModule {}

let app: INestApplication
let client: pg.Client
let audience: TestAudienceClient
let run: TestRunClient

async function rows(query: string, values: unknown[] = []) {
	return (await client.query(query, values)).rows
}

/** A sign-up through a screen: no factory records it, only the number and the test mark tell. */
async function signUp(phone: string, isTest = true) {
	const id = phone.slice(-10)

	await rows(
		'insert into "user" (user_id, phone, is_test) values ($1, $2, $3)',
		[
			`usr_${id}`,
			phone,
			isTest,
		],
	)
	await rows(
		'insert into organization (organization_id, name, is_test) values ($1, $2, $3)',
		[
			`org_${id}`,
			`Founded by ${phone}`,
			isTest,
		],
	)
	await rows(
		'insert into membership (membership_id, organization_id, user_id, is_test) values ($1, $2, $3, $4)',
		[
			`mbr_${id}`,
			`org_${id}`,
			`usr_${id}`,
			isTest,
		],
	)

	return {
		organization_id: `org_${id}`,
		user_id: `usr_${id}`,
	}
}

async function peopleLeft() {
	return (await rows('select user_id from "user" order by user_id')).map(
		(person) => person.user_id,
	)
}

async function customersLeft() {
	return (
		await rows(
			"select organization_id from organization where kind = 'customer' order by organization_id",
		)
	).map((organization) => organization.organization_id)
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
	await rows(
		"insert into organization (organization_id, name, kind) values ('org_platform', 'The platform', 'platform')",
	)
	app = await Server.create(AppModule, {
		description: 'test audience',
		port: 0,
		title: 'test audience',
	})
	audience = new TestAudienceClient({
		apiKey: API_KEY,
		apiUrl: await app.getUrl(),
	})
})

afterAll(async () => {
	await app?.close()
	await client?.end()
})

beforeEach(async () => {
	run = await audience.openRun()
})

afterEach(async () => {
	operatorMode.isStranger = false
	await run.cleanup()
	await rows('delete from test_run')
	await rows('delete from membership')
	await rows('delete from "user"')
	await rows("delete from organization where kind = 'customer'")
})

describe('a run whose people have only a phone', () => {
	it('gives the factory a phone, and removes the person and their organization', async () => {
		const tenant = await run.createTenant('owner')

		expect(tenant.phone).toBe(testPhoneOf(tenant.email))
		await expect(run.createTenant('another')).resolves.not.toMatchObject({
			phone: tenant.phone,
		})
		await expect(run.cleanup()).resolves.toMatchObject({
			ledger_removed: true,
			tables: {
				membership: 2,
				organization: 2,
				user: 2,
			},
		})
		await expect(peopleLeft()).resolves.toEqual([])
		await expect(customersLeft()).resolves.toEqual([])
	})

	it('removes who signed up at a number of the run, with the organization they founded, and nobody else', async () => {
		const otherRun = await audience.openRun()
		const ours = await signUp(run.phoneAt(0))
		const others = await signUp(otherRun.phoneAt(0))
		const real = await signUp('+5511988887777', false)
		const realAtTheRange = await signUp(run.phoneAt(1), false)

		await expect(
			app.get(TestRunMarker).markOf(ours.organization_id),
		).resolves.toEqual({
			e2e_run_id: run.runId,
			tenant_id: ours.organization_id,
		})
		await run.cleanup()
		await expect(peopleLeft()).resolves.toEqual(
			[
				others.user_id,
				real.user_id,
				realAtTheRange.user_id,
			].sort(),
		)
		await expect(customersLeft()).resolves.toEqual(
			[
				others.organization_id,
				real.organization_id,
				realAtTheRange.organization_id,
			].sort(),
		)
		await otherRun.cleanup()
		await expect(peopleLeft()).resolves.not.toContain(others.user_id)
	})

	it('leaves to the last of two runs on one range whoever signed up at it', async () => {
		const testTenants = app.get(TestTenants)
		const [prefix] = testTenants.phonePrefixesOf(run.runId)
		const twinId = Array.from(
			{
				length: 1000,
			},
			(_, index) => `e2e-202612260000-${index.toString(16).padStart(8, '0')}`,
		).find(
			(candidate) => testTenants.phonePrefixesOf(candidate)[0] === prefix,
		) as string

		await rows('insert into test_run (test_run_id) values ($1)', [
			twinId,
		])

		const person = await signUp(run.phoneAt(0))

		await run.cleanup()
		await expect(peopleLeft()).resolves.toEqual([
			person.user_id,
		])
		await audience
			.run({
				address_domain: 'e2e.acme.test',
				address_prefix: `e2e+dev-${twinId}-`,
				run_id: twinId,
			})
			.cleanup()
		await expect(peopleLeft()).resolves.toEqual([])
		await expect(customersLeft()).resolves.toEqual([])
	})

	it('opens each run on a range of its own', async () => {
		const runs = [
			run,
		]

		for (let opened = 0; opened < 12; opened += 1) {
			runs.push(await audience.openRun())
		}

		expect(new Set(runs.map((opened) => opened.phoneAt(0))).size).toBe(13)
	})

	it('hands the run an operator by phone, removed with it, and refuses a stranger', async () => {
		const operator = await run.createOperator('operator')

		expect(operator.phone).toBe(testPhoneOf(operator.email))
		operatorMode.isStranger = true
		await expect(run.createOperator('stranger')).rejects.toMatchObject({
			body: {
				code: 'testing.out_of_run_scope',
			},
			status: 403,
		})
		await run.cleanup()
		await expect(peopleLeft()).resolves.toEqual([])
	})

	it('sweeps who a run that no longer exists left behind, and nobody of a living one', async () => {
		const abandoned = await audience.openRun()
		const left = await signUp(abandoned.phoneAt(0))
		const living = await signUp(run.phoneAt(0))
		const real = await signUp('+5511988887777', false)

		await rows('delete from test_run where test_run_id = $1', [
			abandoned.runId,
		])
		await rows(
			`update "user" set created_at = now() - interval '3 days' where user_id = any($1)`,
			[
				[
					left.user_id,
					living.user_id,
					real.user_id,
				],
			],
		)
		await expect(audience.sweep()).resolves.toMatchObject({
			orphan_users: 1,
			orphans_purged: true,
		})
		await expect(peopleLeft()).resolves.toEqual(
			[
				living.user_id,
				real.user_id,
			].sort(),
		)
	})
})
