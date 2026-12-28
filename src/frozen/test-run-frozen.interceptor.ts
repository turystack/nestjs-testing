import {
	type CallHandler,
	type ExecutionContext,
	Inject,
	Injectable,
	type NestInterceptor,
} from '@nestjs/common'
import { getCurrentContext } from '@turystack/nestjs-context'
import { from, type Observable, switchMap } from 'rxjs'

import { TEST_AUDIENCE_OPTIONS } from '@/test-audience.constants.js'
import { TestFrozenScenarioException } from '@/test-audience.exceptions.js'
import type { ResolvedTestAudienceOptions } from '@/test-audience.types.js'

import { currentTestRunId } from '@/context/test-run-context.js'
import { TestRunLedger } from '@/ledger/test-run-ledger.js'

/** The methods that read: a shared scenario answers them to every file. */
const READ_METHODS = new Set([
	'GET',
	'HEAD',
	'OPTIONS',
])

/**
 * Refuses a write of a test run made inside a shared scenario it froze
 * (`POST /test/runs/{run_id}/frozen`): the person acting is one of its
 * people, or the session acts inside one of its tenants. It runs after the
 * guards, once the session's actor is known, and before the controller —
 * nothing of the write happens. A read, a request outside a run, and an
 * anonymous request pass untouched.
 *
 * Registered by `TestAudienceModule` for every route of the app.
 */
@Injectable()
export class TestRunFrozenInterceptor implements NestInterceptor {
	constructor(
		@Inject(TEST_AUDIENCE_OPTIONS)
		private readonly options: ResolvedTestAudienceOptions,
		@Inject(TestRunLedger)
		private readonly testRunLedger: TestRunLedger,
	) {}

	intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
		const request = context.switchToHttp().getRequest<
			| {
					method?: string
			  }
			| undefined
		>()
		const method = String(request?.method ?? 'GET').toUpperCase()
		const runId = currentTestRunId()
		const actor = getCurrentContext()?.actor

		if (READ_METHODS.has(method) || runId === undefined || !actor) {
			return next.handle()
		}

		return from(this.assertNotFrozen(runId, actor)).pipe(
			switchMap(() => next.handle()),
		)
	}

	private async assertNotFrozen(
		runId: string,
		actor: {
			id: string
			organizationId?: string
		},
	): Promise<void> {
		const { model } = this.options
		const [people, tenants] = await Promise.all([
			this.testRunLedger.frozenOf(runId, model.userTable, [
				actor.id,
			]),
			actor.organizationId === undefined
				? Promise.resolve([])
				: this.testRunLedger.frozenOf(runId, model.tenantTable, [
						actor.organizationId,
					]),
		])

		if (people.length > 0 || tenants.length > 0) {
			throw new TestFrozenScenarioException()
		}
	}
}
