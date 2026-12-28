import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Reporter, TestCase, TestModule } from 'vitest/node'

import { E2E_RESULTS_DIRECTORY } from '@/e2e/flaky-test-reporter.js'

/** What one project of the run did: its files, its cases, its wall time. */
export type E2eProjectSummary = {
	failed: number
	/** Files that failed, collection included. */
	failedFiles: number
	files: number
	/** From its first file's start to its last file's end. */
	milliseconds: number
	name: string
	passed: number
	skipped: number
	/** When its first file started, in ms since the epoch. */
	start: number
	/** Its wave (`sequence.groupOrder`): the projects that ran together. */
	wave: number
}

/** What one wave did: its projects together, from the first file's start to the last file's end. */
export type E2eWaveSummary = {
	failed: boolean
	milliseconds: number
	projects: string[]
	wave: number
}

/** The waves of the run, from its projects' summaries. */
export function wavesOf(
	summaries: readonly E2eProjectSummary[],
): E2eWaveSummary[] {
	const waves = new Map<number, E2eProjectSummary[]>()

	for (const summary of summaries) {
		waves.set(summary.wave, [
			...(waves.get(summary.wave) ?? []),
			summary,
		])
	}

	return [
		...waves.entries(),
	]
		.sort(([left], [right]) => left - right)
		.map(([wave, projects]) => {
			const start = Math.min(...projects.map((project) => project.start))
			const end = Math.max(
				...projects.map((project) => project.start + project.milliseconds),
			)

			return {
				failed: projects.some(
					(project) => project.failed > 0 || project.failedFiles > 0,
				),
				milliseconds: end - start,
				projects: projects.map((project) => project.name),
				wave,
			}
		})
}

const XML_ESCAPES: Record<string, string> = {
	"'": '&apos;',
	'"': '&quot;',
	'&': '&amp;',
	'<': '&lt;',
	'>': '&gt;',
}

