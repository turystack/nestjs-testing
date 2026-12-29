import { createHash } from 'node:crypto'

import { Inject, Injectable } from '@nestjs/common'
import { DatabaseService, Transactional } from '@turystack/nestjs-database'
import {
	and,
	eq,
	inArray,
	isNotNull,
	isNull,
	like,
	lt,
	notInArray,
	or,
	type SQL,
	sql,
} from 'drizzle-orm'
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core'

import {
	TEST_AUDIENCE_OPTIONS,
	TEST_RUN_ID_PATTERN,
	TEST_TENANT_FACTORY,
} from '@/test-audience.constants.js'
import {
	TestFrozenScenarioException,
	TestOutOfRunScopeException,
} from '@/test-audience.exceptions.js'
import type {
	ResolvedTestAudienceOptions,
	TestPerson,
	TestRunMark,
	TestTenant,
	TestTenantFactory,
	TestTenantRequest,
} from '@/test-audience.types.js'

import { runInTestRun } from '@/context/test-run-context.js'
import { type TestRun, TestRunLedger } from '@/ledger/test-run-ledger.js'
import { testLocalPart } from '@/support/test-address.js'
import {
	columnOf,
	escapeLikePattern,
	primaryKeyOf,
	requiredColumnOf,
	type TestDatabase,
} from '@/support/test-audience.tables.js'
import {
	isTestPhone,
	isTestPhoneOf,
	TEST_PHONE_RANGES,
	testPhoneOf,
	testPhonePrefixesOfRange,
} from '@/support/test-run-phones.js'

const LABEL_LENGTH = 40

/** `e2e-` + 12 digits + `-` + 8 hex: every run id has this length. */
const RUN_ID_LENGTH = 25

/**
 * A label safe in a slug, a name and an address: lowercase letters, digits and
 * single dashes. A test file's name loses its test suffixes: `member.e2e.test.ts` reads `member`.
 */
export function tenantLabel(label: string): string {
	const cleaned = label
		.toLowerCase()
		.replace(
			/(?:\.smoke)?(?:\.e2e|\.integration)?(?:\.test)?\.[cm]?[jt]sx?$/u,
			'',
		)
		.replace(/[^a-z0-9]+/gu, '-')
		.replace(/^-+|-+$/gu, '')
		.slice(0, LABEL_LENGTH)
		.replace(/-+$/u, '')

	return cleaned === '' ? 'tenant' : cleaned
}

/**
 * The test tenants: their creation, their mark, and the checks that keep the
 * audience inside the run.
 */
@Injectable()
export class TestTenants {
	constructor(
		@Inject(TEST_AUDIENCE_OPTIONS)
		private readonly options: ResolvedTestAudienceOptions,
		@Inject(DatabaseService)
		private readonly databaseService: DatabaseService,
		@Inject(TestRunLedger)
		private readonly testRunLedger: TestRunLedger,
		@Inject(TEST_TENANT_FACTORY)
		private readonly testTenantFactory: TestTenantFactory,
	) {}

	private get database(): TestDatabase {
		return this.databaseService.raw as unknown as TestDatabase
	}

	/** The name of the tenant table: `organization`, or what the model says. */
	get tenantTable(): string {
		return this.options.model.tenantTable
	}

	/** The name of the people table: `user`, or what the model says. */
	get userTable(): string {
		return this.options.model.userTable
	}

	private get tenantPgTable(): PgTable {
		return this.options.tables[this.options.model.tenantTable] as PgTable
	}

	private get userPgTable(): PgTable {
		return this.options.tables[this.options.model.userTable] as PgTable
	}

	private tenantColumn(name: string) {
		return requiredColumnOf(
			this.options.tables,
			this.options.model.tenantTable,
			name,
		)
	}

	private userColumn(name: string) {
		return requiredColumnOf(
			this.options.tables,
			this.options.model.userTable,
			name,
		)
	}

	private get tenantKey(): string {
		return primaryKeyOf(this.tenantPgTable) ?? this.options.model.tenantColumn
	}

