import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	buildUnlessCurrent,
	contentHash,
	distBuildInvocation,
} from '@/e2e/build-stamp.js'

const directories: string[] = []

afterEach(() => {
	for (const directory of directories.splice(0)) {
		rmSync(directory, {
			force: true,
			recursive: true,
		})
	}
})

function workspace() {
	const root = mkdtempSync(join(tmpdir(), 'build-stamp-'))
	const source = join(root, 'domain')
	const output = join(source, 'dist')

	directories.push(root)
	mkdirSync(join(source, 'src'), {
		recursive: true,
	})
	writeFileSync(join(source, 'src/index.ts'), 'export const a = 1\n')
	writeFileSync(join(source, 'package.json'), '{}\n')

	const build = vi.fn(() => {
		mkdirSync(output, {
			recursive: true,
		})
		writeFileSync(join(output, 'index.js'), 'export const a = 1\n')
		// What a build writes beside the sources is not a source.
		writeFileSync(join(source, 'tsconfig.tsbuildinfo'), String(Math.random()))
	})
	const options = {
		build,
		outputs: [
			output,
		],
		sources: [
			source,
		],
		stampFile: join(root, 'stamp.json'),
	}

	return {
		build,
		options,
		output,
		source,
	}
}

describe('a build skipped only when proven current', () => {
	it('builds without a stamp, then skips while sources and outputs hash the same — dates do not count', () => {
		const { build, options, source } = workspace()

		expect(buildUnlessCurrent(options)).toBe('built')
		utimesSync(join(source, 'src/index.ts'), new Date(), new Date(2001, 1, 1))
		expect(buildUnlessCurrent(options)).toBe('skipped')
		expect(build).toHaveBeenCalledOnce()
	})

	it('builds again when a source changes, even keeping its date', () => {
		const { build, options, source } = workspace()

		buildUnlessCurrent(options)
		writeFileSync(join(source, 'src/index.ts'), 'export const a = 2\n')
		utimesSync(
			join(source, 'src/index.ts'),
			new Date(2001, 1, 1),
			new Date(2001, 1, 1),
		)

		expect(buildUnlessCurrent(options)).toBe('built')
		expect(build).toHaveBeenCalledTimes(2)
	})

	it('builds again when an output was touched or removed by someone else', () => {
		const { build, options, output } = workspace()

		buildUnlessCurrent(options)
		writeFileSync(join(output, 'index.js'), 'export const a = 3\n')
		expect(buildUnlessCurrent(options)).toBe('built')

		rmSync(output, {
			force: true,
			recursive: true,
		})
		expect(buildUnlessCurrent(options)).toBe('built')
		expect(build).toHaveBeenCalledTimes(3)
	})

	it('builds when the stamp is not readable', () => {
		const { build, options } = workspace()

		writeFileSync(options.stampFile, 'not json')

		expect(buildUnlessCurrent(options)).toBe('built')
		expect(build).toHaveBeenCalledOnce()
	})

	it('hashes a missing path apart from an empty one, and a renamed file apart from the original', () => {
		const { source } = workspace()
		const empty = join(source, 'empty')

		mkdirSync(empty)

		expect(
			contentHash([
				empty,
			]),
		).not.toBe(
			contentHash([
				join(source, 'nothing'),
			]),
		)

		const before = contentHash([
			source,
		])

		writeFileSync(join(source, 'src/other.ts'), 'export const a = 1\n')
		rmSync(join(source, 'src/index.ts'))

		expect(
			contentHash([
				source,
			]),
		).not.toBe(before)
	})

	it('hashes a file named directly by its bytes', () => {
		const { source } = workspace()
		const file = join(source, 'package.json')
		const before = contentHash([
			file,
		])

		expect(
			contentHash([
				file,
			]),
		).toBe(before)
		writeFileSync(file, '{"name":"x"}\n')
		expect(
			contentHash([
				file,
			]),
		).not.toBe(before)
	})
})

describe('distBuildInvocation', () => {
	it('builds each package of the filter with tsc -p and tsc-alias, never tsc -b, after dropping the build info', () => {
		const invocation = distBuildInvocation({
			filter: '@bookingshop/workers^...',
		})

		expect(invocation).toEqual({
			args: [
				'--filter',
				'@bookingshop/workers^...',
				'exec',
				'sh',
				'-c',
				"rm -f 'dist/.tsbuildinfo' && tsc -p 'tsconfig.build.json' && tsc-alias -p 'tsconfig.build.json'",
			],
			command: 'pnpm',
		})
		expect(invocation.args.join(' ')).not.toMatch(/tsc -b|\brun build\b/u)
	})

	it('takes another config and build info', () => {
		expect(
			distBuildInvocation({
				buildInfoFile: 'out/build.tsbuildinfo',
				filter: './packages/*',
				tsconfig: 'tsconfig.lib.json',
			}).args.at(-1),
		).toBe(
			"rm -f 'out/build.tsbuildinfo' && tsc -p 'tsconfig.lib.json' && tsc-alias -p 'tsconfig.lib.json'",
		)
	})

	it('writes again an output removed under an intact build info: the info goes before tsc', () => {
		const script = distBuildInvocation({
			filter: 'x',
		}).args.at(-1) as string

		expect(script.indexOf('rm -f')).toBeLessThan(script.indexOf('tsc -p'))
		expect(script.indexOf('tsc -p')).toBeLessThan(script.indexOf('tsc-alias'))
	})
})
