import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
	TEST_API_KEY_HEADER,
	TEST_RUN_HEADER,
} from '@/test-audience.constants.js'
import type {
	TestOperator,
	TestPerson,
	TestRunCleanupReport,
	TestRunEntry,
	TestRunFrozen,
	TestSweepReport,
	TestTenant,
} from '@/test-audience.types.js'

import { forgetSharedFixtures } from '@/e2e/shared-fixture.js'
import { testLocalPart } from '@/support/test-address.js'
import {
	TEST_PHONES_PER_PREFIX,
	testPhoneAt,
} from '@/support/test-run-phones.js'

const BASE_PATH = '/api/v1/test'

export type TestAudienceClientOptions = {
	/** The API's origin: `https://api.dev.acme.com`, or the address an in-process app listens on. */
	apiUrl: string
	/** The stage's `TEST_API_KEY`. */
	apiKey: string
}

/** What `POST /test/runs` answers: the run, the address its people live at, and its phone range. */
export type TestRunOpened = {
	run_id: string
	created_at: string
	/** `e2e+<stage>-<run_id>-`: every address of the run starts with it. */
	address_prefix: string
	/** The stage's `TEST_EMAIL_DOMAIN`: every address of the run ends with it. */
	address_domain: string
	/** `us`: every number of the run's range is of the NANP fiction block. */
	phone_country: string
	/**
	 * The run's phone range: each prefix followed by two digits is a number
	 * of it, E.164 — `+1 <area> 555-01XX`, reserved for fiction, so nobody
	 * ever receives what the product sends there.
	 */
	phone_prefixes: string[]
	/**
	 * The numbers of the range a person already holds — left by an aborted
	 * run that shares the range — E.164: `phone()` never hands them.
	 */
	phone_taken: string[]
}

/** The run a global setup opened, as it hands it to every file. */
export type TestRunHandle = Pick<
	TestRunOpened,
	'address_domain' | 'address_prefix' | 'run_id'
> &
	Partial<
		Pick<TestRunOpened, 'phone_country' | 'phone_prefixes' | 'phone_taken'>
	>

/**
 * Onde as execuções desta máquina marcam os números que entregaram: um
 * arquivo por número, criado em modo exclusivo, com o id do run dentro.
 * É da máquina, não do run: os runs de um mesmo stage dividem as faixas
 * (19 para todos), e dois runs abertos juntos na mesma faixa entregariam o
 * mesmo número, que o produto guarda para uma conta só.
 */
function phoneClaimsDirectory(): string {
	return join(tmpdir(), 'turystack-e2e-phones', 'numbers')
}

/** Uma marca mais velha que isto é de um run abortado: o número volta a valer. */
const STALE_PHONE_CLAIM_MS = 6 * 60 * 60 * 1000

/** Marca o número para o run; false quando outro run (ou outro arquivo deste) já marcou. */
function claimPhone(runId: string, phone: string): boolean {
	const claim = join(phoneClaimsDirectory(), phone)

	try {
		writeFileSync(claim, runId, {
			flag: 'wx',
		})

		return true
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
			throw error
		}
	}

	// Sem a marca, o outro run a soltou neste meio-tempo: o número está livre.
	const claimed = statSync(claim, {
		throwIfNoEntry: false,
	})
	const stale =
		claimed === undefined || Date.now() - claimed.mtimeMs > STALE_PHONE_CLAIM_MS

	if (!stale) {
		return false
	}

	rmSync(claim, {
		force: true,
	})

	try {
		writeFileSync(claim, runId, {
			flag: 'wx',
		})

		return true
	} catch {
		return false
	}
}

/** Solta as marcas do run, e só as dele. */
function releasePhoneClaims(runId: string): void {
	const directory = phoneClaimsDirectory()

	if (!existsSync(directory)) {
		return
	}

	for (const phone of readdirSync(directory)) {
		const claim = join(directory, phone)

		try {
			if (readFileSync(claim, 'utf8') === runId) {
				rmSync(claim, {
					force: true,
				})
			}
		} catch {
			// Outro run soltou a marca ao mesmo tempo: nada a fazer.
		}
	}
}