	private get userKey(): string {
		return primaryKeyOf(this.userPgTable) ?? this.options.model.userColumn
	}

	/** The domain every run's address lives under, as addresses are compared: lowercase. */
	get emailDomain(): string {
		return this.options.emailDomain.toLowerCase()
	}

	/** Where a person's address is, or undefined where an account has none. */
	private get emailColumn(): PgColumn | undefined {
		const { userEmailColumn } = this.options.model

		return userEmailColumn ? this.userColumn(userEmailColumn) : undefined
	}

	/**
	 * Opens a run on a phone range no other run holds, while there is one: by
	 * its phone alone, a person is of the one run whose range has the number.
	 */
	async openRun(): Promise<TestRun> {
		const heldPrefixes = new Set(
			(await this.testRunLedger.runIds()).map(
				(runId) => this.phonePrefixesOf(runId)[0],
			),
		)

		return this.testRunLedger.open(
			(runId) => !heldPrefixes.has(this.phonePrefixesOf(runId)[0]),
		)
	}

	/** What every address of the run starts with: `e2e+<stage>-<run_id>-`. */
	addressPrefixOf(runId: string): string {
		return `e2e+${this.options.stage}-${runId}-`
	}

	/** An address of the run: `e2e+<stage>-<run_id>-<label>@<domain>`. */
	addressOf(runId: string, label: string): string {
		return `${testLocalPart(this.addressPrefixOf(runId), tenantLabel(label))}@${this.emailDomain}`
	}

	/**
	 * The run an address belongs to — `e2e+<stage>-<run_id>-<label>@<domain>`
	 * of this stage, in any case — or undefined for any other address.
	 */
	runOfAddress(email: string): string | undefined {
		const address = email.toLowerCase()
		const prefix = `e2e+${this.options.stage}-`
		const suffix = `@${this.emailDomain}`

		if (!address.startsWith(prefix) || !address.endsWith(suffix)) {
			return undefined
		}

		const local = address.slice(prefix.length, -suffix.length)
		const runId = local.slice(0, RUN_ID_LENGTH)
		const label = local.slice(RUN_ID_LENGTH + 1)
		const separated = local.charAt(RUN_ID_LENGTH) === '-'

		if (
			!TEST_RUN_ID_PATTERN.test(runId) ||
			!separated ||
			label === '' ||
			label.includes('@')
		) {
			return undefined
		}

		return runId
	}

	/** Whether an address is one of the run's own. */
	isRunAddress(runId: string, email: string): boolean {
		return this.runOfAddress(email) === runId
	}

	/**
	 * The run's phone range, as prefixes — each followed by two digits makes
	 * a number of it: forty area codes of the NANP fiction block
	 * (`+1 <area> 555-01XX`, see `test-run-phones`), chosen from the stage
	 * and the run id, the same every time it is asked.
	 */
	phonePrefixesOf(runId: string): string[] {
		const digest = createHash('sha256')
			.update(`${this.options.stage}:${runId}`)
			.digest()

		return testPhonePrefixesOfRange(digest.readUInt32BE(0) % TEST_PHONE_RANGES)
	}

	/** Whether a phone, written any way, is a number of the run's range. */
	isRunPhone(runId: string, phone: string): boolean {
		return isTestPhoneOf(this.phonePrefixesOf(runId), phone)
	}

	/**
	 * The numbers of the run's range a person already holds, E.164. The range
	 * comes from the run id, and a few runs share each one: a person an
	 * aborted run left behind still holds the number it took, and the product
	 * keeps a phone for one account only. The client skips these when it
	 * hands a number (`phone()`).
	 */
	async takenPhonesOf(runId: string): Promise<string[]> {
		const userTable = this.userPgTable
		const phone = columnOf(userTable, this.options.model.userPhoneColumn)

		if (!phone) {
			return []
		}

		const prefixes = this.phonePrefixesOf(runId)
		const rows = (await this.database
			.selectDistinct({
				phone,
			})
			.from(userTable)
			.where(
				or(
					...prefixes.map((prefix) =>
						like(phone, `${escapeLikePattern(prefix)}%`),
					),
				),
			)) as {
			phone: string | null
		}[]

		return rows
			.map((row) => row.phone)
			.filter(
				(value): value is string =>
					value !== null && isTestPhoneOf(prefixes, value),
			)
			.sort()
	}

