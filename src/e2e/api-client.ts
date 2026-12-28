import {
	TEST_API_KEY_HEADER,
	TEST_RUN_HEADER,
} from '@/test-audience.constants.js'

import { assertWithinProductionEdge } from '@/e2e/production-edge.js'
import type { StageTarget } from '@/e2e/stage-target.js'

/** A route of the test audience (`/api/v1/test/…`): the run's headers are never added there. */
const TEST_AUDIENCE_PATH = /^\/api\/v\d+\/test(?:\/|$)/u

/**
 * A body as a test reads it: JSON, by path (`read.body.user.user_id`). The
 * route's contract types it where the test needs a type.
 */
// biome-ignore lint/suspicious/noExplicitAny: a test reads the answered JSON by path; its shape is the contract's, asserted by the test.
export type ApiBody = any

export type ApiMethod = 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT'

/**
 * What the API answered: the status, the body (parsed when it is JSON, the
 * text otherwise), and the headers by lowercase name — `set-cookie` as the
 * list of every cookie the response set.
 */
export type ApiResponse<TBody = ApiBody> = {
	body: TBody
	headers: Record<string, string | string[] | undefined> & {
		'set-cookie'?: string[]
	}
	status: number
	text: string
}

/**
 * What a generated SDK (`@turystack/openapi-sdk`) takes to speak to the
 * target in a test: `createMember(e2eSdk(session))`. Structural, so this
 * library depends on no SDK; it is assignable to the SDK's
 * `ClientConfig<'result'>`.
 */
export type E2eSdkConfig = {
	baseURL: string
	fetch: (
		input: string | URL | Request,
		init?: RequestInit,
	) => Promise<Response>
	headers: Record<string, string>
	returns: 'result'
}

/**
 * One request to the API, built before it is sent: `.set()` a header,
 * `.query()` the search parameters, `.send()` a JSON body — or `.sendRaw()`
 * the exact bytes a signed webhook is checked against — `.expect()` the
 * status. It is sent when awaited, and a status other than the expected one
 * rejects with what the API answered, so a failing case reads its body.
 *
 * In `prd` a write outside the production edge never leaves: it rejects with
 * `ProductionEdgeRefusal` before anything is sent.
 */
export class ApiRequest<TBody = ApiBody>
	implements PromiseLike<ApiResponse<TBody>>
{
	private readonly headers: Record<string, string> = {}
	private readonly search = new URLSearchParams()
	private body: unknown
	private isRaw = false
	private expectedStatus: number | undefined

	constructor(
		private readonly client: ApiClient,
		readonly method: ApiMethod,
		readonly path: string,
	) {}

	/** A header of the request: `.set('Authorization', 'Bearer …')`. */
	set(name: string, value: string): this {
		this.headers[name.toLowerCase()] = value

		return this
	}

	/** Search parameters; an undefined value is left out. */
	query(values: Record<string, boolean | number | string | undefined>): this {
		for (const [key, value] of Object.entries(values)) {
			if (value !== undefined) {
				this.search.set(key, String(value))
			}
		}

		return this
	}

	/** The JSON body. */
	send(body: unknown): this {
		this.body = body
		this.isRaw = false

		return this
	}

	/**
	 * The body as these exact bytes, never serialized again: what a signed
	 * webhook is checked against (Stripe signs the raw payload). No
	 * content-type is assumed; `.set()` one when the route needs it.
	 */
	sendRaw(body: string | Uint8Array): this {
		this.body = body
		this.isRaw = true

		return this
	}

	/** The status the request must answer; any other rejects with the response. */
	expect(status: number): this {
		this.expectedStatus = status

		return this
	}

	// biome-ignore lint/suspicious/noThenProperty: a request is sent when awaited, as Supertest's is: `await api.get(path).expect(200)`.
	then<TResult1 = ApiResponse<TBody>, TResult2 = never>(
		onFulfilled?:
			| ((value: ApiResponse<TBody>) => TResult1 | PromiseLike<TResult1>)
			| null,
		onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
	): Promise<TResult1 | TResult2> {
		return this.dispatch().then(onFulfilled, onRejected)
	}

	private async dispatch(): Promise<ApiResponse<TBody>> {
		const response = await this.client.send<TBody>({
			body: this.body,
			headers: this.headers,
			isRaw: this.isRaw,
			method: this.method,
			path: this.path,
			search: this.search,
		})

		if (
			this.expectedStatus !== undefined &&
			response.status !== this.expectedStatus
		) {
			throw new Error(
				`${this.method} ${this.path} answered ${response.status}, expected ${this.expectedStatus}: ${response.text.slice(0, 2000)}`,
			)
		}

		return response
	}
}

