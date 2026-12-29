import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'

import {
	ApiClient,
	cookiesOf,
	expectFailure,
	expectSuccess,
	invalid,
} from '@/e2e/api-client.js'
import { ProductionEdgeRefusal } from '@/e2e/production-edge.js'
import type { StageTarget } from '@/e2e/stage-target.js'

function target(stage: StageTarget['stage']): StageTarget {
	return {
		apiKey: 'key',
		apiUrl: 'https://api.dev.acme.com',
		origins: {},
		stage,
	}
}

afterEach(() => {
	vi.unstubAllGlobals()
})

describe('the API client of the E2E suite', () => {
	it('sends the request as built — header, query, JSON body — and answers status, body and every cookie set', async () => {
		const fetch = vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						role_id: 'r1',
					}),
					{
						headers: [
							[
								'content-type',
								'application/json',
							],
							[
								'set-cookie',
								'session=abc; Path=/',
							],
							[
								'set-cookie',
								'refresh=d%20e; Path=/',
							],
						],
						status: 201,
					},
				),
		)

		vi.stubGlobal('fetch', fetch)

		const created = await new ApiClient(target('dev'))
			.post('/api/v1/console/roles')
			.set('Authorization', 'Bearer token')
			.query({
				limit: 50,
				omitted: undefined,
			})
			.send({
				name: 'Atendimento',
			})
			.expect(201)
		const [url, init] = fetch.mock.calls[0] as unknown as [
			URL,
			RequestInit,
		]

		expect(String(url)).toBe(
			'https://api.dev.acme.com/api/v1/console/roles?limit=50',
		)
		expect(init).toMatchObject({
			body: '{"name":"Atendimento"}',
			headers: {
				authorization: 'Bearer token',
				'content-type': 'application/json',
			},
			method: 'POST',
			redirect: 'manual',
		})
		expect(created.body).toEqual({
			role_id: 'r1',
		})
		expect(cookiesOf(created)).toEqual({
			refresh: 'd e',
			session: 'abc',
		})
	})

	it('sends a raw body as the exact bytes, never serialized again, with only the content-type set', async () => {
		const fetch = vi.fn(async () => Response.json({}))

		vi.stubGlobal('fetch', fetch)

		const signed = '{"id":"evt_1",  "object":"event"}'

		await new ApiClient(target('dev'))
			.post('/api/v1/webhooks/stripe')
			.set('stripe-signature', 't=1,v1=ab')
			.sendRaw(signed)
		await new ApiClient(target('dev'))
			.post('/api/v1/webhooks/stripe')
			.set('content-type', 'application/json')
			.sendRaw('not json at all')

		const [[, raw], [, garbage]] = fetch.mock.calls as unknown as [
			URL,
			RequestInit,
		][]

		expect(raw).toMatchObject({
			body: signed,
			headers: {
				'stripe-signature': 't=1,v1=ab',
			},
		})
		expect(raw?.headers).not.toHaveProperty('content-type')
		expect(garbage).toMatchObject({
			body: 'not json at all',
			headers: {
				'content-type': 'application/json',
			},
		})
	})

	it("names the run on every product route — never on the test audience's — and lets a header the test sets win", async () => {
		const fetch = vi.fn(
			async () =>
				new Response('', {
					status: 200,
				}),
		)

		vi.stubGlobal('fetch', fetch)

		const runId = 'e2e-202611231200-1a2b3c4d'
		const client = new ApiClient(target('dev'), runId)
		const headersOf = (call: number) =>
			(
				fetch.mock.calls[call] as unknown as [
					URL,
					RequestInit,
				]
			)[1].headers

		await client.post('/api/v1/auth/sign-up').send({})
		await client.get('/api/v1/test/runs/x')
		await client.get('/api/v1/testing-ground')
		await client.get('/api/v1/console/profile').set('X-Api-Key', 'own-key')
		await new ApiClient(target('dev')).get('/api/v1/console/profile')

		expect(headersOf(0)).toEqual({
			'content-type': 'application/json',
			'x-api-key': 'key',
			'x-test-run-id': runId,
		})
		expect(headersOf(1)).toEqual({})
		expect(headersOf(2)).toEqual({
			'x-api-key': 'key',
			'x-test-run-id': runId,
		})
		expect(headersOf(3)).toEqual({
			'x-api-key': 'own-key',
			'x-test-run-id': runId,
		})
		expect(headersOf(4)).toEqual({})
	})

	it('rejects a status other than the expected one with what the API answered', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				Response.json(
					{
						code: 'access.forbidden',
					},
					{
						status: 403,
					},
				),
			),
		)

		await expect(
			new ApiClient(target('dev')).get('/api/v1/console/profile').expect(200),
		).rejects.toThrow(/answered 403, expected 200: .*access\.forbidden/u)
	})

	it("refuses in prd a write that does not name the run before anything is sent, and lets the run's through", async () => {
		const fetch = vi.fn(
			async () =>
				new Response('', {
					status: 200,
				}),
		)

		vi.stubGlobal('fetch', fetch)

		const anyone = new ApiClient(target('prd'))
		const run = new ApiClient(target('prd'), 'e2e-202612211200-1a2b3c4d')

		await expect(anyone.post('/api/v1/console/roles')).rejects.toBeInstanceOf(
			ProductionEdgeRefusal,
		)
		await expect(
			run.post('/api/v1/console/roles').set('x-api-key', 'another'),
		).rejects.toBeInstanceOf(ProductionEdgeRefusal)
		expect(fetch).not.toHaveBeenCalled()

		await run.post('/api/v1/console/roles').expect(200)
		await anyone.get('/api/v1/console/profile').expect(200)
		// The test audience answers for itself: a suite proves it refuses there.
		await anyone.post('/api/v1/test/runs').expect(200)
		expect(fetch).toHaveBeenCalledTimes(3)
	})
})

