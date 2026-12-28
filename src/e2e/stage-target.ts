import { env as processEnvironment } from 'node:process'

import { isStageName, type Stage } from '@turystack/nestjs-config/env'

/** The stages of the local emulator: never one a suite is pointed at. */
const EMULATOR_STAGES = [
	'e2e',
	'local',
]

/**
 * What the E2E suite reaches and as whom: the API of one stage — a deployed
 * one, or the app running locally — its `TEST_API_KEY`, the stage, and the
 * address of every site of it.
 *
 * In a workflow these come from SSM (`turystack-infra env --stage <stage>`);
 * locally from the repository's `.env`, under whatever the shell exported.
 */
export type StageTarget = {
	apiKey: string
	/** The API's origin: `https://api.dev.acme.com`, `http://localhost:3000`. */
	apiUrl: string
	/** Every site by app folder: `<APP>_ORIGIN`, and `AUTH_APP_URL` as `auth`. */
	origins: Record<string, string>
	stage: Stage
}

const ORIGIN = /^([A-Z][A-Z0-9_]*)_ORIGIN$/u

export type StageEnvironment = Record<string, string | undefined>

/**
 * The target, read from the environment. Fails before any request with the
 * name of what is missing: an E2E run with no address or no key would answer
 * 401s that read like a broken API.
 */
export function readStageTarget(
	environment: StageEnvironment = processEnvironment,
): StageTarget {
	const missing = [
		'API_URL',
		'TEST_API_KEY',
		'STAGE',
	].filter((name) => !environment[name])

	if (missing.length > 0) {
		throw new Error(
			`${missing.join(', ')} not set: the E2E suite reaches the API at API_URL with the stage's TEST_API_KEY, in STAGE (dev, prd). A workflow reads them with turystack-infra env; locally, set them in .env or export them.`,
		)
	}

	const stage = environment.STAGE

	if (!isStageName(stage) || EMULATOR_STAGES.includes(stage)) {
		throw new Error(
			`STAGE is ${JSON.stringify(stage)}: expected a stage of the project (dev, stg, prd or its own)`,
		)
	}

	const origins: Record<string, string> = {}

	for (const [name, value] of Object.entries(environment)) {
		const app = ORIGIN.exec(name)?.[1]

		if (app && value) {
			origins[app.toLowerCase().replaceAll('_', '-')] = value
		}
	}

	if (environment.AUTH_APP_URL) {
		origins.auth = environment.AUTH_APP_URL
	}

	return {
		apiKey: environment.TEST_API_KEY ?? '',
		apiUrl: (environment.API_URL ?? '').replace(/\/+$/u, ''),
		origins,
		stage,
	}
}

/** The address of one site of the stage, or a failure naming the variable. */
export function siteOrigin(target: StageTarget, app: string): string {
	const origin = target.origins[app]

	if (!origin) {
		throw new Error(
			`no address for the ${app} site: set ${app === 'auth' ? 'AUTH_APP_URL' : `${app.replaceAll('-', '_').toUpperCase()}_ORIGIN`}`,
		)
	}

	return origin
}

/**
 * The stage segment of the workers' functions the suite invokes: the target's
 * stage, unless `WORKERS_STAGE` names another one — a local run invokes the
 * emulator's `e2e` stack while the API it reaches runs as `dev`.
 */
export function workersStageOf(
	target: Pick<StageTarget, 'stage'>,
	environment: StageEnvironment = processEnvironment,
): string {
	return environment.WORKERS_STAGE || target.stage
}
