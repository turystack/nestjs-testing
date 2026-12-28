import type { Type } from '@nestjs/common'
import type { ConfigService } from '@turystack/nestjs-config'
import type { StageName } from '@turystack/nestjs-config/env'
import type { PgTable } from 'drizzle-orm/pg-core'
import type { ZodType } from 'zod'

import type { TestInboxStore } from '@/inbox/test-inbox.store.js'

/** One row a run is answerable for: the table and the row's primary key. */
export type TestRunEntry = {
	table: string
	id: string
}

/**
 * Who recorded a row in the run's ledger: the seed, the tenant factory, or a
 * test through `POST /test/runs/{run_id}/ledger`.
 */
export type TestRunEntrySource =
	| 'frozen'
	| 'operator'
	| 'seed'
	| 'tenant'
	| 'track'

/**
 * What a run froze: tenants and people a shared scenario reads, which no
 * write of the run may change (`POST /test/runs/{run_id}/frozen`).
 */
export type TestRunFrozen = {
	organization_ids: string[]
	user_ids: string[]
}

/** A row of the ledger as the cleanup reads it. */
export type TestRunRecordedEntry = TestRunEntry & {
	source: TestRunEntrySource
}

/** What `TestTenantFactory.create` is given: the names the run reserves for the tenant. */
export type TestTenantRequest = {
	/** `e2e-<run_id>-<label>`: what a person reads in a list. */
	name: string
	/** The same, as a slug: unique across runs because the run id is in it. */
	slug: string
	/** `e2e+<stage>-<run_id>-<label>@<TEST_EMAIL_DOMAIN>`: the owner's address. */
	email: string
	/** The owner's phone, E.164: the same for the same address, and no carrier's. */
	phone: string
	/**
	 * What the test asked of this tenant beyond the defaults, passed as it
	 * came: the project's factory reads what it understands (a person with no
	 * organization, a profile, a member of a tenant the run already holds) and
	 * refuses the rest. Absent: the factory's default tenant.
	 */
	attributes?: Record<string, unknown>
	/**
	 * An authorization in progress (`transaction_id` of the sign-in app's URL)
	 * the factory completes for the owner, as their sign-in would have: the
	 * test then follows `redirect_to` and exchanges the code for the session,
	 * with no message to read. Absent when the test only needs the rows.
	 */
	transaction_id?: string
}

/**
 * What a tenant is, once created. `organization_id` and `user_id` are what the
 * cleanup descends from; anything else the factory returns (a workspace, the
 * owner's password) travels to the test as it is.
 */
export type TestTenant = {
	organization_id: string
	user_id: string
	/** The address asked for: where an account has none, only the person's name in the run. */
	email: string
	phone?: string
	/** Where the completed authorization sends the browser: present when a `transaction_id` was given. */
	redirect_to?: string
	[key: string]: unknown
}

/**
 * The project's way of creating a tenant: the product's own use-cases, so a
 * tenant is born through the path a customer takes and no business rule is
 * skipped. The test audience runs it inside the run — every row it inserts
 * through the repositories is `is_test` — and records the tenant in the
 * run's ledger, in the same transaction.
 */
export interface TestTenantFactory {
	create(request: TestTenantRequest): Promise<TestPerson | TestTenant>
}

/**
 * What the factory answers for a person who acts for themselves only — no
 * organization (the attributes asked for one): the run answers for the
 * person alone, and the cleanup removes them by the ledger.
 */
export type TestPerson = {
	organization_id?: undefined
	user_id: string
	/** The address asked for: where an account has none, only the person's name in the run. */
	email: string
	phone?: string
	redirect_to?: string
	[key: string]: unknown
}