/** The next index this process tries, by run: past the ones it saw taken. */
const nextPhoneIndex = new Map<string, number>()

/**
 * A message the product sent to an address of the run: an email's
 * `template` (`iam.code`) and the properties it was sent with (`code`,
 * `url`, …); where it was kept rendered (no sender address) or the local
 * emulator delivered it, its `from`, `subject`, `html` and `text` too; on a
 * stage (the SES bucket), the `html` and `text` of the MIME body SES
 * received.
 */
export type TestMessage = Record<string, unknown> & {
	from?: string
	html?: string
	subject?: string
	template?: string
	text?: string
	to: string
}

/** A run as the audience describes it. */
export type TestRunDescription = {
	run_id: string
	created_at: string
	rows: Record<string, number>
}

/** A refusal of the test audience, with what it answered. */
export class TestAudienceRequestError extends Error {
	constructor(
		readonly status: number,
		readonly body: unknown,
		route: string,
	) {
		super(`${route} answered ${status}: ${JSON.stringify(body)}`)
		this.name = 'TestAudienceRequestError'
	}
}

type Method = 'DELETE' | 'GET' | 'PATCH' | 'POST'

/**
 * The E2E suite's side of the test audience: plain HTTP against the API,
 * with the stage's key. It opens runs and sweeps; a run's own calls go
 * through the `TestRunClient` it returns.
 */
export class TestAudienceClient {
	constructor(private readonly options: TestAudienceClientOptions) {}

	async request<T>(
		method: Method,
		path: string,
		options: {
			body?: unknown
			headers?: Record<string, string>
		} = {},
	): Promise<T> {
		const route = `${method} ${BASE_PATH}${path}`
		const response = await fetch(
			`${this.options.apiUrl.replace(/\/+$/u, '')}${BASE_PATH}${path}`,
			{
				body:
					options.body === undefined ? undefined : JSON.stringify(options.body),
				headers: {
					[TEST_API_KEY_HEADER]: this.options.apiKey,
					'content-type': 'application/json',
					...options.headers,
				},
				method,
			},
		)
		const text = await response.text()
		const body: unknown = text === '' ? undefined : JSON.parse(text)

		if (!response.ok) {
			throw new TestAudienceRequestError(response.status, body, route)
		}

		return body as T
	}

	async openRun(): Promise<TestRunClient> {
		const opened = await this.request<TestRunOpened>('POST', '/runs')

		return this.run({
			address_domain: opened.address_domain,
			address_prefix: opened.address_prefix,
			phone_country: opened.phone_country,
			phone_prefixes: opened.phone_prefixes,
			phone_taken: opened.phone_taken,
			run_id: opened.run_id,
		})
	}

	/**
	 * Refuses to start a suite whose run the product routes do not see: an
	 * edge that drops the headers would make its writes real data. The path is
	 * no route of the product; the API names the run back whatever it answers.
	 */
	async assertRunIsSeen(runId: string): Promise<void> {
		const response = await fetch(
			`${this.options.apiUrl.replace(/\/+$/u, '')}/api/v1/test-run-probe`,
			{
				headers: {
					[TEST_API_KEY_HEADER]: this.options.apiKey,
					[TEST_RUN_HEADER]: runId,
				},
				method: 'POST',
			},
		)

		await response.body?.cancel()

		if (response.headers.get(TEST_RUN_HEADER) !== runId) {
			throw new Error(
				`${this.options.apiUrl} does not see the run a request names: its edge must forward x-test-run-id and x-api-key to the API and x-test-run-id back, and the API must run @turystack/nestjs-testing 2 or later`,
			)
		}
	}

