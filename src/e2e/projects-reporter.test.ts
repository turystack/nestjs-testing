import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TestModule } from 'vitest/node'

import {
	E2eProjectsReporter,
	formatDuration,
	summaryTable,
} from '@/e2e/projects-reporter.js'

const directories: string[] = []

afterEach(() => {
	vi.restoreAllMocks()

	for (const directory of directories.splice(0)) {
		rmSync(directory, {
			force: true,
			recursive: true,
		})
	}
})

type FakeCase = {
	message?: string
	name: string
	state: 'failed' | 'passed' | 'skipped'
}

function fakeModule(
	project: string,
	file: string,
	cases: FakeCase[],
	collectionError?: string,
): TestModule {
	const testModule = {
		children: {
			*allTests() {
				for (const testCase of cases) {
					yield {
						diagnostic: () => ({
							duration: 250,
						}),
						fullName: `${file} > ${testCase.name}`,
						module: testModule,
						result: () =>
							testCase.state === 'failed'
								? {
										errors: [
											{
												message: testCase.message ?? 'expected 200, got 500',
												stack: `Error: ${testCase.message ?? 'expected 200, got 500'}\n    at <anonymous>`,
											},
										],
										state: 'failed',
									}
								: {
										errors: undefined,
										state: testCase.state,
									},
					}
				}
			},
		},
		diagnostic: () => ({
			duration: 1000,
		}),
		errors: () =>
			collectionError
				? [
						{
							message: collectionError,
						},
					]
				: [],
		project: {
			config: {
				sequence: {
					groupOrder: project === 'rental' ? 1 : 0,
				},
			},
			name: project,
		},
		relativeModuleId: file,
		state: () =>
			collectionError || cases.some((testCase) => testCase.state === 'failed')
				? 'failed'
				: 'passed',
	}

	return testModule as unknown as TestModule
}