/** What `TestOperatorFactory.create` is given: the person the run reserves for the operator. */
export type TestOperatorRequest = {
	/** `e2e+<stage>-<run_id>-<label>@<TEST_EMAIL_DOMAIN>`: the operator's address, one of the run's. */
	email: string
	/** The operator's phone, E.164: the same for the same address, and no carrier's. */
	phone: string
	/** `e2e-<run_id>-<label>`: what a person reads in a list. */
	name: string
	/**
	 * An authorization in progress (`transaction_id` of the sign-in app's
	 * URL) the factory completes for the operator, as a password would have:
	 * the browser, or the API suite, then follows `redirect_to`. Absent when
	 * the test only needs the person.
	 */
	transaction_id?: string
	/**
	 * The keys the operator holds, and no other: the factory gives the person a
	 * role of the platform of their own, run-scoped, granting exactly these.
	 * Each one is a key of the platform audience of the factory's
	 * `catalogue` — the test audience checked it, sorted and without repeats;
	 * empty is a role that grants nothing. Absent: the platform's own operator
	 * role.
	 */
	keys?: string[]
}

/**
 * A platform operator, once created: `user_id` is a person at the run's
 * address; `organization_id` the platform organization they joined — one
 * of a privileged kind that already existed, never one the run made.
 * Anything else the factory returns travels to the test as it is.
 */
export type TestOperator = {
	user_id: string
	organization_id: string
	/** The address asked for: where an account has none, only the person's name in the run. */
	email: string
	phone?: string
	/** Where the completed authorization sends the browser: present when a `transaction_id` was given. */
	redirect_to?: string
	/**
	 * The keys the person's run-scoped role grants — present exactly when they
	 * hold one, absent when they hold the platform's own operator role. The
	 * test audience refuses an answer whose keys are not the ones asked.
	 */
	keys?: string[]
	[key: string]: unknown
}

/**
 * The permission catalogue an operator's `keys` are checked against, before
 * the factory runs.
 */
export type TestOperatorCatalogue = {
	/** Every permission key the product ships: a key outside it answers `400 testing.operator_key_unknown`. */
	keys: readonly string[]
	/**
	 * The keys a platform role may hold — the platform audience's: a key of
	 * the catalogue outside it answers `400 testing.operator_key_outside_platform`.
	 */
	platformKeys: readonly string[]
}

/**
 * The project's way of handing a run a platform operator
 * (`POST /test/runs/{run_id}/operators`): a person at the run's address,
 * with a platform role in the project's platform organization, through the
 * product's own use-cases — the one privileged write the test audience
 * allows.
 *
 * The test audience runs it inside the run (every row it inserts is
 * `is_test`) and one transaction, then proves the result: the person is at
 * the address it was given, and the organization is of a privileged kind
 * (`model.privilegedKinds`) and not a test one — an operator joins the
 * platform, the run never creates one. Anything else rolls back with
 * `403 testing.out_of_run_scope`. The cleanup removes the person, their
 * rows in the platform organization (memberships, sessions) and every
 * `is_test` row they wrote anywhere — never the organization, a row they
 * wrote unmarked, nor anyone else's rows.
 *
 * A narrowed operator (`keys`): the factory writes, inside the run, a role
 * of the platform of the person's own granting exactly those keys — its
 * row and its grants `is_test`, with the person as their `created_by` — and
 * joins them with it. That is what lets the cleanup (and the sweeper, for a
 * run that died) take the role with the person: an `is_test` row one of
 * the run's people wrote. The same label is the same person: asked again,
 * the factory answers the `keys` the person already holds, and the test
 * audience refuses with `409 testing.operator_keys_conflict` when they are
 * not the ones asked — it never changes the role a person holds.
 */
export interface TestOperatorFactory {
	/**
	 * What `keys` are checked against. Absent: the factory hands no narrowed
	 * operator, and a request with `keys` answers
	 * `400 testing.operator_keys_not_offered`.
	 */
	readonly catalogue?: TestOperatorCatalogue
	create(request: TestOperatorRequest): Promise<TestOperator>
}

/**
 * O que uma `TestFactory` declara que vai tocar: as organizações e as pessoas
 * da rodada sobre as quais ela escreve. O test audience prova cada id antes de
 * rodar — da rodada (senão `403 testing.out_of_run_scope`) e fora de um
 * cenário congelado (senão `409 testing.frozen_scenario`). Vazio é recusado
 * com `403`: uma factory sempre nomeia o que toca.
 */
export type TestFactoryScope = {
	organization_ids?: readonly string[]
	user_ids?: readonly string[]
}