	/** A client for a run already open — the one a global setup provided. */
	run(handle: TestRunHandle): TestRunClient {
		return new TestRunClient(this, handle)
	}

	/**
	 * Runs the Test Sweeper: every run older than the cut, and every provider
	 * by mark. A sweep that left anything for the next one rejects with a
	 * `TestAudienceRequestError` of `500 testing.sweep_incomplete`, its body
	 * the same report beside the code.
	 */
	sweep(options: { olderThanHours?: number } = {}): Promise<TestSweepReport> {
		return this.request<TestSweepReport>('POST', '/sweeps', {
			body: {
				older_than_hours: options.olderThanHours,
			},
		})
	}
}

/** One run: its tenants, its seed, its ledger, its cleanup. */
export class TestRunClient {
	readonly runId: string

	constructor(
		private readonly audience: TestAudienceClient,
		readonly handle: TestRunHandle,
	) {
		this.runId = handle.run_id
	}

	/**
	 * An address of the run: `e2e+<stage>-<run_id>-<label>@<domain>`. A person
	 * the product creates at it — a sign-up, an invitation accepted — is the
	 * run's, so its mail is readable (`lastMessage`) and the cleanup removes
	 * it. `label` is lowercase letters, digits and dashes.
	 */
	address(label: string): string {
		const cleaned = label
			.toLowerCase()
			.replace(/[^a-z0-9]+/gu, '-')
			.replace(/^-+|-+$/gu, '')
			.slice(0, 40)

		return `${testLocalPart(this.handle.address_prefix, cleaned === '' ? 'person' : cleaned)}@${this.handle.address_domain}`
	}

	/** `us`: the country of every number of the run's range, as a sign-up form asks it. */
	get phoneCountry(): string {
		return this.handle.phone_country ?? 'us'
	}

	/** How many numbers the run's range holds: 4000. */
	get phoneCount(): number {
		return (this.handle.phone_prefixes?.length ?? 0) * TEST_PHONES_PER_PREFIX
	}

	/**
	 * The `index`-th number of the run's range (`0` to `phoneCount - 1`),
	 * E.164: `+1 <area> 555-01XX`, reserved for fiction, the same for the
	 * same run every time. The test mailbox reads what the product sent to
	 * any of them — a sign-up's code, a phone change's — before anybody
	 * holds it.
	 */
	phoneAt(index: number): string {
		const prefixes = this.handle.phone_prefixes

		if (!prefixes || prefixes.length === 0) {
			throw new Error(
				`the run ${this.runId} came with no phone range: the API's test audience predates it`,
			)
		}

		return testPhoneAt(prefixes, index)
	}

	/**
	 * A number of the run's range no other call of this execution handed,
	 * nor any other run open on this machine — the product holds a phone for
	 * one account only, so each sign-up or phone change takes a new one, and
	 * runs opened together may share a range. The number is claimed on this
	 * machine's temporary folder (`phoneClaimsDirectory`), and `cleanup()`
	 * releases the run's claims. A number a person already held when the run
	 * opened (`phone_taken`) is never handed.
	 */
	phone(): string {
		const taken = new Set(this.handle.phone_taken ?? [])

		mkdirSync(phoneClaimsDirectory(), {
			recursive: true,
		})

		for (
			let index = nextPhoneIndex.get(this.runId) ?? 0;
			index < this.phoneCount;
			index += 1
		) {
			const phone = this.phoneAt(index)

			if (taken.has(phone) || !claimPhone(this.runId, phone)) {
				continue
			}

			nextPhoneIndex.set(this.runId, index + 1)

			return phone
		}

		throw new Error(
			`the run ${this.runId} handed every number of its phone range (${this.phoneCount})`,
		)
	}

	/** Every message the product sent to an address of the run (or a contact of one of its people), oldest first. */
	async messagesTo(to: string): Promise<TestMessage[]> {
		const answered = await this.audience.request<{
			messages: string[]
		}>('GET', `/runs/${this.runId}/messages?to=${encodeURIComponent(to)}`)

		return answered.messages.map(
			(message) => JSON.parse(message) as TestMessage,
		)
	}

