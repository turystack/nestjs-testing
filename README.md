<div align="center">
  <a href="https://tury.dev"><img src="https://tury.dev/logo.svg" alt="Turystack" width="88" height="88" /></a>
  <h1>@turystack/nestjs-testing</h1>
  <p>The test base of a Turystack API: test runs with cleanup, database cases and an E2E client.</p>
  <p>
    <a href="https://www.npmjs.com/package/@turystack/nestjs-testing"><img src="https://img.shields.io/npm/v/@turystack/nestjs-testing" alt="npm version" /></a>
    <a href="https://github.com/turystack/nestjs-testing/actions/workflows/typecheck.yml"><img src="https://github.com/turystack/nestjs-testing/actions/workflows/typecheck.yml/badge.svg?branch=main" alt="Typecheck and Lint" /></a>
    <a href="https://github.com/turystack/nestjs-testing/actions/workflows/tests.yml"><img src="https://github.com/turystack/nestjs-testing/actions/workflows/tests.yml/badge.svg?branch=main" alt="Tests" /></a>
    <a href="https://github.com/turystack/nestjs-testing/actions/workflows/build.yml"><img src="https://github.com/turystack/nestjs-testing/actions/workflows/build.yml/badge.svg?branch=main" alt="Build" /></a>
    <a href="https://github.com/turystack/nestjs-testing/actions/workflows/tests.yml"><img src="https://img.shields.io/badge/coverage-%E2%89%A585%25%20per%20file-brightgreen" alt="Coverage of at least 85% in every file" /></a>
    <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript" /></a>
    <a href="https://github.com/turystack/nestjs-testing/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>
    <a href="https://tury.dev/libs/nestjs-testing">Documentation</a> ·
    <a href="https://www.npmjs.com/package/@turystack/nestjs-testing">npm</a> ·
    <a href="https://github.com/turystack/nestjs-testing/issues">Issues</a>
  </p>
</div>

## What it solves

The test base of a Turystack API: the **test audience** (runs, ledger, tenants,
seed, cleanup, Test Sweeper), **provider cleaners**, the **database cases**
of a backend test file, and the **E2E** client.

- **Database cases rolled back:** each one runs in a transaction on a database made for the run.
- **E2E that cleans up:** what a run creates is recorded in a ledger and removed at the end.
- **The mailbox of the test:** codes and links are read from the API, not from an inbox.
- **One suite, two targets:** the same files run on the machine and on a stage.

## Installation

```bash
pnpm add @turystack/nestjs-testing
```

## Example

A file of the E2E suite, over HTTP and as a client outside the product sees it:

```ts
import { apiClient, smoke, testRun, useTenant } from '@turystack/nestjs-testing/e2e'
import { expect } from 'vitest'

const api = apiClient()
const tenant = useTenant(() => testRun())

smoke('refuses a visitor, and knows the owner of the tenant', async () => {
  await api.get('/api/v1/console/profile').expect(401)

  expect(tenant.email).toContain('@')
})
```

## Entry points

| Import | For | What |
|---|---|---|
| `@turystack/nestjs-testing` | the API | `TestAudienceModule`, `TestInbox` and its stores, `RegisterTestResourceCleaner`, `RegisterTestMessageSource`, `TestRunMarker`, `runInTestRun` / `currentTestRunId`, `TEST_RUN_REQUEST_HEADERS`, `TEST_CLIENT_IP_HEADER`, the types (`TestTenantFactory`, `TestOperatorFactory`, …) |
| `@turystack/nestjs-testing/database` | a backend package's tests and vitest config | `withDatabase(options)` — the `test` of a file's database cases — and `testDatabase(options)`, the vitest global setup that creates the run's database |
| `@turystack/nestjs-testing/e2e` | E2E | `apiClient()`, `e2eSdk()`, `testFetch`, `invalid()`, `expectSuccess()`, `expectFailure()`, `testRun()`, `testTarget()`, `useTenant()`, `smoke()`, `localOnly()`, `eventually()`, `outsideProduction()`, `TestAudienceClient`, `readStageTarget()`, `ProductionEdgeRefusal`, `testClientIp()` / `TEST_CLIENT_IP_HEADER` / `isDocumentationIp()` |
| `@turystack/nestjs-testing/e2e/vitest` | E2E config | `e2eConfig({ target, suite, contract, localSetup, exclude, emulatorOnly, root, environmentFile })` |
| `@turystack/nestjs-testing/postgresql` | the database package | `testAudienceTables(schema)`, the ledger's two tables, spread into `defineDatabaseSchema`; imports nothing of the API |

## The test audience

`/api/v1/test`, behind the stage's `TEST_API_KEY` (`x-api-key`); every route
answers 401 without it.