	/**
	 * Creates a tenant through the project's factory, inside the run — every
	 * row the factory's repositories insert is `is_test`, stamped by
	 * `nestjs-database`, never written here — and records it, tenant and
	 * owner, in the run's ledger, in one transaction. A tenant the factory
	 * wrote around the repositories (unmarked) fails the call and rolls back:
	 * a tenant is never left unmarked or unrecorded.
	 */
	create(
		runId: string,
		label: string,
		options: Pick<TestTenantRequest, 'attributes' | 'transaction_id'> = {},
	): Promise<TestPerson | TestTenant> {
		// The run wraps the transaction, not the other way round: the hooks a
		// use-case queues for the commit run inside it too.
		return runInTestRun(runId, () => this.createInRun(runId, label, options))
	}

	@Transactional()
	private async createInRun(
		runId: string,
		label: string,
		options: Pick<TestTenantRequest, 'attributes' | 'transaction_id'>,
	): Promise<TestPerson | TestTenant> {
		this.assertRunContacts(runId, options.attributes)

		const name = `${runId}-${tenantLabel(label)}`
		const email = this.addressOf(runId, label)
		const tenant = await this.testTenantFactory.create({
			email,
			name,
			phone: testPhoneOf(email),
			slug: name,
			...(options.attributes === undefined
				? {}
				: {
						attributes: options.attributes,
					}),
			...(options.transaction_id === undefined
				? {}
				: {
						transaction_id: options.transaction_id,
					}),
		})
		const organizationId = tenant.organization_id

		if (organizationId !== undefined) {
			await this.assertTheRunsOwn(runId, organizationId)
		}

		await this.testRunLedger.record(
			runId,
			[
				...(organizationId === undefined
					? []
					: [
							{
								id: organizationId,
								table: this.options.model.tenantTable,
							},
						]),
				{
					id: tenant.user_id,
					table: this.options.model.userTable,
				},
			],
			'tenant',
		)

		return tenant
	}

	/**
	 * The organization a factory answered is marked as test, not frozen, and
	 * either new (founded by this call: its one member is the new person) or
	 * this run's — recorded by it, or founded by its own people through the
	 * product. Anything else rolls the call back: a factory never reaches a
	 * customer's organization, another run's, or a shared scenario.
	 */
	private async assertTheRunsOwn(
		runId: string,
		organizationId: string,
	): Promise<void> {
		const { model } = this.options
		const [marked] = await this.markedAsTest([
			organizationId,
		])

		if (!marked) {
			throw new Error(
				`[TestAudience] the tenant factory created ${model.tenantTable} ${organizationId} without the test mark: it must insert through the repositories, which stamp ${model.testMarkerColumn} inside the run`,
			)
		}

		const owner = await this.testRunLedger.runRecording(
			model.tenantTable,
			organizationId,
		)
		const frozen = await this.testRunLedger.frozenOf(runId, model.tenantTable, [
			organizationId,
		])

		if (frozen.length > 0) {
			throw new TestFrozenScenarioException()
		}

		// A tenant the run founded through the product (a sign-up of its own) is
		// in no ledger as a tenant: it is the run's when only its people hold it.
		const foundedByTheRun =
			owner === undefined &&
			(await this.foundedBy(await this.usersOfRun(runId))).includes(
				organizationId,
			)
		const isNew =
			owner === undefined && !(await this.isHeldByAnyone(organizationId))

		if (owner === runId || foundedByTheRun || isNew) {
			return
		}

		throw new Error(
			`[TestAudience] the tenant factory answered ${model.tenantTable} ${organizationId}, which is not this run's: a tenant joins only an organization of its own run`,
		)
	}