describe('fetch of the run, for a generated SDK', () => {
	const runId = 'e2e-202612211200-1a2b3c4d'

	function stubFetch() {
		const fetch = vi.fn(
			async () =>
				new Response('', {
					status: 200,
				}),
		)

		vi.stubGlobal('fetch', fetch)

		return {
			fetch,
			initOf: (call: number) =>
				(
					fetch.mock.calls[call] as unknown as [
						unknown,
						RequestInit,
					]
				)[1],
		}
	}

	it("adds the run's headers on a product route of the target, keeps the SDK's own, and lets a header the call set win", async () => {
		const { fetch, initOf } = stubFetch()
		const client = new ApiClient(target('dev'), runId)

		await client.fetch('https://api.dev.acme.com/api/v1/member/orders?page=1', {
			body: '{}',
			headers: new Headers({
				Authorization: 'Bearer t',
				'content-type': 'application/json',
			}),
			method: 'post',
		})
		await client.fetch('https://api.dev.acme.com/api/v1/member/profile', {
			headers: {
				'X-Test-Run-Id': 'own-run',
			},
		})

		expect(String((fetch.mock.calls[0] as unknown[])[0])).toBe(
			'https://api.dev.acme.com/api/v1/member/orders?page=1',
		)
		expect(initOf(0)).toEqual({
			body: '{}',
			headers: {
				authorization: 'Bearer t',
				'content-type': 'application/json',
				'x-api-key': 'key',
				'x-test-run-id': runId,
			},
			method: 'POST',
			redirect: 'manual',
		})
		expect(initOf(1).headers).toEqual({
			'x-api-key': 'key',
			'x-test-run-id': 'own-run',
		})
	})

	it("never names the run on the test audience's routes, on another origin, or without a run", async () => {
		const { initOf } = stubFetch()

		await new ApiClient(target('dev'), runId).fetch(
			'https://api.dev.acme.com/api/v1/test/runs/x',
		)
		await new ApiClient(target('dev'), runId).fetch(
			'https://files.acme.com/api/v1/member/profile',
		)
		await new ApiClient(target('dev')).fetch(
			'https://api.dev.acme.com/api/v1/member/profile',
		)

		expect(initOf(0).headers).toEqual({})
		expect(initOf(1).headers).toEqual({})
		expect(initOf(2).headers).toEqual({})
	})

	it('takes a Request: its method, headers and URL', async () => {
		const { initOf } = stubFetch()

		await new ApiClient(target('dev'), runId).fetch(
			new Request('https://api.dev.acme.com/api/v1/member/orders', {
				headers: {
					authorization: 'Bearer r',
				},
				method: 'DELETE',
			}),
		)

		expect(initOf(0)).toMatchObject({
			headers: {
				authorization: 'Bearer r',
				'x-api-key': 'key',
				'x-test-run-id': runId,
			},
			method: 'DELETE',
		})
	})

	/** Two real servers, two origins: the API, and where it sends the client. */
	async function twoOrigins(status: number) {
		const received: {
			body: string
			headers: IncomingHttpHeaders
			method?: string
			server: string
			url?: string
		}[] = []
		const listen = async (
			server: string,
			answer: (url: string) => string | undefined,
		) => {
			const instance = createServer(async (request, response) => {
				let body = ''

				for await (const chunk of request) {
					body += String(chunk)
				}

				received.push({
					body,
					headers: request.headers,
					method: request.method,
					server,
					url: request.url,
				})
				const location = answer(request.url ?? '')
				response.writeHead(
					location === undefined ? 200 : status,
					location === undefined
						? {}
						: {
								location,
							},
				)
				response.end(server)
			})
			await new Promise<void>((resolve) =>
				instance.listen(0, '127.0.0.1', resolve),
			)

			return {
				close: () => new Promise((resolve) => instance.close(resolve)),
				url: `http://127.0.0.1:${(instance.address() as AddressInfo).port}`,
			}
		}
		const other = await listen('other', () => undefined)
		const api = await listen('api', (url) =>
			url === '/api/v1/loop'
				? '/api/v1/loop'
				: url === '/api/v1/here'
					? '/api/v1/there'
					: url === '/api/v1/there'
						? undefined
						: `${other.url}/landing`,
		)

		return {
			client: new ApiClient(
				{
					...target('dev'),
					apiUrl: api.url,
				},
				runId,
			),
			close: () =>
				Promise.all([
					api.close(),
					other.close(),
				]),
			received,
			url: api.url,
		}
	}

	it('follows a redirect to another origin without the key, the run or the session', async () => {
		const { client, close, received, url } = await twoOrigins(302)
		const response = await client.fetch(`${url}/api/v1/member/checkout`, {
			headers: {
				accept: 'text/html',
				authorization: 'Bearer t',
				cookie: 'session=1',
			},
			redirect: 'follow',
		})
		await close()

		expect(await response.text()).toBe('other')
		expect(received.map((each) => each.server)).toEqual([
			'api',
			'other',
		])
		expect(received[0]?.headers).toMatchObject({
			authorization: 'Bearer t',
			'x-api-key': 'key',
			'x-test-run-id': runId,
		})
		expect(received[1]?.headers).toMatchObject({
			accept: 'text/html',
		})

		for (const name of [
			'authorization',
			'cookie',
			'x-api-key',
			'x-test-run-id',
		]) {
			expect(received[1]?.headers).not.toHaveProperty(name)
		}
	})

	it('keeps the headers inside the API, and the body as the status asks', async () => {
		for (const [status, method, body] of [
			[
				303,
				'GET',
				'',
			],
			[
				307,
				'POST',
				'{"a":1}',
			],
		] as const) {
			const { client, close, received, url } = await twoOrigins(status)
			await client.fetch(
				new Request(`${url}/api/v1/here`, {
					body: '{"a":1}',
					headers: {
						authorization: 'Bearer t',
						'content-type': 'application/json',
					},
					method: 'POST',
				}),
				{
					redirect: 'follow',
				},
			)
			await close()

			expect(received[1]).toMatchObject({
				body,
				headers: {
					authorization: 'Bearer t',
					'x-api-key': 'key',
				},
				method,
				url: '/api/v1/there',
			})
			expect(received[1]?.headers['content-type']).toBe(
				status === 307 ? 'application/json' : undefined,
			)
		}
	})

	it('stops a redirect that never ends', async () => {
		const { client, close, url } = await twoOrigins(302)

		await expect(
			client.fetch(`${url}/api/v1/loop`, {
				redirect: 'follow',
			}),
		).rejects.toThrow('more than 20 redirects')
		await close()
	})

	it("refuses in prd a write that is not the run's before it leaves, and lets reads and the run's through", async () => {
		const { fetch } = stubFetch()
		const client = new ApiClient(target('prd'), runId)
		const anyone = new ApiClient(target('prd'))

		await expect(
			anyone.fetch('https://api.dev.acme.com/api/v1/member/orders', {
				method: 'POST',
			}),
		).rejects.toBeInstanceOf(ProductionEdgeRefusal)
		await expect(
			client.fetch(
				new Request('https://api.other.com/api/v1/member/orders/o1', {
					method: 'PATCH',
				}),
			),
		).rejects.toThrow(
			'PATCH https://api.other.com/api/v1/member/orders/o1 refused in prd',
		)
		expect(fetch).not.toHaveBeenCalled()

		await client.fetch('https://api.dev.acme.com/api/v1/member/orders', {
			method: 'POST',
		})
		await anyone.fetch('https://api.dev.acme.com/api/v1/member/orders')
		expect(fetch).toHaveBeenCalledTimes(2)
	})

	it("builds an SDK config: the target's API, results, the session's bearer and the run's fetch", async () => {
		const { initOf } = stubFetch()
		const client = new ApiClient(target('dev'), runId)
		const config = client.sdkConfig({
			access_token: 'tok',
		})

		expect(config).toEqual({
			baseURL: 'https://api.dev.acme.com',
			fetch: client.fetch,
			headers: {
				Authorization: 'Bearer tok',
			},
			returns: 'result',
		})
		expect(client.sdkConfig().headers).toEqual({})

		await config.fetch(`${config.baseURL}/api/v1/member/profile`)
		expect(initOf(0).headers).toEqual({
			'x-api-key': 'key',
			'x-test-run-id': runId,
		})
	})
})