/**
 * Um estado que o projeto monta pelas próprias operações de domínio e que a
 * rodada não alcança pelas rotas do produto nem pelo seed — uma linha fora do
 * tenant da rodada, um fato que só um provider daria. Cada uma tem um nome
 * (`POST /test/runs/{run_id}/factories/{name}:run`) e mora no projeto: a lib
 * não conhece o que ela monta.
 *
 * Antes de `run`: fora de `prd` e com o nome registrado (senão
 * `404 testing.factory_unknown`), o corpo válido em `input` (senão
 * `400 validation.invalid_payload`), e cada id de `scopeOf` da rodada e não
 * congelado. `run` roda dentro da rodada — o que ela grava é `is_test` — e
 * numa transação; o que ela responde vai ao teste como veio.
 */
export interface TestFactory<
	Input = unknown,
	Output extends Record<string, unknown> = Record<string, unknown>,
> {
	/** O nome na rota: palavras minúsculas com `-`, separadas por `.` (`stock-level.set`). */
	readonly name: string
	/** O corpo que a factory aceita; o test audience valida antes de tudo. */
	readonly input: ZodType<Input>
	/** O que a factory toca, lido do corpo já validado. */
	scopeOf(input: Input): TestFactoryScope
	run(input: Input): Promise<Output>
}

/** What a provider cleaner removed. */
export type TestResourcePurge = {
	purged: number
}

/**
 * Cleans what a run left in one external provider (`TestResourceCleaner`).
 *
 * A production adapter with an external effect stamps every object it creates
 * for a test tenant with the run's mark — Stripe `metadata.e2e_run_id`, an S3
 * key under `e2e/<run_id>/`, a tag — and its cleaner removes or cancels, in
 * the provider, what carries the mark:
 *
 * - `purge(runId)` — the run's objects, called by `DELETE /test/runs/{run_id}`
 *   after the database;
 * - `sweep({ createdBefore })` — every marked object older than the cut, for
 *   runs that died without a cleanup.
 *
 * Both are idempotent: removing what is already gone is not an error. The
 * class is a provider of the domain module that owns the adapter, decorated
 * with `@RegisterTestResourceCleaner()`; the test audience finds it there.
 */
export interface TestResourceCleaner {
	/** The provider's name in the cleanup report: `stripe`, `storage`, … */
	readonly provider: string
	/**
	 * Called by the cleanup before the database is purged, with the run's
	 * rows still there: a cleaner that finds the run's objects by the ids
	 * the run wrote (a Stripe price id kept on a row) reads — or removes —
	 * them here. A failure here stops the whole cleanup before anything is
	 * removed, and keeps the ledger: the next cleanup reads the rows again.
	 */
	prepare?(runId: string): Promise<void>
	purge(runId: string): Promise<TestResourcePurge>
	sweep(options: { createdBefore: Date }): Promise<TestResourcePurge>
}

/** The mark a production adapter stamps on what it creates for a test tenant. */
export type TestRunMark = {
	e2e_run_id: string
	tenant_id: string
}

/** One provider's outcome in a cleanup or sweep. */
export type TestProviderReport =
	| {
			provider: string
			status: 'purged'
			purged: number
	  }
	| {
			provider: string
			status: 'failed'
			error: string
	  }

/** What `DELETE /test/runs/{run_id}` removed. */
export type TestRunCleanupReport = {
	run_id: string
	/** Rows removed, by table. */
	tables: Record<string, number>
	providers: TestProviderReport[]
	/**
	 * Whether the ledger is gone. A provider that failed keeps it, so the next
	 * cleanup or the sweeper finds the run again.
	 */
	ledger_removed: boolean
	/** Organizations of the ledger the cleanup refused to touch: not marked as test. */
	refused_organization_ids: string[]
}

/**
 * What the sweeper did. One run that fails does not stop the others, the
 * orphans or the providers: it is named in `failed_run_ids`, keeps its
 * ledger, and the next sweep tries it again.
 */
