import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TestCase } from 'vitest/node'

import { FlakyTestReporter } from '@/e2e/flaky-test-reporter.js'

const directories: string[] = []

afterEach(() => {
	for (const directory of directories.splice(0)) {
		rmSync(directory, {
			force: true,
			recursive: true,
		})
	}
})

function testCase(name: string, flaky: boolean, retryCount: number) {
	return {
		diagnostic: () => ({
			flaky,
			retryCount,
		}),
		fullName: name,
		module: {
			relativeModuleId: 'e2e/iam/workspace.e2e.ts',
		},
	} as unknown as TestCase
}

describe('FlakyTestReporter', () => {
	it('reports what passed only on a retry, in the log and in e2e-results/flaky.json', () => {
		const root = mkdtempSync(join(tmpdir(), 'flaky-'))
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

		directories.push(root)

		const reporter = new FlakyTestReporter(root)

		reporter.onTestCaseResult(testCase('creates a workspace', true, 1))
		reporter.onTestCaseResult(testCase('lists the workspaces', false, 0))
		reporter.onTestRunEnd()

		expect(
			JSON.parse(readFileSync(join(root, 'e2e-results/flaky.json'), 'utf8')),
		).toEqual([
			{
				file: 'e2e/iam/workspace.e2e.ts',
				name: 'creates a workspace',
				retries: 1,
			},
		])
		expect(warn).toHaveBeenCalledWith(
			'flaky: e2e/iam/workspace.e2e.ts › creates a workspace passed only after 1 retry',
		)
	})

	it('counts the retries, and leaves out a case that never ran', () => {
		const root = mkdtempSync(join(tmpdir(), 'flaky-'))
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

		warn.mockClear()
		directories.push(root)

		const reporter = new FlakyTestReporter(root)

		reporter.onTestCaseResult({
			...testCase('never ran', false, 0),
			diagnostic: () => undefined,
		} as unknown as TestCase)
		reporter.onTestCaseResult(testCase('creates a workspace', true, 2))
		reporter.onTestRunEnd()

		expect(warn.mock.calls).toEqual([
			[
				'flaky: e2e/iam/workspace.e2e.ts › creates a workspace passed only after 2 retries',
			],
		])
	})
})
