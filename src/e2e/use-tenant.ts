import path from 'node:path'

import { beforeAll, expect } from 'vitest'

import type { TestTenant } from '@/test-audience.types.js'

import type { TestRunClient } from '@/e2e/test-audience.client.js'

/** The label of the test file running: `member.smoke.e2e.ts` → `member.smoke.e2e.ts`. */
export function currentTestFileLabel(): string {
	const testPath = expect.getState().testPath

	return testPath ? path.basename(testPath) : 'tenant'
}

/**
 * The file's own tenant: created once, before the file's tests, through the
 * test audience — an organization marked as test and its owner, named after
 * the run and the file (`e2e-<run_id>-<file>`). Nothing is shared between
 * files, so two files never see each other's data.
 *
 * Returns an object the tenant is written into when it exists: read it inside
 * a test or a hook, never at the top of the file.
 *
 * @example
 * ```ts
 * const tenant = useTenant(() => run)
 *
 * it('lists the tenant', async () => {
 *   expect(tenant.organization_id).toBeDefined()
 * })
 * ```
 */
export function useTenant(
	run: () => TestRunClient,
	options: {
		label?: string
	} = {},
): TestTenant {
	const tenant = {} as TestTenant

	beforeAll(async () => {
		Object.assign(
			tenant,
			await run().createTenant(options.label ?? currentTestFileLabel()),
		)
	})

	return tenant
}