function xml(text: string): string {
	// Control characters other than tab and newline are not valid XML 1.0.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripped on purpose
	const valid = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/gu, '')

	return valid.replace(/["&'<>]/gu, (character) => XML_ESCAPES[character] ?? '')
}

function seconds(milliseconds: number): string {
	return (milliseconds / 1000).toFixed(3)
}

/** `1m05s` · `42s` · `0.4s`. */
export function formatDuration(milliseconds: number): string {
	if (milliseconds < 1000) {
		return `${(milliseconds / 1000).toFixed(1)}s`
	}

	const total = Math.round(milliseconds / 1000)

	return total >= 60
		? `${Math.floor(total / 60)}m${String(total % 60).padStart(2, '0')}s`
		: `${total}s`
}

function caseXml(testCase: TestCase): string {
	const result = testCase.result()
	const time = seconds(testCase.diagnostic()?.duration ?? 0)
	const open = `    <testcase classname="${xml(testCase.module.relativeModuleId)}" name="${xml(testCase.fullName)}" time="${time}"`

	if (result.state === 'failed') {
		const errors = result.errors
			.map((error) => error.stack ?? error.message)
			.join('\n\n')
		const message = result.errors[0]?.message ?? 'failed'

		return `${open}>\n      <failure message="${xml(message)}">${xml(errors)}</failure>\n    </testcase>`
	}

	if (result.state === 'skipped' || result.state === 'pending') {
		return `${open}>\n      <skipped/>\n    </testcase>`
	}

	return `${open}/>`
}

function moduleXml(testModule: TestModule): string {
	const cases = [
		...testModule.children.allTests(),
	]
	const failed = cases.filter((test) => test.result().state === 'failed')
	const skipped = cases.filter((test) =>
		[
			'pending',
			'skipped',
		].includes(test.result().state),
	)
	const collection = testModule.errors()
	const lines = cases.map(caseXml)

	// A file that failed before any case ran (an import, a hook): one case
	// of its own, so the report never reads it as green.
	if (collection.length > 0) {
		lines.push(
			`    <testcase classname="${xml(testModule.relativeModuleId)}" name="${xml(testModule.relativeModuleId)}" time="0">\n      <failure message="${xml(collection[0]?.message ?? 'failed')}">${xml(collection.map((error) => error.stack ?? error.message).join('\n\n'))}</failure>\n    </testcase>`,
		)
	}

	return [
		`  <testsuite name="${xml(testModule.relativeModuleId)}" tests="${cases.length + (collection.length > 0 ? 1 : 0)}" failures="${failed.length + (collection.length > 0 ? 1 : 0)}" errors="0" skipped="${skipped.length}" time="${seconds(testModule.diagnostic().duration)}">`,
		...lines,
		'  </testsuite>',
	].join('\n')
}

/** The JUnit report of one project: a `testsuite` per file. */
export function projectJunit(
	summary: E2eProjectSummary,
	modules: readonly TestModule[],
): string {
	return [
		'<?xml version="1.0" encoding="UTF-8" ?>',
		`<testsuites name="${xml(summary.name)}" tests="${summary.passed + summary.failed + summary.skipped}" failures="${summary.failed}" errors="0" skipped="${summary.skipped}" time="${seconds(summary.milliseconds)}">`,
		...modules.map(moduleXml),
		'</testsuites>',
		'',
	].join('\n')
}

/** The summary printed at the end of the run: a line per project, in the order they ran, then a line per wave. */
export function summaryTable(
	summaries: readonly E2eProjectSummary[],
	setupMilliseconds: number | undefined,
	totalMilliseconds: number,
): string {
	const width = Math.max(7, ...summaries.map((summary) => summary.name.length))
	const lines = summaries.map((summary) => {
		const status =
			summary.failed > 0 || summary.failedFiles > 0 ? 'FAILED' : 'passed'

		return `  ${summary.name.padEnd(width)}  ${status.padEnd(6)}  ${String(summary.files).padStart(3)} files  ${String(summary.passed).padStart(4)} passed  ${String(summary.failed).padStart(3)} failed  ${String(summary.skipped).padStart(3)} skipped  ${formatDuration(summary.milliseconds).padStart(7)}`
	})

	return [
		'E2E by project:',
		...lines,
		'E2E by wave:',
		...wavesOf(summaries).map(
			(wave) =>
				`  ${`wave ${wave.wave}`.padEnd(width)}  ${(wave.failed ? 'FAILED' : 'passed').padEnd(6)}  ${formatDuration(wave.milliseconds).padStart(7)}  ${wave.projects.join(', ')}`,
		),
		`  ${'setup'.padEnd(width)}  ${setupMilliseconds === undefined ? '—' : formatDuration(setupMilliseconds)} (start of the run to its first file)`,
		`  ${'total'.padEnd(width)}  ${formatDuration(totalMilliseconds)}`,
	].join('\n')
}

/**
 * The run by project: when the config splits the suite in projects (one per
 * domain), each one gets its JUnit report in `e2e-results/projects/` and a
 * line in the summary printed at the end — passed or failed, files, cases,
 * wall time — so a run that failed in one domain still says how every other
 * one went. A run with no projects reports nothing here.
 */
export class E2eProjectsReporter implements Reporter {
	private readonly ends = new Map<string, number>()
	private readonly starts = new Map<string, number>()
	private readonly startedAt = Date.now()

	constructor(private readonly root: string) {}

	onTestModuleStart(testModule: TestModule): void {
		const name = testModule.project.name

		if (!this.starts.has(name)) {
			this.starts.set(name, Date.now())
		}
	}

	onTestModuleEnd(testModule: TestModule): void {
		this.ends.set(testModule.project.name, Date.now())
	}

	onTestRunEnd(testModules: ReadonlyArray<TestModule>): void {
		const byProject = new Map<string, TestModule[]>()

		for (const testModule of testModules) {
			const name = testModule.project.name

			if (!name) {
				continue
			}

			byProject.set(name, [
				...(byProject.get(name) ?? []),
				testModule,
			])
		}

		if (byProject.size === 0) {
			return
		}

		const directory = join(this.root, E2E_RESULTS_DIRECTORY, 'projects')
		const summaries = [
			...byProject.entries(),
		]
			.map(([name, modules]) => {
				const cases = modules.flatMap((testModule) => [
					...testModule.children.allTests(),
				])
				const states = cases.map((test) => test.result().state)
				const start = this.starts.get(name) ?? this.startedAt
				const end = this.ends.get(name) ?? start

				return {
					modules,
					summary: {
						failed: states.filter((state) => state === 'failed').length,
						failedFiles: modules.filter(
							(testModule) =>
								testModule.state() === 'failed' ||
								testModule.errors().length > 0,
						).length,
						files: modules.length,
						milliseconds: end - start,
						name,
						passed: states.filter((state) => state === 'passed').length,
						skipped: states.filter(
							(state) => state === 'skipped' || state === 'pending',
						).length,
						start,
						wave: modules[0]?.project.config?.sequence?.groupOrder ?? 0,
					},
				}
			})
			.sort((left, right) =>
				left.summary.wave !== right.summary.wave
					? left.summary.wave - right.summary.wave
					: left.summary.start - right.summary.start,
			)

		mkdirSync(directory, {
			recursive: true,
		})

		for (const { modules, summary } of summaries) {
			writeFileSync(
				join(directory, `${summary.name}.junit.xml`),
				projectJunit(summary, modules),
			)
		}

		const firstStart = Math.min(...this.starts.values())

		console.info(
			`\n${summaryTable(
				summaries.map(({ summary }) => summary),
				Number.isFinite(firstStart) ? firstStart - this.startedAt : undefined,
				Date.now() - this.startedAt,
			)}\n`,
		)
	}
}