const MAX_REDIRECTS = 20
const REDIRECT_STATUSES = new Set([
	301,
	302,
	303,
	307,
	308,
])
/** What says who is calling: never repeated to another origin. */
const ORIGIN_HEADERS = [
	'authorization',
	'cookie',
	'proxy-authorization',
	TEST_API_KEY_HEADER,
	TEST_RUN_HEADER,
]

/**
 * The product's API as a client outside it sees it: plain HTTP to the API of
 * the target — a stage, or the app the local target started — with no
 * redirect followed (an authorization answers 302, and the suite reads where
 * it points). Every E2E test speaks to the API through it, and nothing else:
 * no module of the app, no database.
 *
 * Given the run, every request to a product route carries it —
 * `x-test-run-id` and the stage's key in `x-api-key` — so the API writes
 * what the request creates as the run's (`is_test`) and marks what it
 * emails. A header the test sets itself wins; the test audience's own
 * routes (`/api/v1/test/…`) never get them.
 *
 * In `prd` a write whose route is not one of `productionWriteRoutes` is
 * refused before it leaves (`ProductionEdgeRefusal`): the production smoke
 * reads, and signs in.
 *
 * @example
 * ```ts
 * const api = apiClient()
 *
 * const read = await api
 *   .get('/api/v1/console/profile')
 *   .set('Authorization', `Bearer ${owner.access_token}`)
 *   .expect(200)
 * ```
 */
export class ApiClient {
	constructor(
		readonly target: StageTarget,
		private readonly productionWriteRoutes: readonly string[],
		/** The run every product request names; none, and the requests are anyone's. */
		readonly runId?: string,
	) {}

	/** The headers that make a request the run's, for a product route. */
	private runHeadersOf(path: string): Record<string, string> {
		const pathname = new URL(path, 'http://api.invalid').pathname

		if (this.runId === undefined || TEST_AUDIENCE_PATH.test(pathname)) {
			return {}
		}

		return {
			[TEST_API_KEY_HEADER]: this.target.apiKey,
			[TEST_RUN_HEADER]: this.runId,
		}
	}

	/**
	 * `fetch` as the run sends it, for anything that takes a `fetch` — a
	 * generated SDK (`createMember({ fetch: api.fetch })`). The same rules as
	 * every request of this client: the production edge refuses a write
	 * before it leaves, a product route of the target's API gets the run's
	 * headers unless the request set them itself, and no redirect is
	 * followed unless the call asks. Another origin never gets the run's
	 * headers: the stage's key stays with its API.
	 */
	readonly fetch = async (
		input: string | URL | Request,
		init: RequestInit = {},
	): Promise<Response> => {
		const request = input instanceof Request ? input : undefined
		const url = new URL(input instanceof Request ? input.url : input)
		const method = (init.method ?? request?.method ?? 'GET').toUpperCase()

		assertWithinProductionEdge(
			this.target,
			{
				method,
				path: url.href,
			},
			this.productionWriteRoutes,
		)

		const headers = new Headers(init.headers ?? request?.headers)

		if (init.redirect === 'follow') {
			return this.followRedirects(input, init, headers, method)
		}

		const isTargetApi = url.origin === new URL(this.target.apiUrl).origin

		if (isTargetApi) {
			for (const [name, value] of Object.entries(
				this.runHeadersOf(url.pathname),
			)) {
				if (!headers.has(name)) {
					headers.set(name, value)
				}
			}
		}

		return fetch(input, {
			redirect: 'manual',
			...init,
			headers: Object.fromEntries(headers),
			method,
		})
	}