	/** The last message sent to the address — of one template (`iam.code`) when given — or undefined. */
	async lastMessage<TMessage extends TestMessage = TestMessage>(
		to: string,
		template?: string,
	): Promise<TMessage | undefined> {
		const messages = await this.messagesTo(to)

		const matching = messages.filter(
			(message) => template === undefined || message.template === template,
		)

		return matching[matching.length - 1] as TMessage | undefined
	}

	/**
	 * The rows of a table whose columns hold the values — one, or any of a
	 * list — that the run may see: its own, and global rows (a permission of
	 * the catalogue, a role the product ships).
	 */
	async findRows<TRow extends Record<string, unknown>>(
		table: string,
		where: Record<string, string | readonly string[]>,
	): Promise<TRow[]> {
		const search = new URLSearchParams()

		for (const [column, value] of Object.entries(where)) {
			for (const each of typeof value === 'string'
				? [
						value,
					]
				: value) {
				search.append(column, each)
			}
		}

		const found = await this.audience.request<{
			rows: TRow[]
		}>('GET', `/rows/${table}?${search}`, {
			headers: {
				[TEST_RUN_HEADER]: this.runId,
			},
		})

		return found.rows
	}

	/** One row of the run, through its real repository. */
	readRow<TRow extends Record<string, unknown>>(
		table: string,
		id: string,
	): Promise<TRow> {
		return this.audience.request<TRow>('GET', `/rows/${table}/${id}`, {
			headers: {
				[TEST_RUN_HEADER]: this.runId,
			},
		})
	}

	/**
	 * Changes one row of the run through its real repository — a state the
	 * product cannot reach from the outside (an account a provider created,
	 * with no password). The row stays the run's: its tenant, its person and
	 * what it points at are checked again as a seed's are.
	 */
	changeRow<TRow extends Record<string, unknown>>(
		table: string,
		id: string,
		changes: Record<string, unknown>,
	): Promise<TRow> {
		return this.audience.request<TRow>('PATCH', `/rows/${table}/${id}`, {
			body: {
				changes,
			},
			headers: {
				[TEST_RUN_HEADER]: this.runId,
			},
		})
	}

	/** Removes one row of the run the way the product removes it (soft delete). */
	async removeRow(table: string, id: string): Promise<void> {
		await this.audience.request('DELETE', `/rows/${table}/${id}`, {
			headers: {
				[TEST_RUN_HEADER]: this.runId,
			},
		})
	}

	describe(): Promise<TestRunDescription> {
		return this.audience.request<TestRunDescription>(
			'GET',
			`/runs/${this.runId}`,
		)
	}

	/**
	 * A tenant of the run — organization and owner — created through the
	 * product's use-cases, with no message to wait for. `attributes` asks the
	 * project's factory for something other than its default (a person with no
	 * organization, a profile); given the `transactionId` of an authorization
	 * in progress, the owner completes it and `redirect_to` is where to go
	 * next, as after a sign-in — the session without a code read from the
	 * mailbox.
	 */
	createTenant(
		label: string,
		options?: {
			transactionId?: string
		},
	): Promise<TestTenant>
	createTenant(
		label: string,
		options: {
			attributes: Record<string, unknown>
			transactionId?: string
		},
	): Promise<TestPerson | TestTenant>
	createTenant(
		label: string,
		options: {
			attributes?: Record<string, unknown>
			transactionId?: string
		} = {},
	): Promise<TestPerson | TestTenant> {
		return this.audience.request<TestPerson | TestTenant>(
			'POST',
			`/runs/${this.runId}/tenants`,
			{
				body: {
					label,
					...(options.attributes === undefined
						? {}
						: {
								attributes: options.attributes,
							}),
					...(options.transactionId === undefined
						? {}
						: {
								transaction_id: options.transactionId,
							}),
				},
			},
		)
	}

