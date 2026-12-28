const LOCAL_HOSTS = [
	'127.0.0.1',
	'localhost',
]

function isLocal(url: string): boolean {
	return URL.canParse(url) && LOCAL_HOSTS.includes(new URL(url).hostname)
}

/**
 * Stops a run that could reach a real AWS account: every endpoint must be the
 * local emulator's, the keys the emulator's `test`, and no profile or session
 * token may be set. Called before anything of the run starts.
 */
export function refuseOutsideEmulator(environment: NodeJS.ProcessEnv): void {
	const endpoint = environment.AWS_ENDPOINT_URL ?? ''
	const lambdaEndpoint = environment.AWS_ENDPOINT_URL_LAMBDA ?? endpoint
	const local = isLocal(endpoint) && isLocal(lambdaEndpoint)
	const emulatorKeys =
		environment.AWS_ACCESS_KEY_ID === 'test' &&
		environment.AWS_SECRET_ACCESS_KEY === 'test'
	const unprofiled =
		environment.AWS_PROFILE === undefined &&
		environment.AWS_SESSION_TOKEN === undefined

	if (local && emulatorKeys && unprofiled) {
		return
	}

	throw new Error(
		`[e2eConfig] this suite runs only on the local emulator: AWS_ENDPOINT_URL (and AWS_ENDPOINT_URL_LAMBDA, when set) must be http://127.0.0.1 or localhost (got ${JSON.stringify(endpoint)} and ${JSON.stringify(lambdaEndpoint)}), AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be test, and AWS_PROFILE and AWS_SESSION_TOKEN unset`,
	)
}