	/**
	 * Whether anybody but the person the factory just joined holds the
	 * organization: one only its new owner holds was founded by this call.
	 */
	private async isHeldByAnyone(organizationId: string): Promise<boolean> {
		const { model } = this.options
		const memberTable = this.options.tables[model.memberTable]
		const tenant = memberTable
			? columnOf(memberTable, model.tenantColumn)
			: undefined

		if (!memberTable || !tenant) {
			return false
		}

		const rows = (await this.database
			.select({
				id: tenant,
			})
			.from(memberTable)
			.where(eq(tenant, organizationId))) as {
			id: string
		}[]

		return rows.length > 1
	}

	/**
	 * What a test asks the factory to write as a contact is the run's: an
	 * address of the run (or none), a number of its phone range. A person of
	 * the run never holds a real person's address or phone.
	 */
	private assertRunContacts(
		runId: string,
		attributes: Record<string, unknown> | undefined,
	): void {
		if (attributes === undefined) {
			return
		}

		const { email, phone } = attributes
		const emailOfTheRun =
			email === undefined ||
			email === null ||
			(typeof email === 'string' && this.isRunAddress(runId, email))
		const phoneOfTheRun =
			phone === undefined ||
			(typeof phone === 'string' && this.isRunPhone(runId, phone))

		if (!emailOfTheRun || !phoneOfTheRun) {
			throw new TestOutOfRunScopeException()
		}
	}

	/** Of the given tenants, the ones marked as test. */
	async markedAsTest(organizationIds: string[]): Promise<string[]> {
		if (organizationIds.length === 0) {
			return []
		}

		const key = this.tenantColumn(this.tenantKey)
		const rows = (await this.database
			.select({
				id: key,
			})
			.from(this.tenantPgTable)
			.where(
				and(
					inArray(key, organizationIds),
					eq(this.tenantColumn(this.options.model.testMarkerColumn), true),
				),
			)) as {
			id: string
		}[]

		return rows.map((row) => String(row.id))
	}

	/**
	 * The people of a run: every person at one of the run's addresses, in any
	 * case — whoever created them, the tenant factory or the product —, the
	 * ones the audience recorded for it, and the test people with no address
	 * at a number of its phone range.
	 */
	async usersOfRun(runId: string): Promise<string[]> {
		const addressed = await this.usersAtRunAddresses(
			this.addressPrefixOf(runId),
		)

		return [
			...new Set([
				...addressed
					.filter((user) => user.runId === runId)
					.map((user) => user.id),
				...(await this.testRunLedger.peopleOf(runId)),
				...(await this.usersAtRunPhones(runId)),
			]),
		]
	}

	/**
	 * Whether a person was written with no address, as a test one, at this
	 * phone: how an operator without an address proves to be who was asked for.
	 */
	async isTestPersonAt(userId: string, phone: string): Promise<boolean> {
		const people = await this.testPeopleWithoutAddress(
			eq(this.userColumn(this.userKey), userId),
		)

		return people.some((person) => person.phone === phone)
	}

	/**
	 * The test people with no address who belong to one of these tenants:
	 * whoever signed up by phone alone, through a screen, on an invitation of
	 * the run. No address names their run, so the tenant does.
	 */
	async membersWithoutAddressOf(organizationIds: string[]): Promise<string[]> {
		const { model, tables } = this.options
		const memberTable = tables[model.memberTable]
		const tenant = memberTable
			? columnOf(memberTable, model.tenantColumn)
			: undefined
		const person = memberTable
			? columnOf(memberTable, model.userColumn)
			: undefined
		const mark = columnOf(this.userPgTable, model.testMarkerColumn)

		if (
			!memberTable ||
			!tenant ||
			!person ||
			!mark ||
			organizationIds.length === 0
		) {
			return []
		}

		const key = this.userColumn(this.userKey)
		const rows = (await this.database
			.selectDistinct({
				id: key,
			})
			.from(this.userPgTable)
			.innerJoin(memberTable, eq(person, key))
			.where(
				and(
					inArray(tenant, organizationIds),
					eq(mark, true),
					this.withoutAddress(),
				),
			)) as {
			id: string
		}[]

		return rows.map((row) => String(row.id))
	}