	/**
	 * Freezes tenants and people of the run a shared scenario reads: from
	 * then on a write of the run acting as one of those people, or inside one
	 * of those tenants, answers `409 testing.frozen_scenario`.
	 */
	freeze(frozen: Partial<TestRunFrozen>): Promise<TestRunFrozen> {
		return this.audience.request<TestRunFrozen>(
			'POST',
			`/runs/${this.runId}/frozen`,
			{
				body: {
					organization_ids: frozen.organization_ids ?? [],
					user_ids: frozen.user_ids ?? [],
				},
			},
		)
	}

	/**
	 * A platform operator of the run, through the product: a person at the
	 * run's address (`label` names it, so keep it apart from the tenants'),
	 * with a platform role in the platform organization, removed by the
	 * cleanup. Given the `transaction_id` of an authorization in progress,
	 * the operator completes it, and `redirect_to` is where the browser — or
	 * the API suite — goes next, as after a sign-in.
	 *
	 * Given `keys`, the operator holds those and no other — a run-scoped
	 * platform role of their own, each key of the platform audience (an
	 * unknown one, or one of a customer's audience, answers 400). The same
	 * label is the same person: asked again with other keys, the audience
	 * answers `409 testing.operator_keys_conflict` — use another label.
	 */
	createOperator(
		label: string,
		options: {
			keys?: readonly string[]
			transactionId?: string
		} = {},
	): Promise<TestOperator> {
		return this.audience.request<TestOperator>(
			'POST',
			`/runs/${this.runId}/operators`,
			{
				body: {
					label,
					...(options.keys === undefined
						? {}
						: {
								keys: [
									...options.keys,
								],
							}),
					transaction_id: options.transactionId,
				},
			},
		)
	}

	/**
	 * Roda uma factory do projeto pelo nome
	 * (`POST /test/runs/{run_id}/factories/{name}:run`): um estado que o
	 * projeto monta pelas próprias operações de domínio e que a rodada não
	 * alcança pelas rotas do produto. `input` é o corpo que a factory valida;
	 * a resposta é o que ela respondeu. Nome desconhecido, ou `prd`:
	 * `404 testing.factory_unknown`; o que ela toca fora da rodada: `403`;
	 * num cenário congelado: `409`.
	 */
	factory<TOutput extends Record<string, unknown> = Record<string, unknown>>(
		name: string,
		input: Record<string, unknown>,
	): Promise<TOutput> {
		return this.audience.request<TOutput>(
			'POST',
			`/runs/${this.runId}/factories/${encodeURIComponent(name)}:run`,
			{
				body: input,
			},
		)
	}

	/** Rows in one table, through its real repository; recorded in the run. */
	async seed<TRow extends Record<string, unknown>>(
		table: string,
		rows: Record<string, unknown>[],
	): Promise<TRow[]> {
		const created = await this.audience.request<{
			rows: TRow[]
		}>('POST', `/seed/${table}`, {
			body: {
				rows,
			},
			headers: {
				[TEST_RUN_HEADER]: this.runId,
			},
		})

		return created.rows
	}

	/** Rows a job wrote, so the cleanup finds them. */
	async track(entries: TestRunEntry[]): Promise<void> {
		await this.audience.request('POST', `/runs/${this.runId}/ledger`, {
			body: {
				entries,
			},
		})
	}

	/**
	 * Removes everything the run created — and the numbers this machine
	 * handed it (`phone()`). Calling it twice removes nothing the second time.
	 */
	async cleanup(): Promise<TestRunCleanupReport> {
		const report = await this.audience.request<TestRunCleanupReport>(
			'DELETE',
			`/runs/${this.runId}`,
		)

		releasePhoneClaims(this.runId)
		nextPhoneIndex.delete(this.runId)
		forgetSharedFixtures(this.runId)

		return report
	}
}