describe('invalid', () => {
	const order = {
		items: [
			{
				quantity: 1,
				sku: 'a',
			},
		],
		name: 'Ada',
		seller: {
			email: 'ada@example.com',
			id: 's1',
		},
	}

	it('changes fields by dotted path, nested and in arrays, and leaves the original alone', () => {
		const changed = invalid(order, {
			'items.0.quantity': 0,
			name: 42,
			'seller.email': 'not-an-email',
		})

		expectTypeOf(changed).toEqualTypeOf<typeof order>()
		expect(changed).toEqual({
			items: [
				{
					quantity: 0,
					sku: 'a',
				},
			],
			name: 42,
			seller: {
				email: 'not-an-email',
				id: 's1',
			},
		})
		expect(order.seller.email).toBe('ada@example.com')
		expect(order.items[0]?.quantity).toBe(1)
		expect(order.name).toBe('Ada')
	})

	it('removes array items by their index in the input, leaving no hole', () => {
		const body = {
			items: [
				1,
				2,
				3,
			],
			lines: [
				{
					sku: 'a',
				},
				{
					sku: 'b',
				},
			],
		}

		expect(
			invalid(body, {
				omit: [
					'items.0',
					'items.1',
					'items.9',
					'lines.0',
					'lines.1.sku',
				],
			}),
		).toEqual({
			items: [
				3,
			],
			lines: [
				{},
			],
		})
		expect(body.items).toHaveLength(3)
	})

	it('removes the paths in omit, top level and nested, and creates a missing parent for a change', () => {
		const changed = invalid(order, {
			'address.city': 'X',
			omit: [
				'name',
				'seller.email',
				'missing.deep',
			],
		})

		expect(changed).toEqual({
			address: {
				city: 'X',
			},
			items: order.items,
			seller: {
				id: 's1',
			},
		})
		expect(changed.items).not.toBe(order.items)
		expect(order).toHaveProperty('name', 'Ada')
	})
})