	/**
	 * Whether the product may have sent a message to `to` for the run: an
	 * address of the run, a number of its phone range — what a sign-up or a
	 * phone change proves before anybody holds it — or the phone of one of
	 * its people.
	 */
	async isRunContact(runId: string, to: string): Promise<boolean> {
		if (this.isRunAddress(runId, to) || this.isRunPhone(runId, to)) {
			return true
		}

		const { model } = this.options
		const people = await this.usersOfRun(runId)
		const userTable = this.userPgTable
		const phone = columnOf(userTable, model.userPhoneColumn)

		if (!phone || people.length === 0) {
			return false
		}

		const rows = (await this.database
			.select({
				id: this.userColumn(this.userKey),
			})
			.from(userTable)
			.where(
				and(inArray(this.userColumn(this.userKey), people), eq(phone, to)),
			)) as {
			id: string
		}[]

		return rows.length > 0
	}

	/**
	 * The tenants the product created for these people and nobody else: every
	 * row of the member table naming the tenant names one of them, and the
	 * tenant is of a kind a run may found. A sign-up at a run's address
	 * creates one — it is the run's, and goes with its people. So is a test
	 * tenant one of them opened that nobody joined yet: an organization an
	 * operator created, whose first owner never accepted the invitation.
	 */
	async foundedBy(userIds: string[]): Promise<string[]> {
		const { model } = this.options
		const memberTable = this.options.tables[model.memberTable]

		if (!memberTable || userIds.length === 0) {
			return []
		}

		const tenant = columnOf(memberTable, model.tenantColumn)
		const person = columnOf(memberTable, model.userColumn)

		if (!tenant || !person) {
			return []
		}

		const joined = (await this.database
			.selectDistinct({
				id: tenant,
			})
			.from(memberTable)
			.where(inArray(person, userIds))) as {
			id: string | null
		}[]
		const candidates = [
			...new Set([
				...joined
					.map((row) => row.id)
					.filter((id) => id !== null)
					.map(String),
				...(await this.openedBy(userIds)),
			]),
		]

		if (candidates.length === 0) {
			return []
		}

		const shared = new Set(
			(
				(await this.database
					.selectDistinct({
						id: tenant,
					})
					.from(memberTable)
					.where(
						and(inArray(tenant, candidates), notInArray(person, userIds)),
					)) as {
					id: string
				}[]
			).map((row) => String(row.id)),
		)
		const alone = candidates.filter((id) => !shared.has(id))
		const kind = columnOf(this.tenantPgTable, model.kindColumn)

		if (alone.length === 0) {
			return []
		}

		const rows = (await this.database
			.select({
				id: this.tenantColumn(this.tenantKey),
				...(kind
					? {
							kind,
						}
					: {}),
			})
			.from(this.tenantPgTable)
			.where(inArray(this.tenantColumn(this.tenantKey), alone))) as {
			id: string
			kind?: string
		}[]

		return rows
			.filter(
				(row) => !kind || model.foundedTenantKinds.includes(String(row.kind)),
			)
			.map((row) => String(row.id))
	}

	/** The test tenants these people created, whoever belongs to them. */
	private async openedBy(userIds: string[]): Promise<string[]> {
		const { model } = this.options
		const createdBy = columnOf(this.tenantPgTable, model.createdByColumn)
		const mark = columnOf(this.tenantPgTable, model.testMarkerColumn)

		if (!createdBy || !mark) {
			return []
		}

		const rows = (await this.database
			.select({
				id: this.tenantColumn(this.tenantKey),
			})
			.from(this.tenantPgTable)
			.where(and(eq(mark, true), inArray(createdBy, userIds)))) as {
			id: string
		}[]

		return rows.map((row) => String(row.id))
	}