export type TestSweepReport = {
	/** The cut: runs idle since before it, and orphans created before it, were cleaned. */
	created_before: string
	/** The runs cleaned — a run whose ledger stays (a provider failed) among them. */
	runs: TestRunCleanupReport[]
	/** The runs whose cleanup threw: nothing of them is removed, their ledger stays. */
	failed_run_ids: string[]
	/** Test organizations older than the cut that no ledger named any more. */
	orphan_organizations: number
	/** People at the address of a run that no longer exists, older than the cut. */
	orphan_users: number
	/** Whether the orphans are gone: false when their purge threw, so the next sweep finds them again. */
	orphans_purged: boolean
	providers: TestProviderReport[]
}

/** Where the product keeps its tenants and people, and the test mark. */
export type TestAudienceModel = {
	/** The tenant table. Default `organization`. */
	tenantTable: string
	/** The column a tenant's id is written in by its children. Default `organization_id`. */
	tenantColumn: string
	/** The people table. Default `user`. */
	userTable: string
	/** The column a person's id is written in by their rows. Default `user_id`. */
	userColumn: string
	/** The audit column a person's id is written in. Default `created_by`. */
	createdByColumn: string
	/**
	 * The test mark: the boolean column `nestjs-database` gives every table
	 * and its repositories stamp on insert inside a test run. The audience
	 * reads it on the tenant table; no write of the audience names it.
	 * Default `is_test` (`IS_TEST_COLUMN`).
	 */
	testMarkerColumn: string
	/** When a tenant was created: the sweeper's cut for tenants no ledger names. Default `created_at`. */
	tenantCreatedAtColumn: string
	/**
	 * A person's address: a run's person lives at the run's address. Default
	 * `email`; a people table with none, where an account is a phone, has only
	 * `userPhoneColumn` to name a person's run by.
	 */
	userEmailColumn?: string
	/** When a person was created: the sweeper's cut for people no run holds any more. Default `created_at`. */
	userCreatedAtColumn: string
	/** The column that says which side a row serves — `customer` or `platform` (IAM-2). Default `kind`. */
	kindColumn: string
	/**
	 * The tables whose kind column grants or scopes privilege. A run never
	 * writes nor references a row of a `privilegedKinds` kind there, so no
	 * seed hands it a platform organization or a platform role. Default
	 * `['organization', 'role']`.
	 */
	kindTables: string[]
	/**
	 * The kinds no run is handed through the seed, the rows or the ledger,
	 * in a kind table: a row of one is never seeded, changed into, or
	 * pointed at — a platform organization, a platform role. Default
	 * `['platform']`.
	 *
	 * The one exception is `POST /test/runs/{run_id}/operators`: the
	 * project's `operatorFactory` puts a person at the run's address in an
	 * existing tenant of one of these kinds, and the audience proves that
	 * is all it did.
	 */
	privilegedKinds: string[]
	/**
	 * The table that says who belongs to a tenant — a row with the tenant
	 * column and the person column. A tenant the product created for the
	 * run's people (a sign-up at a run's address) and nobody else belongs to
	 * is the run's: the cleanup removes it with them. Default `membership`.
	 */
	memberTable: string
	/**
	 * The kinds a tenant the run's people found may be: a tenant of another
	 * kind is never the run's, whoever belongs to it. Default `['customer']`.
	 */
	foundedTenantKinds: string[]
	/**
	 * A person's phone, a contact the product may send to: the test mailbox
	 * answers a message to the phone of one of the run's people. A test person
	 * with no address is the run's whose phone range has their number. Default
	 * `phone`; a people table without it has no such contact.
	 */
	userPhoneColumn: string
}

/**
 * A message the product sent, as the test mailbox answers it: who it went
 * to, and the rest as sent. An email carries its `template` and the
 * properties it was sent with (`code`, `url`, …) and, when the test inbox
 * kept it rendered (no sender address) or the local emulator's SES
 * delivered it, its `from`, `subject`, `html` and `text`; on a stage, the
 * `html` and `text` of the MIME body SES received.
 */
export type TestSentMessage = Record<string, unknown> & {
	to: string
	template?: string
}

/**
 * The test mailbox of one sender (`TestMessageSource`): what the product sent
 * to an address, so an E2E test reads the code or the link a person would
 * have received — `GET /test/runs/{run_id}/messages?to=`. The test inbox is
 * one (every email); a channel of its own with a sender that keeps what it
 * sent implements another. Decorated with `@RegisterTestMessageSource()`,
 * found where its module registers it.
 */