	/**
	 * Follows the redirects one request at a time, so each hop is a request of
	 * this client: the production edge sees it, and another origin gets
	 * neither the stage's key nor the session. The platform's own `follow`
	 * repeats every header but the session's wherever the redirect points.
	 */
	private async followRedirects(
		input: string | URL | Request,
		init: RequestInit,
		headers: Headers,
		method: string,
	): Promise<Response> {
		const request = input instanceof Request ? input : undefined
		let url = new URL(input instanceof Request ? input.url : input)
		let hop: RequestInit & {
			method: string
		} = {
			...init,
			body:
				init.body ??
				(request?.body ? await request.clone().arrayBuffer() : undefined),
			headers,
			method,
			redirect: 'manual',
			signal: init.signal ?? request?.signal,
		}

		for (let count = 0; count <= MAX_REDIRECTS; count += 1) {
			const response = await this.fetch(url, hop)
			const location = response.headers.get('location')

			if (!REDIRECT_STATUSES.has(response.status) || location === null) {
				return response
			}

			await response.body?.cancel()

			const next = new URL(location, url)
			const nextHeaders = new Headers(headers)

			if (next.origin !== url.origin) {
				for (const name of ORIGIN_HEADERS) {
					nextHeaders.delete(name)
				}
			}

			const isRead = hop.method === 'GET' || hop.method === 'HEAD'
			const becomesGet =
				!isRead &&
				(response.status === 303 ||
					(hop.method === 'POST' && response.status < 303))

			if (becomesGet) {
				for (const name of [
					'content-encoding',
					'content-language',
					'content-length',
					'content-location',
					'content-type',
				]) {
					nextHeaders.delete(name)
				}
			}

			headers = nextHeaders
			hop = {
				...hop,
				body: becomesGet ? undefined : hop.body,
				headers,
				method: becomesGet ? 'GET' : hop.method,
			}
			url = next
		}

		throw new Error(`more than ${MAX_REDIRECTS} redirects, the last to ${url}`)
	}

	/**
	 * The config of a generated SDK (`@turystack/openapi-sdk`) speaking to the
	 * target as this client does: its API, `returns: 'result'` so a test
	 * reads every status, the session's bearer token when there is one, and
	 * {@link ApiClient.fetch}.
	 */
	sdkConfig(session?: { access_token: string }): E2eSdkConfig {
		return {
			baseURL: this.target.apiUrl,
			fetch: this.fetch,
			headers: session
				? {
						Authorization: `Bearer ${session.access_token}`,
					}
				: {},
			returns: 'result',
		}
	}

	get<TBody = ApiBody>(path: string): ApiRequest<TBody> {
		return new ApiRequest<TBody>(this, 'GET', path)
	}

	post<TBody = ApiBody>(path: string): ApiRequest<TBody> {
		return new ApiRequest<TBody>(this, 'POST', path)
	}

	put<TBody = ApiBody>(path: string): ApiRequest<TBody> {
		return new ApiRequest<TBody>(this, 'PUT', path)
	}

	patch<TBody = ApiBody>(path: string): ApiRequest<TBody> {
		return new ApiRequest<TBody>(this, 'PATCH', path)
	}

	delete<TBody = ApiBody>(path: string): ApiRequest<TBody> {
		return new ApiRequest<TBody>(this, 'DELETE', path)
	}

	/** A request of any method: `api.request('POST', path)`. */
	request<TBody = ApiBody>(method: ApiMethod, path: string): ApiRequest<TBody> {
		return new ApiRequest<TBody>(this, method, path)
	}