describe('expectSuccess and expectFailure', () => {
	type Read =
		| {
				data: {
					id: string
				}
				ok: true
				response: Response
				status: 200
		  }
		| {
				error: {
					code: 'order_not_found'
				}
				ok: false
				response: Response
				status: 404
		  }
		| {
				error: {
					code: string
					message: string
				}
				ok: false
				response: Response
				status: 400
		  }

	const response = new Response()
	// Typed as the whole union, as an SDK call answers it.
	const found = {
		data: {
			id: 'o1',
		},
		ok: true,
		response,
		status: 200,
	} as Read
	const missing = {
		error: {
			code: 'order_not_found',
		},
		ok: false,
		response,
		status: 404,
	} as Read
	const refused = {
		error: {
			code: 'validation.failed',
			message: 'quantity',
		},
		ok: false,
		response,
		status: 400,
	} as Read

	it('answers the body of a success with the expected status', () => {
		const body = expectSuccess(found, 200)

		expect(body.id).toBe('o1')
	})

	it('shows the error the API answered when a success was expected', () => {
		expect(() => expectSuccess(missing, 200)).toThrow(
			/expected a 200 success, the call answered 404: .*order_not_found/,
		)
	})

	it('refuses a success with another status', () => {
		const created = {
			...found,
			status: 201,
		} as unknown as Read

		expect(() => expectSuccess(created, 200)).toThrow(
			/expected a 200 success, the call answered 201/,
		)
	})

	it('answers the failure, narrowed, when the status and the code match', () => {
		const failure = expectFailure(missing, 404, 'order_not_found')

		expectTypeOf(failure.error.code).toEqualTypeOf<'order_not_found'>()
		expect(failure.error.code).toBe('order_not_found')
		expect(expectFailure(refused, 400).error.message).toBe('quantity')
	})

	it('fails on a success, naming what it answered', () => {
		expect(() => expectFailure(found, 404)).toThrow(
			'expected a 404 failure, the call succeeded with 200: {"id":"o1"}',
		)
	})

	it('fails on another status', () => {
		expect(() => expectFailure(refused, 404)).toThrow(
			'expected a 404 failure, the call failed with 400: {"code":"validation.failed","message":"quantity"}',
		)
	})

	it('fails on another code', () => {
		expect(() => expectFailure(refused, 400, 'order.locked')).toThrow(
			'expected the 400 failure order.locked, the call failed with validation.failed',
		)
		expect(() =>
			expectFailure(
				{
					error: 'gateway down',
					ok: false,
					status: 502,
				},
				502,
				'x',
			),
		).toThrow('the call failed with undefined: gateway down')
	})

	it('limits the status and the code to the failures the result declares', () => {
		// @ts-expect-error 200 is the success, not a failure
		expect(() => expectFailure(found, 200)).toThrow()
		// @ts-expect-error 409 is not a status the operation declares
		expect(() => expectFailure(missing, 409)).toThrow()
		// @ts-expect-error the 404 declares only order_not_found
		expect(() => expectFailure(missing, 404, 'other')).toThrow()
	})
})