export interface TestMessageSource {
	/** The sender's name: `test-inbox`, … */
	readonly provider: string
	/** Every message sent to the address, oldest first. */
	messagesTo(to: string): Promise<TestSentMessage[]>
}

/**
 * Where the test inbox keeps what it holds (`TestInbox`):
 *
 * - `{ bucket }` — a stage: the bucket SES receives the test domain into
 *   (`TEST_INBOX_BUCKET`, written by the infra); every task of the API reads
 *   the same messages. Needs `@aws-sdk/client-s3`;
 * - `{ emulator }` — a developer machine and the local E2E target: the
 *   local AWS emulator's SES (`AWS_ENDPOINT_URL`, `GET /_aws/ses`), where
 *   the e-mail worker on the emulator delivers; a message is answered once
 *   it is there;
 * - `{ directory }` — a folder every process on the machine shares;
 * - `{ store }` — any `TestInboxStore`;
 * - absent — this process's memory: a test of the module.
 *
 * Where `nestjs-notifications` keeps messages in memory (no
 * `EMAIL_FROM`; `WHATSAPP_DELIVERY=local`), the inbox writes each rendered
 * email to a run's address, and each WhatsApp message sent in a run, into
 * this store.
 */
export type TestInboxOptions =
	| {
			bucket: string
			region?: string
	  }
	| {
			directory: string
	  }
	| {
			/** The local AWS emulator's endpoint (`AWS_ENDPOINT_URL`), on this machine or a docker service. */
			emulator: string
	  }
	| {
			store: TestInboxStore
	  }

/**
 * By table, then by the optional foreign key to a person: the columns that
 * only hold a value while that key does. The purge clears the key of another
 * run's test row that points at a person of the run; under a check like
 * `(candidate_user_id is null) = (proposed_at is null)`, clearing the key
 * alone fails, so these are set to null in the same update. A declaration
 * that names no such key, or a column that takes no null, stops the boot.
 */
export type TestReleasedWith = Record<string, Record<string, readonly string[]>>

export type TestAudienceOptions = {
	/**
	 * The key the E2E suite sends in `x-api-key` (`TEST_API_KEY`). Empty or
	 * absent closes the audience: every route answers 401.
	 */
	apiKey: string | undefined
	/**
	 * `STAGE`: written into every address the audience creates; in `prd` the
	 * seed writes only rows of the run's tenants.
	 */
	stage: StageName
	/** `TEST_EMAIL_DOMAIN`: the domain every run's address lives under. */
	emailDomain: string
	/**
	 * The materialized schema of the project (`tables` of the database
	 * package): every product table, plus `test_run` and `test_run_entry`
	 * from `testAudienceTables(schema)`.
	 */
	tables: Record<string, PgTable>
	/** Creates a tenant through the product's use-cases. */
	tenantFactory: Type<TestTenantFactory>
	/**
	 * Hands a run a platform operator through the product's use-cases
	 * (`POST /test/runs/{run_id}/operators`). Absent: the route answers
	 * `404 testing.operators_not_offered`.
	 */
	operatorFactory?: Type<TestOperatorFactory>
	/**
	 * As factories do projeto (`POST /test/runs/{run_id}/factories/{name}:run`),
	 * cada uma construída pelo injetor do módulo. Um nome fora delas, ou
	 * qualquer um em `prd`, responde `404 testing.factory_unknown`; dois com o
	 * mesmo nome param o boot.
	 */
	factories?: Type<TestFactory>[]
	/** Where the test inbox lives; this process's memory when absent. */
	inbox?: TestInboxOptions
	/** Overrides of the default IAM model names. */
	model?: Partial<TestAudienceModel>
	/** The columns the purge clears together with a person it lets go of. */
	releasedWith?: TestReleasedWith
}

export type TestAudienceOptionsInput =
	| TestAudienceOptions
	| ((config: ConfigService) => TestAudienceOptions)

/** The options with the model filled in. */
export type ResolvedTestAudienceOptions = Omit<TestAudienceOptions, 'model'> & {
	model: TestAudienceModel
}
