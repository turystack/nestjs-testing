import { describe, expect, it, vi } from 'vitest'

import type { TestRunClient } from '@/e2e/test-audience.client.js'
import { currentTestFileLabel, useTenant } from '@/e2e/use-tenant.js'

function fakeRun() {
	const createTenant = vi.fn(async (label: string) => ({
		email: `${label}@e2e.acme.dev`,
		organization_id: 'org_1',
		user_id: 'usr_1',
	}))

	return {
		createTenant,
		run: {
			createTenant,
		} as unknown as TestRunClient,
	}
}

describe('useTenant', () => {
	const ofTheFile = fakeRun()
	const named = fakeRun()
	const tenant = useTenant(() => ofTheFile.run)
	const guest = useTenant(() => named.run, {
		label: 'guest',
	})

	it("creates the file's tenant once, before its tests, named after the file", () => {
		expect(ofTheFile.createTenant.mock.calls).toEqual([
			[
				'use-tenant.test.ts',
			],
		])
		expect(tenant).toEqual({
			email: 'use-tenant.test.ts@e2e.acme.dev',
			organization_id: 'org_1',
			user_id: 'usr_1',
		})
	})

	it('names it as asked when given a label', () => {
		expect(guest.email).toBe('guest@e2e.acme.dev')
	})
})

describe('currentTestFileLabel', () => {
	it('is `tenant` where no test file runs', () => {
		const state = vi.spyOn(expect, 'getState').mockReturnValue({} as never)
		const label = currentTestFileLabel()

		state.mockRestore()

		expect(label).toBe('tenant')
	})
})
