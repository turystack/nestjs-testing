import type { TestProject } from 'vitest/node'

import { attachToStandingEnvironment } from '@/e2e/standing-environment.js'

/**
 * The global setup of a run attached to a standing environment (`e2e:run`),
 * in place of the project's local setup: the API, database and workers'
 * stage are already up; this only hands the run their environment. The
 * run's own setup follows as always — contract comparison, a test run
 * opened and cleaned.
 */
export default async function setup(project: TestProject) {
	const file = project.config.provide?.standingEnvironmentFile

	if (!file) {
		throw new Error(
			'[e2eConfig] an attached run needs the standing environment file',
		)
	}

	await attachToStandingEnvironment(file)
}