	/**
	 * People at the address of a run that no longer exists, created before the
	 * cut: what a run that died without its ledger left behind.
	 */
	async orphanUsersCreatedBefore(cut: Date): Promise<string[]> {
		const users = await this.usersAtRunAddresses(
			`e2e+${this.options.stage}-e2e-`,
			lt(this.userColumn(this.options.model.userCreatedAtColumn), cut),
		)
		const living = new Set(
			await this.testRunLedger.existing([
				...new Set(users.map((user) => user.runId)),
			]),
		)

		return [
			...users.filter((user) => !living.has(user.runId)).map((user) => user.id),
			...(await this.orphanPhoneUsersCreatedBefore(cut)),
		]
	}

	/** The same, of people with a test phone and no address: no run left holds the number or records them. */
	private async orphanPhoneUsersCreatedBefore(cut: Date): Promise<string[]> {
		const people = await this.testPeopleWithoutAddress(
			lt(this.userColumn(this.options.model.userCreatedAtColumn), cut),
		)
		const candidates = people.filter(({ phone }) => isTestPhone(phone))

		if (candidates.length === 0) {
			return []
		}

		const runIds = await this.testRunLedger.runIds()
		const recordedIds = new Set(
			await this.testRunLedger.recordedIn(this.options.model.userTable),
		)

		return candidates
			.filter(
				({ id, phone }) =>
					!recordedIds.has(id) &&
					!runIds.some((runId) => this.isRunPhone(runId, phone)),
			)
			.map(({ id }) => id)
	}

	/** The condition of a person with no address; none where no account has one. */
	private withoutAddress(): SQL | undefined {
		return this.emailColumn ? isNull(this.emailColumn) : undefined
	}

	/** The test people with a phone and no address, under the condition. */
	private async testPeopleWithoutAddress(condition: SQL): Promise<
		{
			id: string
			phone: string
		}[]
	> {
		const { model } = this.options
		const phone = columnOf(this.userPgTable, model.userPhoneColumn)
		const mark = columnOf(this.userPgTable, model.testMarkerColumn)

		if (!phone || !mark) {
			return []
		}

		const rows = (await this.database
			.select({
				id: this.userColumn(this.userKey),
				phone,
			})
			.from(this.userPgTable)
			.where(
				and(eq(mark, true), isNotNull(phone), this.withoutAddress(), condition),
			)) as {
			id: string
			phone: string
		}[]

		return rows.map((row) => ({
			id: String(row.id),
			phone: row.phone,
		}))
	}

	/** The test people with no address at a number of the run's range, unless another run holds the same range. */
	private async usersAtRunPhones(runId: string): Promise<string[]> {
		const phone = columnOf(this.userPgTable, this.options.model.userPhoneColumn)

		if (!phone) {
			return []
		}

		const people = await this.testPeopleWithoutAddress(
			or(
				...this.phonePrefixesOf(runId).map((prefix) =>
					like(phone, `${escapeLikePattern(prefix)}%`),
				),
			) as SQL,
		)

		if (people.length === 0) {
			return []
		}

		const runIds = await this.testRunLedger.runIds()

		return people
			.filter((person) => this.runOfPhone(person.phone, runIds) === runId)
			.map((person) => person.id)
	}

	/** The one run, of these, whose range has the number; undefined when none does, or more than one. */
	private runOfPhone(
		phone: string,
		runIds: readonly string[],
	): string | undefined {
		const [runId, ...others] = runIds.filter((candidate) =>
			this.isRunPhone(candidate, phone),
		)

		return others.length === 0 ? runId : undefined
	}

