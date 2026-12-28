import { createHash } from 'node:crypto'
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'

/** Never part of a package's sources: what its build, install or tests write. */
export const BUILD_STAMP_IGNORED = [
	'.turbo',
	'coverage',
	'dist',
	'e2e-results',
	'node_modules',
]

function walk(
	directory: string,
	ignored: readonly string[],
	found: string[],
): void {
	for (const entry of readdirSync(directory, {
		withFileTypes: true,
	})) {
		if (ignored.includes(entry.name) || entry.name.endsWith('.tsbuildinfo')) {
			continue
		}

		const path = join(directory, entry.name)

		if (entry.isDirectory()) {
			walk(path, ignored, found)
		} else if (entry.isFile()) {
			found.push(path)
		}
	}
}

/**
 * One sha256 over every file under the paths — its path and its bytes, in a
 * fixed order — so the same content always gives the same hash, whatever
 * the dates; a path may be a folder or a file, and one that does not exist
 * counts as `missing`, never as empty.
 */
export function contentHash(
	paths: readonly string[],
	ignored: readonly string[] = BUILD_STAMP_IGNORED,
): string {
	const hash = createHash('sha256')

	for (const path of [
		...paths,
	].sort()) {
		if (!existsSync(path)) {
			hash.update(`missing:${path}\n`)
			continue
		}

		const files: string[] = []

		if (statSync(path).isFile()) {
			files.push(path)
		} else {
			walk(path, ignored, files)
		}

		files.sort()

		for (const file of files) {
			hash.update(`${relative(path, file) || '.'}\n`)
			hash.update(readFileSync(file))
			hash.update('\n')
		}

		hash.update(`end:${path}\n`)
	}

	return hash.digest('hex')
}

export type BuildStampOptions = {
	/** Runs the build: called only when the stamp does not prove the outputs current. */
	build: () => void
	/** The folders the build writes (`dist`): hashed whole. */
	outputs: readonly string[]
	/** The folders and files the build reads: hashed without {@link BUILD_STAMP_IGNORED}. */
	sources: readonly string[]
	/** Where the hashes of the last build are kept. */
	stampFile: string
}

type Stamp = {
	outputs: string
	sources: string
}

function readStamp(file: string): Stamp | undefined {
	if (!existsSync(file)) {
		return undefined
	}

	try {
		return JSON.parse(readFileSync(file, 'utf8')) as Stamp
	} catch {
		return undefined
	}
}

/**
 * A build skipped only when it is proven current: the sources hash to what
 * they hashed at the last build, and the outputs to what that build wrote —
 * a source changed, an output touched or removed by anyone, or no stamp,
 * and it builds. Content, not dates: a checkout or a copy that changes no
 * byte does not rebuild, and a change that keeps the date still does.
 */
export function buildUnlessCurrent(
	options: BuildStampOptions,
): 'built' | 'skipped' {
	const sources = contentHash(options.sources)
	const stamp = readStamp(options.stampFile)
	const current =
		stamp !== undefined &&
		stamp.sources === sources &&
		stamp.outputs === contentHash(options.outputs, [])

	if (current) {
		return 'skipped'
	}

	options.build()
	mkdirSync(dirname(options.stampFile), {
		recursive: true,
	})
	writeFileSync(
		options.stampFile,
		`${JSON.stringify(
			{
				outputs: contentHash(options.outputs, []),
				// Read again: a build that rewrites a source (a generated file)
				// stamps what it left.
				sources: contentHash(options.sources),
			} satisfies Stamp,
			null,
			2,
		)}\n`,
	)

	return 'built'
}

export type DistBuildOptions = {
	/** The packages to build, as `pnpm --filter` selects them (`@scope/app^...`: what the app depends on). */
	filter: string
	/** Each package's build config. Default `tsconfig.build.json`. */
	tsconfig?: string
	/** Where that config keeps its build info, removed before each build. Default `dist/.tsbuildinfo`. */
	buildInfoFile?: string
}

/**
 * How a workspace's packages build their `dist` for a run: each one, in
 * dependency order (pnpm sorts a filtered `exec` topologically: a package
 * builds after what it imports), with `tsc -p` and then `tsc-alias` — never
 * `tsc -b`, which walks the project references on its own and rebuilds them
 * outside that order. The build info goes first: `tsc -p` on a composite
 * config is incremental and, trusting it, would not write again an output
 * someone removed — the very case `buildUnlessCurrent` rebuilds for.
 */
export function distBuildInvocation(options: DistBuildOptions): {
	args: string[]
	command: 'pnpm'
} {
	const tsconfig = options.tsconfig ?? 'tsconfig.build.json'
	const buildInfoFile = options.buildInfoFile ?? 'dist/.tsbuildinfo'

	return {
		args: [
			'--filter',
			options.filter,
			'exec',
			'sh',
			'-c',
			`rm -f '${buildInfoFile}' && tsc -p '${tsconfig}' && tsc-alias -p '${tsconfig}'`,
		],
		command: 'pnpm',
	}
}
