import type { CallHandler, ExecutionContext } from '@nestjs/common'
import { runWithContext } from '@turystack/nestjs-context'
import { lastValueFrom, of } from 'rxjs'
import { describe, expect, it, vi } from 'vitest'

import { TestFrozenScenarioException } from '@/test-audience.exceptions.js'
import type { ResolvedTestAudienceOptions } from '@/test-audience.types.js'

import { runInTestRun } from '@/context/test-run-context.js'
import { TestRunFrozenInterceptor } from '@/frozen/test-run-frozen.interceptor.js'
import type { TestRunLedger } from '@/ledger/test-run-ledger.js'

const RUN_ID = 'e2e-202612130100-0a1b2c3d'

const options = {
	model: {
		tenantTable: 'organization',
		userTable: 'user',
	},
} as ResolvedTestAudienceOptions

function interceptorOver(frozen: Record<string, string[]>) {
	const frozenOf = vi.fn(async (_runId: string, table: string, ids: string[]) =>
		ids.filter((id) => (frozen[table] ?? []).includes(id)),
	)
	const interceptor = new TestRunFrozenInterceptor(options, {
		frozenOf,
	} as unknown as TestRunLedger)

	return {
		frozenOf,
		interceptor,
	}
}

function httpContext(method: string): ExecutionContext {
	return {
		switchToHttp: () => ({
			getRequest: () => ({
				method,
			}),
		}),
	} as unknown as ExecutionContext
}

function handler() {
	const handle = vi.fn(() => of('written'))

	return {
		handle,
		next: {
			handle,
		} as CallHandler,
	}
}

/** The request as the app runs it: its context, the actor the guard set, inside the run. */
function asRequest<T>(
	actor:
		| {
				id: string
				organizationId?: string
		  }
		| undefined,
	work: () => Promise<T>,
	inRun = true,
): Promise<T> {
	return runWithContext(
		{
			actor,
			correlationId: 'request',
		},
		() => (inRun ? runInTestRun(RUN_ID, work) : work()),
	)
}

describe('TestRunFrozenInterceptor', () => {
	it('refuses a write by a person of a frozen scenario, before the controller runs', async () => {
		const { frozenOf, interceptor } = interceptorOver({
			user: [
				'usr_frozen',
			],
		})
		const { handle, next } = handler()

		await expect(
			asRequest(
				{
					id: 'usr_frozen',
				},
				() => lastValueFrom(interceptor.intercept(httpContext('POST'), next)),
			),
		).rejects.toBeInstanceOf(TestFrozenScenarioException)
		expect(handle).not.toHaveBeenCalled()
		expect(frozenOf).toHaveBeenCalledWith(RUN_ID, 'user', [
			'usr_frozen',
		])
	})

	it('refuses a write acting inside a frozen tenant, whoever the person', async () => {
		const { interceptor } = interceptorOver({
			organization: [
				'org_frozen',
			],
		})
		const { handle, next } = handler()

		await expect(
			asRequest(
				{
					id: 'usr_own',
					organizationId: 'org_frozen',
				},
				() => lastValueFrom(interceptor.intercept(httpContext('PATCH'), next)),
			),
		).rejects.toMatchObject({
			code: 'testing.frozen_scenario',
		})
		expect(handle).not.toHaveBeenCalled()
	})

	it('lets a write of a tenant of its own through', async () => {
		const { interceptor } = interceptorOver({
			organization: [
				'org_frozen',
			],
			user: [
				'usr_frozen',
			],
		})
		const { next } = handler()

		await expect(
			asRequest(
				{
					id: 'usr_own',
					organizationId: 'org_own',
				},
				() => lastValueFrom(interceptor.intercept(httpContext('DELETE'), next)),
			),
		).resolves.toBe('written')
	})

	it('lets every read of a frozen scenario through, without asking the ledger', async () => {
		const { frozenOf, interceptor } = interceptorOver({
			user: [
				'usr_frozen',
			],
		})
		const { next } = handler()

		await expect(
			asRequest(
				{
					id: 'usr_frozen',
				},
				() => lastValueFrom(interceptor.intercept(httpContext('GET'), next)),
			),
		).resolves.toBe('written')
		expect(frozenOf).not.toHaveBeenCalled()
	})

	it('lets an anonymous request and a request outside a run through', async () => {
		const { frozenOf, interceptor } = interceptorOver({
			user: [
				'usr_frozen',
			],
		})

		await expect(
			asRequest(undefined, () =>
				lastValueFrom(
					interceptor.intercept(httpContext('POST'), handler().next),
				),
			),
		).resolves.toBe('written')
		await expect(
			asRequest(
				{
					id: 'usr_frozen',
				},
				() =>
					lastValueFrom(
						interceptor.intercept(httpContext('POST'), handler().next),
					),
				false,
			),
		).resolves.toBe('written')
		expect(frozenOf).not.toHaveBeenCalled()
	})
})