	/** Sends one request as built. Called by `ApiRequest` when it is awaited. */
	async send<TBody>(request: {
		body: unknown
		headers: Record<string, string>
		/** The body goes as the bytes it is, with no content-type assumed. */
		isRaw?: boolean
		method: ApiMethod
		path: string
		search: URLSearchParams
	}): Promise<ApiResponse<TBody>> {
		// Checked before the URL is built, so a refused write fails on its own
		// path even when the path would not resolve; `fetch` checks it again.
		assertWithinProductionEdge(
			this.target,
			{
				method: request.method,
				path: request.path,
			},
			this.productionWriteRoutes,
		)

		const url = new URL(request.path, `${this.target.apiUrl}/`)

		for (const [key, value] of request.search) {
			url.searchParams.set(key, value)
		}

		const isJson = request.body !== undefined && request.isRaw !== true
		const response = await this.fetch(url, {
			body: isJson
				? JSON.stringify(request.body)
				: (request.body as string | Uint8Array | undefined),
			headers: {
				...(!isJson
					? {}
					: {
							'content-type': 'application/json',
						}),
				...request.headers,
			},
			method: request.method,
		})
		const text = await response.text()
		const json = response.headers.get('content-type')?.includes('json')
		const headers: ApiResponse['headers'] = {}

		for (const [name, value] of response.headers) {
			if (name !== 'set-cookie') {
				headers[name] = value
			}
		}

		const cookies = response.headers.getSetCookie()

		if (cookies.length > 0) {
			headers['set-cookie'] = cookies
		}

		return {
			body: (json && text !== '' ? JSON.parse(text) : text) as TBody,
			headers,
			status: response.status,
			text,
		}
	}
}

/** The cookies a response set, by name, decoded. */
export function cookiesOf(
	response: Pick<ApiResponse, 'headers'>,
): Record<string, string> {
	return Object.fromEntries(
		(response.headers['set-cookie'] ?? []).flatMap((cookie) => {
			const match = /^([^=]+)=([^;]*)/u.exec(cookie)

			return match?.[1] && match[2] !== undefined
				? [
						[
							match[1],
							decodeURIComponent(match[2]),
						],
					]
				: []
		}),
	)
}

type PlainRecord = Record<string, unknown>

function isPlainRecord(value: unknown): value is PlainRecord {
	if (typeof value !== 'object' || value === null) {
		return false
	}

	const prototype = Object.getPrototypeOf(value)

	return prototype === Object.prototype || prototype === null
}

/** Arrays and plain objects copied all the way down; anything else kept as is. */
function copyDeep<T>(value: T): T {
	if (Array.isArray(value)) {
		return value.map(copyDeep) as T
	}

	if (isPlainRecord(value)) {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				copyDeep(item),
			]),
		) as T
	}

	return value
}

/** The container a dotted path ends in, created on the way when missing. */
function parentOf(
	root: PlainRecord,
	path: string,
	create: boolean,
): {
	key: string
	parent: PlainRecord | undefined
} {
	const segments = path.split('.')
	const key = segments.pop() ?? path
	let parent: PlainRecord | undefined = root

	for (const segment of segments) {
		const next: unknown = parent[segment]

		if (typeof next === 'object' && next !== null) {
			parent = next as PlainRecord
		} else if (create) {
			const created: PlainRecord = {}

			parent[segment] = created
			parent = created
		} else {
			return {
				key,
				parent: undefined,
			}
		}
	}

	return {
		key,
		parent,
	}
}

/**
 * A copy of a valid input with fields changed or removed, typed as the input,
 * so a test sends what the contract refuses without a cast of its own:
 * `invalid(body, { 'seller.email': 'not-an-email', omit: ['name'] })`. A key
 * with dots reaches into nested objects (and arrays, by index); `omit`
 * removes paths, an array item included (`items.0`, by its index in the valid
 * input). The original is never changed.
 */