describe('the E2E run by project', () => {
	it('writes a JUnit report per project and prints a line per project in the order they ran, failures included', () => {
		const root = mkdtempSync(join(tmpdir(), 'e2e-projects-'))
		const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)

		directories.push(root)

		const reporter = new E2eProjectsReporter(root)
		const custody = [
			fakeModule('custody', 'e2e/console/custody/custody-slot.e2e.test.ts', [
				{
					name: 'lists the slots',
					state: 'passed',
				},
				{
					name: 'refuses a <foreign> slot & says so',
					state: 'failed',
				},
				{
					name: 'later',
					state: 'skipped',
				},
			]),
		]
		const rental = [
			fakeModule('rental', 'e2e/console/rental/rental.e2e.test.ts', [
				{
					name: 'rents a unit',
					state: 'passed',
				},
			]),
			fakeModule(
				'rental',
				'e2e/console/rental/rental-unit.e2e.test.ts',
				[],
				'Cannot find module @/x',
			),
		]

		for (const testModule of [
			...custody,
			...rental,
		]) {
			reporter.onTestModuleStart(testModule)
			reporter.onTestModuleEnd(testModule)
		}

		reporter.onTestRunEnd([
			...rental,
			...custody,
		])

		const custodyReport = readFileSync(
			join(root, 'e2e-results/projects/custody.junit.xml'),
			'utf8',
		)
		const rentalReport = readFileSync(
			join(root, 'e2e-results/projects/rental.junit.xml'),
			'utf8',
		)

		expect(custodyReport).toContain(
			'<testsuites name="custody" tests="3" failures="1" errors="0" skipped="1"',
		)
		expect(custodyReport).toContain(
			'name="e2e/console/custody/custody-slot.e2e.test.ts &gt; refuses a &lt;foreign&gt; slot &amp; says so"',
		)
		expect(custodyReport).toContain(
			'<failure message="expected 200, got 500">Error: expected 200, got 500',
		)
		expect(custodyReport).toContain('<skipped/>')
		expect(rentalReport).toContain(
			'<testsuite name="e2e/console/rental/rental-unit.e2e.test.ts" tests="1" failures="1"',
		)
		expect(rentalReport).toContain('<failure message="Cannot find module @/x">')

		const printed = String(info.mock.calls.at(-1)?.[0])
		const lines = printed.trim().split('\n')

		expect(lines[0]).toBe('E2E by project:')
		expect(lines[1]).toMatch(
			/^ {2}custody\s+FAILED\s+1 files\s+1 passed\s+1 failed\s+1 skipped/u,
		)
		expect(lines[2]).toMatch(
			/^ {2}rental\s+FAILED\s+2 files\s+1 passed\s+0 failed\s+0 skipped/u,
		)
		expect(lines[3]).toBe('E2E by wave:')
		expect(lines[4]).toMatch(/^ {2}wave 0\s+FAILED\s+\S+\s+custody$/u)
		expect(lines[5]).toMatch(/^ {2}wave 1\s+FAILED\s+\S+\s+rental$/u)
		expect(lines[6]).toMatch(/^ {2}setup\s+\d/u)
		expect(lines[7]).toMatch(/^ {2}total\s+\d/u)
	})

	it('orders the projects of one wave by when they started, and reports a failure that carries no stack nor message', () => {
		const root = mkdtempSync(join(tmpdir(), 'e2e-projects-'))
		const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
		const now = vi.spyOn(Date, 'now').mockReturnValue(10_000)

		directories.push(root)

		const reporter = new E2eProjectsReporter(root)
		const iam = fakeModule('iam', 'e2e/iam.e2e.test.ts', [
			{
				name: 'signs in',
				state: 'passed',
			},
		])
		const billing = fakeModule('billing', 'e2e/billing.e2e.test.ts', [])
		// Its file never started: neither a start nor an end was reported.
		const spot = {
			...fakeModule('spot', 'e2e/spot.e2e.test.ts', []),
			children: {
				*allTests() {
					yield {
						diagnostic: () => undefined,
						fullName: 'without errors',
						module: {
							relativeModuleId: 'e2e/spot.e2e.test.ts',
						},
						result: () => ({
							errors: [],
							state: 'failed',
						}),
					}
					yield {
						diagnostic: () => undefined,
						fullName: 'without a stack',
						module: {
							relativeModuleId: 'e2e/spot.e2e.test.ts',
						},
						result: () => ({
							errors: [
								{
									message: 'refused',
								},
							],
							state: 'failed',
						}),
					}
				},
			},
			errors: () => [
				{
					message: 'no hook',
				},
			],
			project: {
				name: 'spot',
			},
		} as unknown as TestModule

		now.mockReturnValue(12_000)
		reporter.onTestModuleStart(iam)
		now.mockReturnValue(13_000)
		reporter.onTestModuleStart(billing)
		now.mockReturnValue(15_000)
		reporter.onTestModuleEnd(billing)
		now.mockReturnValue(16_000)
		reporter.onTestModuleEnd(iam)
		reporter.onTestRunEnd([
			billing,
			iam,
			spot,
		])

		const lines = String(info.mock.calls.at(-1)?.[0]).trim().split('\n')

		expect(
			lines.slice(1, 4).map((line) => line.trim().split(/\s+/u)[0]),
		).toEqual([
			'spot',
			'iam',
			'billing',
		])
		expect(lines[2]).toMatch(/4s$/u)

		const report = readFileSync(
			join(root, 'e2e-results/projects/spot.junit.xml'),
			'utf8',
		)

		expect(report).toContain('name="without errors" time="0.000"')
		expect(report).toContain('<failure message="failed"></failure>')
		expect(report).toContain('<failure message="refused">refused</failure>')
		expect(report).toContain('<failure message="no hook">no hook</failure>')
	})

	it('says no setup time when no file of a project started', () => {
		const root = mkdtempSync(join(tmpdir(), 'e2e-projects-'))
		const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)

		directories.push(root)
		new E2eProjectsReporter(root).onTestRunEnd([
			fakeModule('iam', 'e2e/iam.e2e.test.ts', []),
		])

		expect(String(info.mock.calls.at(-1)?.[0])).toContain(
			'— (start of the run to its first file)',
		)
	})

	it('reports nothing for a run without projects', () => {
		const root = mkdtempSync(join(tmpdir(), 'e2e-projects-'))
		const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)

		directories.push(root)
		new E2eProjectsReporter(root).onTestRunEnd([
			fakeModule('', 'e2e/x.e2e.test.ts', [
				{
					name: 'x',
					state: 'passed',
				},
			]),
		])

		expect(existsSync(join(root, 'e2e-results/projects'))).toBe(false)
		expect(info).not.toHaveBeenCalled()
	})

	it('formats durations as a person reads them', () => {
		expect(formatDuration(400)).toBe('0.4s')
		expect(formatDuration(42_000)).toBe('42s')
		expect(formatDuration(65_000)).toBe('1m05s')
		expect(
			summaryTable(
				[
					{
						failed: 0,
						failedFiles: 0,
						files: 4,
						milliseconds: 90_000,
						name: 'iam',
						passed: 64,
						skipped: 0,
						start: 1_000,
						wave: 0,
					},
					{
						failed: 0,
						failedFiles: 0,
						files: 2,
						milliseconds: 100_000,
						name: 'spot',
						passed: 20,
						skipped: 0,
						start: 11_000,
						wave: 0,
					},
					{
						failed: 1,
						failedFiles: 1,
						files: 7,
						milliseconds: 60_000,
						name: 'stripe',
						passed: 30,
						skipped: 0,
						start: 120_000,
						wave: 1,
					},
				],
				undefined,
				200_000,
			),
		).toBe(
			[
				'E2E by project:',
				'  iam      passed    4 files    64 passed    0 failed    0 skipped    1m30s',
				'  spot     passed    2 files    20 passed    0 failed    0 skipped    1m40s',
				'  stripe   FAILED    7 files    30 passed    1 failed    0 skipped    1m00s',
				'E2E by wave:',
				// iam and spot together: from iam's start to spot's end.
				'  wave 0   passed    1m50s  iam, spot',
				'  wave 1   FAILED    1m00s  stripe',
				'  setup    — (start of the run to its first file)',
				'  total    3m20s',
			].join('\n'),
		)
	})
})