	/**
	 * People whose address starts with the prefix, compared lowercase, with
	 * the run each address names. The pattern only narrows the read —
	 * `%` and `_` of the prefix and the domain are literal — and
	 * `runOfAddress` decides.
	 */
	private async usersAtRunAddresses(
		prefix: string,
		condition?: SQL,
	): Promise<
		{
			id: string
			runId: string
		}[]
	> {
		const key = this.userColumn(this.userKey)
		const email = this.emailColumn

		if (!email) {
			return []
		}

		const pattern = `${escapeLikePattern(prefix)}%@${escapeLikePattern(this.emailDomain)}`
		const atAddress = sql`lower(${email}) like ${pattern} escape '\\'`
		const rows = (await this.database
			.select({
				email,
				id: key,
			})
			.from(this.userPgTable)
			.where(condition ? and(atAddress, condition) : atAddress)) as {
			email: string
			id: string
		}[]

		return rows.flatMap((row) => {
			const runId = this.runOfAddress(row.email)

			return runId
				? [
						{
							id: String(row.id),
							runId,
						},
					]
				: []
		})
	}

	/**
	 * The run a test tenant no ledger names belongs to: the one run all its
	 * members' addresses, or the phones of the ones with none, name — a tenant a run's person founded through the
	 * product (a sign-up inside the run). Undefined when its members name no
	 * run, or more than one.
	 */
	private async runOfFounders(
		organizationId: string,
	): Promise<string | undefined> {
		const { model } = this.options
		const memberTable = this.options.tables[model.memberTable]
		const tenant = memberTable
			? columnOf(memberTable, model.tenantColumn)
			: undefined
		const person = memberTable
			? columnOf(memberTable, model.userColumn)
			: undefined

		if (!memberTable || !tenant || !person) {
			return undefined
		}

		const members = (
			(await this.database
				.selectDistinct({
					id: person,
				})
				.from(memberTable)
				.where(eq(tenant, organizationId))) as {
				id: string
			}[]
		).map((row) => String(row.id))

		if (members.length === 0) {
			return undefined
		}

		const email = this.emailColumn
		const phone = columnOf(this.userPgTable, model.userPhoneColumn)
		const people = (await this.database
			.select({
				id: this.userColumn(this.userKey),
				...(email && {
					email,
				}),
				...(phone && {
					phone,
				}),
			})
			.from(this.userPgTable)
			.where(inArray(this.userColumn(this.userKey), members))) as {
			email?: string | null
			phone?: string | null
		}[]
		const runIds = await this.testRunLedger.runIds()
		const runs = new Set(
			people.map((person) =>
				person.email
					? this.runOfAddress(person.email)
					: this.runOfPhone(person.phone ?? '', runIds),
			),
		)
		const [only] = [
			...runs,
		]

		return runs.size === 1 ? only : undefined
	}

	/** Test tenants created before the cut that no run records any more. */
	async orphansCreatedBefore(cut: Date): Promise<string[]> {
		const recorded = await this.testRunLedger.recordedIn(
			this.options.model.tenantTable,
		)
		const key = this.tenantColumn(this.tenantKey)
		const conditions = [
			eq(this.tenantColumn(this.options.model.testMarkerColumn), true),
			lt(this.tenantColumn(this.options.model.tenantCreatedAtColumn), cut),
		]

		if (recorded.length > 0) {
			conditions.push(notInArray(key, recorded))
		}

		const rows = (await this.database
			.select({
				id: key,
			})
			.from(this.tenantPgTable)
			.where(and(...conditions))) as {
			id: string
		}[]

		return rows.map((row) => String(row.id))
	}

	/**
	 * The mark a production adapter stamps on what it creates for this
	 * tenant, or undefined for a tenant that is not a test one — the adapter
	 * then stamps nothing. The run is the ledger's, or — for a tenant a run's
	 * person founded through the product — the one its members' addresses
	 * name.
	 */
	async markOf(organizationId: string): Promise<TestRunMark | undefined> {
		const [marked] = await this.markedAsTest([
			organizationId,
		])

		if (!marked) {
			return undefined
		}

		const runId =
			(await this.testRunLedger.runRecording(
				this.options.model.tenantTable,
				organizationId,
			)) ?? (await this.runOfFounders(organizationId))

		return runId
			? {
					e2e_run_id: runId,
					tenant_id: organizationId,
				}
			: undefined
	}
}