| Route | Does |
|---|---|
| `POST /test/runs` | opens a run; answers the address its people live at (`address_prefix`, `address_domain`) and its phone range (`phone_prefixes`, `phone_country`) — see [The phones of a run](#the-phones-of-a-run) |
| `GET /test/runs/{run_id}/messages?to=` | the test mailbox: what the product sent to an address of the run, a number of its phone range, or the phone of one of its people — each message as the JSON its sender kept, read from the test inbox every task of the API shares |
| `GET /test/runs/{run_id}` | the run and its rows by table |
| `DELETE /test/runs/{run_id}` | removes everything the run created, for good — database down the relations, then each provider, then the ledger — idempotently |
| `POST /test/runs/{run_id}/tenants` | a tenant (organization `is_test` + owner) through the project's `TestTenantFactory` |
| `POST /test/runs/{run_id}/operators` | a platform operator through the project's `TestOperatorFactory`: a person at the run's address with a platform role, `is_test`, removed by the cleanup; with `keys`, a run-scoped platform role granting exactly those (`400` on a key outside the catalogue or the platform audience, `409 testing.operator_keys_conflict` on the same label with other keys); with `transaction_id`, the authorization in progress completed for them (`redirect_to`). `404 testing.operators_not_offered` without a factory |
| `POST /test/runs/{run_id}/factories/{name}:run` | runs a factory of the project by its name — a state it builds through its own domain operations that the run cannot reach through the product's routes or the seed — inside the run and one transaction; the body is the factory's input, the answer is the factory's. `404 testing.factory_unknown` for a name not registered or in `prd`, `400 validation.invalid_payload` for an input its schema refuses, `403 testing.out_of_run_scope` for an id outside the run, `409 testing.frozen_scenario` for a frozen one — see [Test factories](#test-factories) |
| `POST /test/runs/{run_id}/ledger` | records rows a job wrote — only rows of the run's tenants, or people at the run's address |
| `POST /test/seed/{table}` | rows through the real repository, inside the run (`x-test-run-id`) |
| `GET /test/rows/{table}?<column>=<value>` | the rows the run may see — its own, and global rows — by column |
| `GET` · `PATCH` · `DELETE /test/rows/{table}/{row_id}` | one row of the run, read as stored, changed (checked again as a seed's, written as checked; never its key nor `is_test`), or removed the way the product removes it — a state the product cannot reach from the outside |
| `POST /test/sweeps` | the Test Sweeper: runs idle 24 h or more, orphan test tenants and their people, provider objects by mark — `200` when nothing is left, `500 testing.sweep_incomplete` with the same report otherwise |

### The model's names

The audience reads the product's tenants and people through `model`
(`TestAudienceModel`). Every field has a default — the IAM model without a
domain prefix (`DEFAULT_TEST_AUDIENCE_MODEL`) — and `model` overrides only what
it names. A project whose tables carry their domain prefix (`TAB-2`: `iam_user`,
`iam_organization`) names the four tables; the columns carry no prefix and keep
their defaults:

```ts
TestAudienceModule.register((config) => ({
  // …
  model: {
    kindTables: ['iam_organization', 'iam_role'], // default ['organization', 'role']
    memberTable: 'iam_membership',                 // default 'membership'
    tenantTable: 'iam_organization',               // default 'organization'
    userTable: 'iam_user',                         // default 'user'
  },
  tables,
}))
```

`tenantTable` and `userTable` are checked at boot: a name the schema does not
declare stops the module. `memberTable` and `kindTables` are not — a name that
matches no table is read as "no such table": no tenant is found for the run's
people through memberships, and no row is guarded by its kind. Name them with
the prefix too.

### The run's scope

A row is the run's when it is one of the run's `is_test` tenants, a tenant the
product created for the run's people and nobody else (a sign-up at a run's
address — `memberTable`, of a `foundedTenantKinds` kind — or an `is_test` one
they created that nobody joined yet), a person at the run's
address (`e2e+<stage>-<run_id>-…@<domain>`, any case), or a row whose tenant
column names one of the run's tenants. Anything else answers 403
(`testing.out_of_run_scope`) and nothing is written:

- the ledger never takes a global row, a table with no tenant column, or
  another tenant's row; the cleanup proves ownership again and never descends
  into another tenant's rows;
- every foreign key a seeded or changed row holds points at a row of the run or
  a global row; in `organization` and `role` never of a `privilegedKinds` kind
  (`platform`) — no seed, row change or ledger entry hands a run a platform
  tenant or a platform role. The one door is `POST /test/runs/{run_id}/operators`
  (below);
- in `prd` (`STAGE`) the seed writes only rows of the
  run's tenants: never an organization, a person, or a table no tenant owns;
- a seed or a change never names `is_test` (403), on any table, nor a change
  the primary key: the mark is the repository's.

### `is_test`: written inside the run, never by hand

Every table has `is_test` (`nestjs-database` adds it; nobody declares it) and
the repository stamps it on insert, never changed afterwards. Outside the run,
its rows do not exist: no read answers them and no write lands on them. The audience never writes the column:

- its own writes — the tenant factory, the operator factory, the seed — run
  inside the run (`runInTestRun(runId, work)`, over `runInTest` of
  `nestjs-context`), around their
  transaction, so the hooks a use-case queues for the commit
  (`onBeforeCommit`, `onAfterCommit`) run inside it too. A tenant the
  factory wrote around the repositories comes out unmarked: the call fails
  and rolls back;
- the ledger (`test_run`, `test_run_entry`) is written with the engine client:
  its rows are the audience's bookkeeping, not product rows, and keep the
  column's default (`false`); the cleanup and the purge are deletes and write
  no mark.

### Product routes inside the run

`TestAudienceModule` registers `TestRunContextMiddleware` on every route. A
request that carries `x-test-run-id` naming an **open** run (one the ledger
still holds) and the stage's `TEST_API_KEY` in `x-api-key` runs the rest of its
way inside `runInTestRun`: every row the product writes for it is `is_test`,
every email it sends carries the run. A request that names a run and does not
prove it — no key, a wrong one, a closed audience, a malformed id, a run that is
not open, a repeated header — is refused, `403 testing.run_not_proven`: let
through, what a test writes would be real data. One that names no run goes on as
anyone's. The answer names the run back in `x-test-run-id`, and a suite checks
it before its first test, so an edge that drops the headers stops the run.

The E2E clients send the pair on product routes only: `apiClient()` (never on
`/api/v1/test/…`, and a header the test sets wins) and the web suite's pages
(`@turystack/react-testing/e2e`, toward the API's origin only). A stage's
CORS must let a browser send both (`TEST_RUN_REQUEST_HEADERS`:
`x-test-run-id`, `x-api-key`) and its edge must forward them to the API.
`nestjs-server`'s CORS reflects the requested headers when no list is given;
a project that names `allowedHeaders`, or a CloudFront behaviour with a
header allow-list, must include both.

### Test factories

Some states live where the run never reaches: a row of the platform's tenant
that only one of the run's tenants depends on, a fact only a provider would
give. The project builds them through its own domain operations, as named
factories it registers; the lib knows nothing of what they build.

```ts
interface TestFactory<Input, Output extends Record<string, unknown>> {
  readonly name: string                  // lowercase words joined by '-', parts by '.': 'stock-level.set'
  readonly input: ZodType<Input>         // the body, validated before anything else
  scopeOf(input: Input): { organization_ids?: readonly string[]; user_ids?: readonly string[] }
  run(input: Input): Promise<Output>     // answered to the test as it came
}
```

`POST /test/runs/{run_id}/factories/{name}:run` — a custom method on the
run's factory (`CTL-7`: running it is an action, not a resource) — checks, in
order: outside `prd` and a registered name (else `404 testing.factory_unknown`);
the body against `input` (else `400 validation.invalid_payload`, the same body
as a route's validation); `scopeOf` names something, and every organization
and person in it is the run's (else `403 testing.out_of_run_scope`) and not
frozen (else `409 testing.frozen_scenario`). Then `run` runs inside the run —
every row it writes is `is_test` — and one transaction. A name outside the
pattern, or two factories with one name, stop the boot. Each factory is built
through the module's injector, like the tenant factory:

```ts
TestAudienceModule.register((config) => ({
  // …
  factories: [StockLevelTestFactory],
}))
```

On the suite's side, `testRun().factory(name, input)` posts it and answers
what the factory answered.

### Platform operators

`POST /test/runs/{run_id}/operators` is the one privileged write. The project
gives the module an `operatorFactory`, built like the tenant factory:

```ts
interface TestOperatorFactory {
  // what `keys` are checked against; absent: no narrowed operator (400 testing.operator_keys_not_offered)
  readonly catalogue?: { keys: readonly string[]; platformKeys: readonly string[] }
  create(request: {
    email: string           // e2e+<stage>-<run_id>-<label>@<domain>: one of the run's addresses
    phone: string           // +1555…: the same for the same address, and no carrier's
    name: string            // e2e-<run_id>-<label>
    keys?: string[]         // the only keys to hold: a run-scoped platform role (checked, sorted, unique)
    transaction_id?: string // an authorization in progress to complete for the operator
  }): Promise<{ user_id: string; organization_id: string; email: string; phone?: string; keys?: string[]; redirect_to?: string }>
}
```

The audience runs it inside the run and one transaction, then proves the
result before anything commits: the person is the one asked for, at the run's
address or, where an account has none, at the phone asked for; the organization is an existing tenant of a `privilegedKinds` kind
that is not `is_test` — the operator joins the platform, the run never makes
one. Anything else rolls back with `403 testing.out_of_run_scope`. The person
is recorded in the ledger (`operator`); the cleanup and the sweeper remove
them, their rows in the platform tenant (membership, sessions), and every
`is_test` row whose person or `created_by` column names them in any tenant —
what they wrote through marked requests. Never the platform tenant, a row
they wrote unmarked, nor anyone else's rows. It answers on every stage, `prd`
included: the operator reads every tenant; the suite writes only `is_test`
rows or at the run's address (roadmap 31, decision 6).

**A narrowed operator.** `keys` asks for an operator who holds those keys and
no other — to prove that each route refuses who lacks its key, and lets in
who holds it. Before the factory runs, each key is checked against its
`catalogue`: one outside it answers `400 testing.operator_key_unknown`, one a
platform role may not hold (a product audience's) `400
testing.operator_key_outside_platform`, a factory with no catalogue `400
testing.operator_keys_not_offered`; an empty list is a role that grants
nothing. The factory writes a platform role of the person's own, inside the
run — the role and its grants `is_test`, with the person as their
`created_by` — so the cleanup and the sweeper take it with them, by the rule
above. What it answers is proven: `keys` is what the person's role grants,
present exactly when they hold a run-scoped one. **The same label is the same
person**, who holds one role in the platform: asked again with the same keys
it opens another session; with other keys (or none, after keys) it rolls back
with `409 testing.operator_keys_conflict` — use another label for another set.
The platform's own roles are never changed.

The sweeper takes a run only after 24 h with no ledger, seed or tenant call
(`test_run.last_activity_at`); `older_than_hours` is 24 at least. One failure
stops nothing else: a run whose cleanup throws is logged, named in
`failed_run_ids` and keeps its ledger; orphans whose purge throws answer
`orphans_purged: false`; the next sweep tries both again. When anything is
left — those, a run whose ledger a provider kept, a provider not swept — the
sweep still runs to the end and answers `500 testing.sweep_incomplete`, the
report beside the code, so the scheduled job fails and prints what is left.

```ts
TestAudienceModule.register((config) => ({
  apiKey: config.get('TEST_API_KEY'),
  emailDomain: config.get('TEST_EMAIL_DOMAIN'),
  factories: [StockLevelTestFactory],      // optional: POST /test/runs/{run_id}/factories/{name}:run
  operatorFactory: IamTestOperatorFactory, // optional: POST /test/runs/{run_id}/operators
  stage: config.get('STAGE'),
  tables,
  tenantFactory: IamTestTenantFactory,
}))
```

When a person of the run goes, another run's test row that points at them by an
optional key stays, with that key cleared. If a check ties other columns to the
key, `(candidate_user_id is null) = (proposed_at is null)`, declare them, and
they are cleared in the same update:

```ts
releasedWith: { crew_member: { candidate_user_id: ['proposed_at'] } }
```

A key the purge never clears, or a column that takes no null, stops the boot.

A provider cleaner is a provider of the domain module that owns the adapter:

```ts
@RegisterTestResourceCleaner()
@Injectable()
export class StripeTestResourceCleaner implements TestResourceCleaner {
  readonly provider = 'stripe'
  async purge(runId: string) { /* metadata['e2e_run_id'] = runId */ }
  async sweep({ createdBefore }: { createdBefore: Date }) { /* … */ }
}
```

## The test inbox

One mailbox for every task of the API (`TestInbox`, provider `test-inbox`),
read the same way on every target. Messages live in a `TestInboxStore` under
`inbox/<address>/<received at>-<message id>.eml`. The messages come from
`@turystack/nestjs-notifications` — e-mail and WhatsApp — an optional peer:
without it the module boots and the inbox holds only what SES received.

| Target | `EMAIL_FROM` | `inbox` option | Who writes |
|---|---|---|---|
| a stage | set: SES delivers | `{ bucket: TEST_INBOX_BUCKET }` (`@aws-sdk/client-s3` in the API) | SES receives `@<TEST_EMAIL_DOMAIN>` into the bucket; the infra's indexer files it by address; the bucket expires it after 7 days |
| a developer machine, the local target | set by the workers' `local.env`: the e-mail worker on the local emulator (Floci) sends through its SES | `{ emulator: AWS_ENDPOINT_URL }` | nobody writes: the store reads the emulator's `GET /_aws/ses`, where each message the worker sent carries the test audience's headers, as on a stage — and where the WhatsApp worker files each message its local inbox keeps; a run's purge deletes its messages there by id |
| a test of this module, a process that renders in memory | unset: `nestjs-notifications` keeps messages in memory | absent (memory) or `{ directory }` | the inbox: it subscribes to `EmailOutbox` and keeps each rendered email to an address of a run |

- **The headers come from the context.** The module provides `EMAIL_HEADERS`
  of `@turystack/nestjs-notifications/email` (by its `Symbol.for` key, so
  neither lib imports the other) — the lib calls it in `send`, in the
  request's context, and the headers travel on the event to the worker: an
  email sent inside a run gets `X-Turystack-Test-Run: <run_id>`;
  an email to an address of a run of this stage gets
  `X-Turystack-Test-Message` — the template and the properties it was sent
  with, base64 JSON (only the template and the address when the properties
  would pass SES's 996 characters). SES carries it into the received message.
  A customer's email, outside any run, gets nothing. The domain never names
  the test audience: it sends with `notificationService.send` as always.
- **WhatsApp, by number — the e-mail's path.** With `WHATSAPP_DELIVERY=local`
  (the default) `nestjs-notifications` keeps every WhatsApp message in its
  local inbox (`WhatsAppOutbox`) and never calls Meta; the module provides
  its `WHATSAPP_METADATA` (`test_run` and `test_message`, never sent to Meta),
  which travels with the request to the worker. On the local emulator
  (`AWS_ENDPOINT_URL` of a local host, or `whatsapp.emulator`), the lib also
  files each kept message on the emulator's SES — the same mailbox the
  e-mail worker delivers to — at `<digits>@whatsapp.invalid`, the message as
  the local inbox kept it as the body. `EmulatorSesTestInboxStore` files one
  sent inside a run under its number —
  `inbox/<digits>/<sent at>-<run id>~<id>.eml` — with the text the inbox
  writes for one it keeps itself, so
  `GET /test/runs/{run_id}/messages?to=+5511…` (any spelling of the number)
  answers its template, properties, `channel: 'whatsapp'`, `name`,
  `language` and `locale`, whichever worker delivered it. A customer's
  message is filed on the emulator but never answered; the run's purge
  deletes its messages there by the run named in the key, and the Test
  Sweeper those older than its cut. The first message verifies the sender
  `local-inbox@whatsapp.invalid` on the emulator (its SES sends only from a
  verified identity). In a process whose inbox is not the emulator (a test,
  `{ directory }`), the inbox subscribes to `WhatsAppOutbox` and keeps the
  message itself, in the same shape. On a stage with local delivery (no
  emulator) the message stays in the worker's memory: a stage reads
  WhatsApp only once it sends through Meta to a number of the run.
- **What a test reads:** `template` and the properties (`code`, `url`, …);
  where the inbox kept the rendered email, also `subject`, `html`, `text`,
  `locale` and `from`; on the local emulator, `subject`, `html`, `text` and
  `from` as its SES rendered them, each recipient as its own `to`; on a
  stage, the `html` and `text` of the MIME body SES received (what the JSON
  carries wins). A listing never renders a body: only a read of a key does. `run.lastMessage(to, 'iam.code')` filters by template.
- **On the local emulator the header travels too.** Floci's SES keeps the
  headers a message is sent with, so each message the worker delivered
  carries its own `X-Turystack-Test-Message`: `EmulatorSesTestInboxStore`
  reads `GET /_aws/ses` and answers every message by its own content, never
  by count. A request that was never delivered (a rollback, a failed send,
  two requests the worker deduplicated) leaves no trace and shifts nothing;
  deliveries that finish out of order each answer their own code. Nothing is
  kept in the API's process. A delivery to a test address without the header
  (an emulator that drops headers) is answered as a foreign sender's — its
  `from` and `subject`, never a code — with one warning. `DELETE
  /test/runs/{run_id}` deletes the run's messages on the emulator by id
  (`DELETE /_aws/ses?id=`). The endpoint must be this machine or a docker
  service — never AWS.
- **The memory capture runs where messages are rendered:** only a process
  that renders without a sender (a test of this module, a `send` without
  `EMAIL_FROM`) must register both `NotificationsModule` and `TestAudienceModule`;
  on the emulator's SES the inbox keeps nothing itself (`readOnly` store). A
  separate workers process keeps its own memory; point both at one
  `{ directory }` store if they are apart.
- **Cleanup:** `DELETE /test/runs/{run_id}` removes the messages to the run's
  addresses; the Test Sweeper every test address's older than its cut.
- **Push and realtime are not in the inbox.** The inbox model does not fit
  them: a push goes to a device token, a realtime event to a channel
  (`/user/<user id>`), never to an address or a number of a run; the lib
  has no contributor that marks them with the run (no `EMAIL_HEADERS` or
  `WHATSAPP_METADATA` twin); and their local outboxes
  (`MemoryNotificationPushSender`, `MemoryNotificationRealtimePublisher`) are
  built inside the lib's runtime, not provided under a class the module could
  look up. A unit or integration test reads them from
  `createNotificationsTestingModule` (`@turystack/nestjs-notifications/testing`),
  or provides its own under `NOTIFICATION_PUSH_SENDER` /
  `NOTIFICATION_REALTIME_PUBLISHER`; an E2E asserts what the API answers
  (the in-app inbox's routes) rather than the push itself.

```ts
TestAudienceModule.register((config) => ({
  …,
  // config.get('TEST_INBOX_BUCKET') on a stage, config.get('AWS_ENDPOINT_URL') locally
  inbox: bucket ? { bucket } : emulator ? { emulator } : undefined,
}))

// the domain, on every target: nothing about tests (the topic declares recipients: 'listed')
notificationService.send(codeRequested, { identifier, payload: { code }, recipient_contacts: [{ email, locale }] })
```

## Database cases

A business file has one test file, `<file>.test.ts`: its unit cases with
vitest's `it`, and — where it reaches the database — its database cases with
the `test` `withDatabase` returns. Both run in the package's one
`vitest.config.ts`, in one `pnpm test`, with one coverage report.

```ts
// vitest.config.ts
export default backend({
  globalSetup: ['./vitest.global.ts'],
  setupFiles: ['./vitest.setup.ts'],
})

// vitest.global.ts — the run's database on TEST_DATABASE_URL's server,
// migrated once, dropped at the end; Postgres not answering fails the run
export const { setup, teardown } = testDatabase({
  environmentFile: path.resolve(root, '../../.env'),
  migrationsFolder: path.resolve(root, '../../packages/database/drizzle'),
})

// vitest.setup.ts — a unit case runs a @Transactional() method as written
passThroughTransactions() // @turystack/nestjs-database/testing
```

```ts
const databaseTest = withDatabase({
  imports: [ContextModule.register()],
  providers: [GetRoleUseCase, SeedIam],
  relationsResolver: databaseRelations,
  schemaResolver: databaseSchema,
  seed: (database) => database.get(SeedIam).execute(),
  tables: iamTables,
})

databaseTest('reads a role nobody holds', async ({ database }) => {
  const organization = await database.repository('organization').insert({ … })

  await expect(database.get(GetRoleUseCase).execute({ … })).resolves.toEqual({ … })
})
```

- **One database per `withDatabase`.** Declared at the top of the file or
  inside a `describe`, it boots at its first case on a copy of the run's
  migrated database (`create database … template …`), so files run in
  parallel and never meet; the copy is dropped when that suite ends.
- **`seed`** writes once per file and stays: every case starts from it.
- **Each case rolls back.** A case runs inside a transaction that is undone
  when it ends, whether it passed or failed: no case sees another's rows. A
  case whose code writes through `outsideTransaction`, or races two
  connections, declares `databaseTest('…', { meta: { committed: true } }, …)`:
  it runs committed, and the database is emptied and seeded again after it.
- **`@Transactional()` keeps its semantics.** Under the case's transaction a
  transactional method opens a savepoint, so its own rollback undoes only its
  writes, as in production.
- Ports that leave the process are mocks in `providers`; the repositories
  are real (`database.repository(name)`) — never replaced in a database case.

## The phones of a run

A sign-up that asks for a phone, or a phone change, sends its code to a
number nobody holds yet — no person of the run to name it. Each run has its
own phone range for that, the way it has its own address prefix:

- **Numbers reserved for fiction.** The North American Numbering Plan keeps
  `555-0100` to `555-0199` of every area code for fictional use (NANPA): no
  carrier assigns them, so a real person never receives what the product
  sends there. The block is every `NXX` area code but the `N11` service codes
  (792 codes, 79 200 numbers), split into 19 disjoint ranges of forty area
  codes — 4000 numbers, `+1 <area> 555-01XX`, E.164, country `us`.
- **Derived from the run.** The range is the one the stage and the run id
  hash to (`sha256("<stage>:<run_id>")`), the same every time:
  `POST /test/runs` answers it as `phone_prefixes` (each prefix followed by
  two digits is a number of it) and `phone_country`.
- **Readable in the mailbox.** `GET /test/runs/{run_id}/messages?to=` reads
  any number of the run's range — beside its addresses and its people's
  phones — and answers `403 testing.out_of_run_scope` for any other.
- **Handed once.** `testRun().phone()` hands a number of the range no other
  call of the execution handed — the product holds a phone for one account
  only — claimed on the machine's temporary folder
  (`<tmp>/turystack-e2e-phones/<run_id>/`), which `cleanup()` removes;
  `testRun().phoneAt(index)` is the `index`-th number, `phoneCount` how many
  there are (4000), `phoneCountry` the country a form asks.
- **A range per open run.** `POST /test/runs` draws the run's id until its
  range is one no other open run holds. With all 19 taken, two runs share
  one: a number one of them holds is refused to the other by the product's
  own uniqueness, the mailbox of either reads it, and whoever signed up there
  leaves with the last of the two.

### People with only a phone

The people table needs an address column, a phone column, or both
(`userEmailColumn`, `email` by default; `userPhoneColumn`, `phone`): a table
with neither stops the boot. Every person a factory is asked for has both an
`email` and a `phone` (`testPhoneOf(email)`: the same address, the same
number, under the area code 555 no carrier has), and the product keeps the
ones its accounts have.

A person with no address is the run's by its ledger, when a factory or a seed
made them, or by their phone, when they signed up on a screen at a number of
the run's range. Either way they must be `is_test`: a real account at one of
those numbers is never touched. The cleanup removes them with the
organizations they founded, and the sweeper those whose run is gone.

## The client of a run

A limit per IP — the sign-up code's, a login's — counts the address the API
reads (`request.ip`), and the product has no exception for tests: the suite
simulates many people instead, each from an address of its own.

- **The proxy decides what the API trusts.** `Server.create` of
  `@turystack/nestjs-server` trusts one hop (`trust proxy` 1): the address is
  the last `X-Forwarded-For` entry. Locally the suite talks to the API with no
  proxy in between, so a header the client sends is that last entry. On a
  stage the API sits behind API Gateway (HTTP API → VPC Link → the task),
  and an HTTP API turns the incoming `X-Forwarded-*` into a `Forwarded`
  header with its own hop appended (AWS, "Amazon API Gateway important notes
  for HTTP APIs"): a client's `X-Forwarded-For` never reaches the API as the
  address it trusts — rightly, or anyone could choose theirs.
- **`x-test-client-ip`, on every target.** A request proven to be of an open
  run — the run's id and the stage's `TEST_API_KEY`, which `apiClient()`
  sends on every product route — may name the client it simulates
  (`TEST_CLIENT_IP_HEADER`). The test run middleware makes it that request's
  `request.ip`, which the access log, `@Request()` and every limit read: one
  mechanism locally and on a stage, whatever proxy is in front.
- **Never a real address.** Only an IP of a documentation range is taken —
  `2001:db8::/32` (RFC 3849), `192.0.2.0/24`, `198.51.100.0/24`,
  `203.0.113.0/24` (RFC 5737) — so a test never counts against, nor locks
  out, a person. Any other value, or the header on a request that proves no
  open run, is ignored: the request keeps the address the proxy gave it.

```ts
import { apiClient, TEST_CLIENT_IP_HEADER, testClientIp } from '@turystack/nestjs-testing/e2e'

await apiClient()
  .post('/api/v1/auth/sign-up:send-phone-code')
  .set(TEST_CLIENT_IP_HEADER, testClientIp()) // 2001:db8:…: one simulated person
  .send({ phone, phone_country, transaction_id })
```

## The E2E suite: one suite, two targets

HTTP only, as a client outside the product sees it. The suite lives in
`e2e/`, outside what ships (`E2E_FILES`: `e2e/**/*.e2e.test.ts`) — one file
per controller, through one client; a critical case is written `smoke(…)`.

```ts
const api = apiClient()
const tenant = useTenant(() => testRun())

smoke('signs the owner of a tenant in, and reads who they are', async () => {
  const read = await api
    .get('/api/v1/console/profile')
    .set('Authorization', `Bearer ${token}`)
    .expect(200)
})

it('sends the invitation to the address', async () => {
  const email = testRun().address('invitee') // e2e+<stage>-<run_id>-invitee@<domain>

  await eventually(
    () => testRun().lastMessage(email, 'iam.invitation'),
    (message) => message !== undefined,
  )
})

it('proves the phone of a sign-up', async () => {
  const phone = testRun().phone() // +1 <area> 555-01XX: a number of the run nobody holds
  // POST /auth/sign-up:send-phone-code { phone, phone_country: testRun().phoneCountry }
  await eventually(
    () => testRun().lastMessage(phone, 'iam.code'),
    (message) => message !== undefined,
  )
})

it('lists every organization to an operator', async () => {
  // the authorization the API suite started: GET /authorize → 302 with transaction_id
  const operator = await testRun().createOperator('operator', { transactionId })
  // operator.redirect_to carries the code, as after a sign-in
})

it('refuses the list to an operator without the key', async () => {
  const narrowed = await testRun().createOperator('no-organization-read', {
    keys: ['backoffice:user.read'], // nothing else: GET /backoffice/organizations answers 403
    transactionId,
  })
})
```

```ts
// vitest.e2e.config.ts — the local target: the app started by the project's setup
export default e2eConfig({
  contract: './src/contract/contract.ts',
  localSetup: './vitest.e2e.local.ts',
  root: import.meta.dirname,
  suite: 'full',
  target: 'local',
})

// vitest.smoke.config.ts / vitest.e2e.full.config.ts — a stage
export default e2eConfig({
  contract: './src/contract/contract.ts',
  environmentFile: '../../.env',
  root: import.meta.dirname,
  suite: 'smoke', // or 'full'
  target: 'stage',
})
```

| Script | Target | Cases | Retry |
|---|---|---|---|
| `test:e2e` | `local` — the project's `localSetup` prepares the disposable database and starts the app, then sets `API_URL` | every case — every night | 0 |
| `test:e2e:smoke` | `local`, with `suite: 'smoke'` | the cases tagged `smoke` — every pull request | 0 |
| `test:smoke` | `stage` — `API_URL`, `TEST_API_KEY`, `STAGE` | the cases tagged `smoke` (`tagsFilter`) | 0 |
| `test:e2e:full` | `stage` | every case | 1, the flaky reported |

- **The target:** `API_URL`, `TEST_API_KEY`, `STAGE`, and each site's
  `<APP>_ORIGIN` / `AUTH_APP_URL` — from SSM in a workflow
  (`turystack-infra env`), from `environmentFile` locally, from the local
  setup on the local target; the shell wins. The global setup hands it to every
  file (`testTarget()`).
- **The contract first:** with `contract`, the setup reads the OpenAPI the API
  publishes for each audience of the contract and refuses to open the run when
  `diffContract` finds anything — the suite never passes against an API that
  drifted from what the frontend was validated on.
- **One run per execution:** the global setup opens it (`POST /test/runs`)
  and hands it to every file (`testRun()`); its teardown removes everything the
  run created (`DELETE /test/runs/{run_id}`), failures included. Each file takes
  its own tenant with `useTenant(() => testRun())`; a person the product
  creates at `testRun().address(label)` — and the tenant they found — is the
  run's too, and `apiClient()` names the run on every product route, so what
  it writes there is `is_test`. A platform operator comes from
  `testRun().createOperator(label, { keys?, transactionId })`, on every target.
- **Files share their worker's modules:** `isolate: false`, with the
  transformed code kept on disk between runs (`node_modules/.experimental-vitest-cache`)
  and the built packages (`dist/`) loaded by Node. What a helper keeps in memory
  outlives the file: key it by the run or by the file.
- **In `prd` too:** the full suite writes there as on any stage. The database
  keeps the run's rows apart from the real ones (`nestjs-database`), and the
  client refuses a write that does not name the run (`ProductionEdgeRefusal`).
  What no mark holds stays out, as `it.runIf(outsideProduction())(…)`: a card
  charged, and a handler or schedule invoked on its own — inside a test it
  reads the real rows too, and could notify real people. A case only the local
  target can prove — what it reads back is in the local database — is
  `localOnly(…)`: it always runs there, never on a stage, and is no critical
  case. The test audience refuses a `prd` seed outside the run's tenants on its
  side.
- **A generated SDK:** `createMember(e2eSdk(session))` speaks to the target
  as `apiClient()` does — its API, `returns: 'result'`, the session's bearer
  token, and `testFetch`: the run's headers on product routes of the target
  (never on `/api/v1/test/…`, never to another origin) and the same production
  edge. `invalid(body, { 'seller.email': 'x', omit: ['name'] })` changes or
  removes fields by dotted path and stays typed as the body;
  `expectSuccess(result, 200)` answers the typed body, or fails showing the
  error the API answered; `expectFailure(result, 404, 'order_not_found')` fails unless the result is
  that failure (the status limited to the ones the operation declares) and
  answers it narrowed.

  ```ts
  const member = createMember(e2eSdk(owner))

  expectFailure(
    await member.order.create({ body: invalid(order, { quantity: 0 }) }),
    400,
  )
  ```
- **Waiting:** an effect that comes later — a handler, a provider, a webhook, a
  message — is read until it shows: `eventually(read, until, {
  timeoutMilliseconds })`, bounded, with backoff; never a sleep.
- **The report:** `e2e-results/<local|local-smoke|smoke|full>.junit.xml` and
  `e2e-results/flaky.json`, which the pipeline uploads.

## Tests of this package

```bash
pnpm services:up   # Postgres and the local AWS emulator (Floci)
TEST_DATABASE_URL=postgresql://turystack:turystack@localhost:5452/turystack_test \
TEST_EMULATOR_URL=http://127.0.0.1:5466 pnpm test:integration
pnpm services:down
```

## Documentation

**https://tury.dev/libs/nestjs-testing**

## Development

```bash
pnpm install
pnpm typecheck
pnpm check
pnpm test
pnpm build
```

## License

[MIT](https://github.com/turystack/nestjs-testing/blob/main/LICENSE) © Turystack