export function invalid<T>(
	valid: T,
	change: Partial<Record<keyof T | string, unknown>> & {
		omit?: string[]
	},
): T {
	const copy = copyDeep(valid) as unknown as PlainRecord
	const { omit = [], ...fields } = change as PlainRecord & {
		omit?: string[]
	}

	for (const [path, value] of Object.entries(fields)) {
		const { key, parent } = parentOf(copy, path, true)

		if (parent) {
			parent[key] = value
		}
	}

	// Every path is found before anything is removed, and items leave from the
	// last to the first: `items.0` and `items.1` are the two of the input.
	const removals = omit.map((path) => parentOf(copy, path, false))
	const itemsOf = new Map<unknown[], Set<number>>()

	for (const { key, parent } of removals) {
		if (Array.isArray(parent)) {
			const index = Number(key)

			if (Number.isInteger(index) && index >= 0 && index < parent.length) {
				itemsOf.set(parent, (itemsOf.get(parent) ?? new Set()).add(index))
			}
		} else if (parent) {
			delete parent[key]
		}
	}

	for (const [items, indexes] of itemsOf) {
		for (const index of [
			...indexes,
		].sort((left, right) => right - left)) {
			items.splice(index, 1)
		}
	}

	return copy as unknown as T
}

/** The successes of a generated SDK's `Result` (`ok: true`). */
type SuccessOf<R> = Extract<
	R,
	{
		data: unknown
		ok: true
		status: number
	}
>

/**
 * The pair of `expectFailure`: fails unless the result is a success with this
 * exact status, and answers its body, typed by the contract. A plain
 * assertion on the status would neither narrow the union nor show the error
 * the API answered.
 *
 * @example
 * ```ts
 * const page = expectSuccess(await member.order.list(), 200)
 * ```
 */
export function expectSuccess<
	R extends {
		ok: boolean
		status: number
	},
>(result: R, status: SuccessOf<R>['status']): SuccessOf<R>['data'] {
	const outcome = result as unknown as {
		data?: unknown
		error?: unknown
		ok: boolean
		status: number
	}

	if (!outcome.ok || outcome.status !== status) {
		throw new Error(
			`expected a ${status} success, the call answered ${outcome.status}: ${excerpt(outcome.ok ? outcome.data : outcome.error)}`,
		)
	}

	return outcome.data as SuccessOf<R>['data']
}

/** The failures of a generated SDK's `Result` (`ok: false`) answering `S`. */
type FailureWith<R, S> = R extends {
	ok: false
	status: infer Status
}
	? S extends Status
		? R
		: never
	: never

/** The `code` an error body declares, or any string when it declares none. */
type FailureCode<F> = F extends {
	error: {
		code: infer Code extends string
	}
}
	? Code
	: string

function excerpt(value: unknown): string {
	const text = typeof value === 'string' ? value : JSON.stringify(value)

	return (text ?? String(value)).slice(0, 2000)
}

/**
 * Fails unless a generated SDK's result (`returns: 'result'`) is a failure
 * with this status — and, given one, this `error.code`. `status` is limited to
 * the failures the operation declares. Answers the failure, narrowed, so the
 * test goes on reading its body.
 *
 * @example
 * ```ts
 * const created = await member.order.create({ body: invalid(order, { quantity: 0 }) })
 *
 * expectFailure(created, 400)
 * expectFailure(await member.order.get({ path: { id } }), 404, 'order_not_found')
 * ```
 */
export function expectFailure<
	R extends {
		ok: boolean
		status: number
	},
	S extends Extract<
		R,
		{
			ok: false
		}
	>['status'],
>(
	result: R,
	status: S,
	code?: FailureCode<FailureWith<R, S>>,
): FailureWith<R, S> {
	const outcome = result as unknown as {
		data?: unknown
		error?: unknown
		ok: boolean
		status: number
	}

	if (outcome.ok) {
		throw new Error(
			`expected a ${status} failure, the call succeeded with ${outcome.status}: ${excerpt(outcome.data)}`,
		)
	}

	if (outcome.status !== status) {
		throw new Error(
			`expected a ${status} failure, the call failed with ${outcome.status}: ${excerpt(outcome.error)}`,
		)
	}

	if (code !== undefined) {
		const answered = (
			outcome.error as {
				code?: unknown
			} | null
		)?.code

		if (answered !== code) {
			throw new Error(
				`expected the ${status} failure ${code}, the call failed with ${String(answered)}: ${excerpt(outcome.error)}`,
			)
		}
	}

	return result as unknown as FailureWith<R, S>
}
