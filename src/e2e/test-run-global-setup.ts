import process from 'node:process'

import {
	audiencesOf,
	type Contract,
	type ContractDrift,
	diffContract,
} from '@turystack/nestjs-server/contract'
import type { TestProject } from 'vitest/node'

import { readStageTarget, type StageTarget } from '@/e2e/stage-target.js'
import { TestAudienceClient } from '@/e2e/test-audience.client.js'

/**
 * The global setup of the E2E suite, after the target's own (the local
 * target starts the app first): reads the target from the environment,
 * opens one run before any file, hands both to every file
 * (`inject('e2eTarget')`, `inject('testRun')`), and removes everything the
 * run created when the execution ends — `DELETE /test/runs/{run_id}`, the
 * database down the relations, then each provider, then the ledger — even
 * when a test failed. A run that died before its teardown is the Test
 * Sweeper's.
 */
export default async function setup(project: TestProject) {
	await assertEveryFileInOneProject(project)

	const target = readStageTarget()
	const contractModule = project.config.provide?.contractModule

	if (contractModule) {
		// Through Vite, as a test file would be: the contract imports the app's
		// own aliases and TypeScript, which Node alone cannot read.
		const { contract } = await project.import<{
			contract?: Contract
		}>(contractModule)

		if (!contract) {
			throw new Error(`${contractModule} exports no contract`)
		}

		const pendingModule = project.config.provide?.contractPendingModule
		let pending: PendingOperations = {}

		if (pendingModule) {
			const { pendingOperations } = await project.import<{
				pendingOperations?: PendingOperations
			}>(pendingModule)

			if (!pendingOperations) {
				throw new Error(`${pendingModule} exports no pendingOperations`)
			}

			pending = pendingOperations
		}

		await assertApiIsTheContract(target, contract, pending)
	}
	const deadLetters = await importDeadLetterSource(project)
	const client = new TestAudienceClient({
		apiKey: target.apiKey,
		apiUrl: target.apiUrl,
	})
	const run = await client.openRun()

	try {
		await client.assertRunIsSeen(run.runId)
	} catch (error) {
		await run.cleanup()

		throw error
	}

	project.provide('e2eTarget', target)
	project.provide('testRun', run.handle)
	console.info(
		`E2E run ${run.runId} on ${target.stage} (${target.apiUrl}); E2E_RUN_ID=${run.runId} reproduces its data`,
	)

	return async () => {
		// Read before the cleanup: what the run's own events left behind, not
		// what removing its rows makes a late retry fail on.
		const deadLetterFailure = deadLetters
			? await assertNoDeadLetters(deadLetters()).then(
					() => undefined,
					(error: unknown) => error,
				)
			: undefined
		const report = await run.cleanup()

		console.info(
			`E2E run ${run.runId} cleaned: ${JSON.stringify(report.tables)}${report.ledger_removed ? '' : ' — the ledger stays: a provider failed, the Test Sweeper retries'}`,
		)

		if (deadLetterFailure) {
			// Vitest only logs what a global teardown throws: the run's exit
			// code is set here, or a run with dead letters would pass.
			process.exitCode = 1
			console.error(
				deadLetterFailure instanceof Error
					? deadLetterFailure.message
					: String(deadLetterFailure),
			)

			throw deadLetterFailure
		}
	}
}

/**
 * What the dead-letter gate needs of `@aws-sdk/client-sqs`. The project hands
 * its own copy (the workers' app owns one): this library depends on no SQS
 * client.
 */
export type DeadLetterSqsModule = {
	GetQueueAttributesCommand: new (input: {
		AttributeNames: string[]
		QueueUrl: string
	}) => unknown
	ListQueuesCommand: new (input: {
		MaxResults?: number
		NextToken?: string
		QueueNamePrefix: string
	}) => unknown
	ReceiveMessageCommand: new (input: {
		MaxNumberOfMessages: number
		QueueUrl: string
		VisibilityTimeout: number
		WaitTimeSeconds: number
	}) => unknown
	SQSClient: new (
		config: Record<string, unknown>,
	) => {
		destroy(): void
		// biome-ignore lint/suspicious/noExplicitAny: each command answers its own output
		send(command: unknown): Promise<any>
	}
}

/**
 * The stage's queues the run's end reads, as the project's module
 * (`e2eConfig({ deadLetterQueues })`) exports it — `deadLetterQueues()`:
 * every queue named `<stage>-<project>-…`, the dead letters `…-dlq`.
 */
export type DeadLetterQueueSource = {
	/** `SQSClient`'s configuration: the endpoint, region and credentials of the stage's AWS. */
	client: Record<string, unknown>
	/** At most this many bodies printed per queue. Default 5. */
	maxBodies?: number
	/** The project segment of the queues' names (`<stage>-<project>-…`). */
	project: string
	/**
	 * How long the end waits for the source queues to empty before it reads
	 * the dead letters, in seconds. Default 120 — longer than a function's
	 * timeout, so a slow delivery finishes; a message still there after it
	 * failed at least once and is retrying.
	 */
	settleSeconds?: number
	sqs: DeadLetterSqsModule
	stage: string
}

/** One queue the run left messages in: its name, how many, and the first bodies read. */
export type DeadLetterQueue = {
	bodies: string[]
	count: number
	name: string
}

/** What the run's end found: the dead letters, and what was still retrying in a source queue. */
export type StageQueuesReport = {
	/** Dead-letter queues read. */
	read: number
	/** Source queues still holding messages once the settle ran out — behind or failing (no bodies: reading would count as a receive). */
	retrying: DeadLetterQueue[]
	queues: DeadLetterQueue[]
}

const DEFAULT_DEAD_LETTER_BODIES = 5
const DEFAULT_SETTLE_SECONDS = 120
const SETTLE_POLL_MILLISECONDS = 2000
const DEPTH_CONCURRENCY = 8
const SQS_RECEIVE_LIMIT = 10

type SqsClient = InstanceType<DeadLetterSqsModule['SQSClient']>

/** A queue of the stage's dead letters: `<stage>-<project>-…-dlq`. */
export function isDeadLetterQueue(
	name: string,
	stage: string,
	project: string,
): boolean {
	return name.startsWith(`${stage}-${project}-`) && name.endsWith('-dlq')
}

function queueNameOf(url: string): string {
	return url.slice(url.lastIndexOf('/') + 1)
}

/** Every queue of the stage, every page of the listing. */
async function stageQueueUrls(
	client: SqsClient,
	source: DeadLetterQueueSource,
): Promise<string[]> {
	const { ListQueuesCommand } = source.sqs
	const urls: string[] = []
	let nextToken: string | undefined

	do {
		const listed = (await client.send(
			new ListQueuesCommand({
				MaxResults: 1000,
				QueueNamePrefix: `${source.stage}-${source.project}-`,
				...(nextToken
					? {
							NextToken: nextToken,
						}
					: {}),
			}),
		)) as {
			NextToken?: string
			QueueUrls?: string[]
		}

		urls.push(...(listed.QueueUrls ?? []))
		nextToken = listed.NextToken
	} while (nextToken)

	return urls
}

/** How many messages a queue holds: waiting, in flight and delayed. */
async function depthOf(
	client: SqsClient,
	source: DeadLetterQueueSource,
	url: string,
): Promise<number> {
	const attributes = (await client.send(
		new source.sqs.GetQueueAttributesCommand({
			AttributeNames: [
				'ApproximateNumberOfMessages',
				'ApproximateNumberOfMessagesDelayed',
				'ApproximateNumberOfMessagesNotVisible',
			],
			QueueUrl: url,
		}),
	)) as {
		Attributes?: Record<string, string>
	}
	const values = attributes.Attributes ?? {}

	return (
		Number(values.ApproximateNumberOfMessages ?? 0) +
		Number(values.ApproximateNumberOfMessagesDelayed ?? 0) +
		Number(values.ApproximateNumberOfMessagesNotVisible ?? 0)
	)
}

/** The queues of the list that hold something, with how many. */
async function nonEmpty(
	client: SqsClient,
	source: DeadLetterQueueSource,
	urls: readonly string[],
): Promise<
	{
		count: number
		url: string
	}[]
> {
	const found: {
		count: number
		url: string
	}[] = []

	// A few at a time: one by one, the hundred queues of a stage took longer
	// than the tests of a small run.
	for (let start = 0; start < urls.length; start += DEPTH_CONCURRENCY) {
		const depths = await Promise.all(
			urls.slice(start, start + DEPTH_CONCURRENCY).map(async (url) => ({
				count: await depthOf(client, source, url),
				url,
			})),
		)

		found.push(...depths.filter(({ count }) => count > 0))
	}

	return found
}

/**
 * The stage's queues at the run's end. First the source queues are given
 * time to empty (`settleSeconds`): a delivery still running finishes, and
 * one that failed reaches its dead-letter queue or is still retrying when
 * the time runs out. Then every dead-letter queue is read, with how many
 * messages it holds and up to `maxBodies` of their bodies — read with a
 * visibility of zero, so reading moves nothing. Only queues that hold
 * something are returned.
 */
export async function readDeadLetterQueues(
	source: DeadLetterQueueSource,
	wait: (milliseconds: number) => Promise<void> = (milliseconds) =>
		new Promise((resolve) => setTimeout(resolve, milliseconds)),
	now: () => number = Date.now,
): Promise<StageQueuesReport> {
	const client = new source.sqs.SQSClient(source.client)
	const maxBodies = source.maxBodies ?? DEFAULT_DEAD_LETTER_BODIES
	const settleMilliseconds =
		(source.settleSeconds ?? DEFAULT_SETTLE_SECONDS) * 1000

	try {
		const urls = await stageQueueUrls(client, source)
		const isDead = (url: string) =>
			isDeadLetterQueue(queueNameOf(url), source.stage, source.project)
		const deadLetterUrls = urls.filter(isDead)
		const sourceUrls = urls.filter((url) => !isDead(url))
		// The wait is measured on the clock, reads included: on a deep queue one
		// read takes seconds, and counting only the pauses stretched 120 s
		// into half an hour.
		const deadline = now() + settleMilliseconds
		let retrying = await nonEmpty(client, source, sourceUrls)

		while (retrying.length > 0 && now() < deadline) {
			await wait(SETTLE_POLL_MILLISECONDS)
			retrying = await nonEmpty(
				client,
				source,
				retrying.map((queue) => queue.url),
			)
		}

		const queues: DeadLetterQueue[] = []

		for (const { count, url } of await nonEmpty(
			client,
			source,
			deadLetterUrls,
		)) {
			const received =
				maxBodies > 0
					? ((await client.send(
							new source.sqs.ReceiveMessageCommand({
								MaxNumberOfMessages: Math.min(maxBodies, SQS_RECEIVE_LIMIT),
								QueueUrl: url,
								VisibilityTimeout: 0,
								WaitTimeSeconds: 0,
							}),
						)) as {
							Messages?: {
								Body?: string
							}[]
						})
					: {}

			queues.push({
				bodies: (received.Messages ?? [])
					.slice(0, maxBodies)
					.map((message) => message.Body ?? ''),
				count,
				name: queueNameOf(url),
			})
		}

		return {
			queues,
			read: deadLetterUrls.length,
			retrying: retrying.map(({ count, url }) => ({
				bodies: [],
				count,
				name: queueNameOf(url),
			})),
		}
	} finally {
		client.destroy()
	}
}

/**
 * The report of a run that left dead letters, or messages still retrying:
 * the totals, then each queue with its count and the bodies read from it.
 */
export function deadLetterReport(
	queues: readonly DeadLetterQueue[],
	retrying: readonly DeadLetterQueue[] = [],
): string {
	const total = queues.reduce((sum, queue) => sum + queue.count, 0)
	const pending = retrying.reduce((sum, queue) => sum + queue.count, 0)

	return [
		...(queues.length > 0
			? [
					`the run left ${total} message(s) in ${queues.length} dead-letter queue(s) — each is a defect of the suite or of the code, never noise:`,
					...queues.flatMap((queue) => [
						`  ${queue.name}: ${queue.count}`,
						...queue.bodies.map((body) => `    ${body}`),
						...(queue.count > queue.bodies.length
							? [
									`    … ${queue.count - queue.bodies.length} more not printed`,
								]
							: []),
					]),
				]
			: []),
		...(retrying.length > 0
			? [
					`${pending} message(s) still in ${retrying.length} source queue(s) once the wait ran out — the workers fell behind the run, or a delivery is failing on its way to the dead letters (the worker's log names each failure):`,
					...retrying.map((queue) => `  ${queue.name}: ${queue.count}`),
				]
			: []),
	].join('\n')
}

/**
 * The dead-letter gate, at the run's end: once the source queues settle,
 * every dead-letter queue of the stage must be empty. A message there is an
 * event a consumer failed on to the last retry — the run fails, printing each
 * queue, its count and its first bodies. A source queue still holding
 * messages when the wait runs out is warned about, not failed: behind is not
 * broken. Clean, it prints how many dead-letter queues it read.
 */
export async function assertNoDeadLetters(
	source: DeadLetterQueueSource,
	wait?: (milliseconds: number) => Promise<void>,
	now?: () => number,
): Promise<void> {
	const { queues, read, retrying } = await readDeadLetterQueues(
		source,
		wait,
		now,
	)

	if (queues.length > 0) {
		throw new Error(deadLetterReport(queues, retrying))
	}

	// Still queued is not a dead letter: the workers fell behind, or a
	// delivery is failing and reaches its dead-letter queue later. Printed,
	// never silent — the next run's setup purges what is left.
	if (retrying.length > 0) {
		console.warn(deadLetterReport([], retrying))
	}

	console.info(`dead-letter queues: ${read} read, all empty`)
}

/**
 * The project's dead-letter source (`deadLetterQueuesModule`), imported
 * through Vite at the setup, called at the run's end — when the stage's
 * environment is the run's own.
 */
async function importDeadLetterSource(
	project: TestProject,
): Promise<(() => DeadLetterQueueSource) | undefined> {
	const module = project.config.provide?.deadLetterQueuesModule

	if (!module) {
		return undefined
	}

	const { deadLetterQueues } = await project.import<{
		deadLetterQueues?: () => DeadLetterQueueSource
	}>(module)

	if (typeof deadLetterQueues !== 'function') {
		throw new Error(
			`${module} exports no deadLetterQueues(): the stage's dead-letter queues the run's end reads`,
		)
	}

	return deadLetterQueues
}

/**
 * Operations of the contract the API does not serve yet, each with why:
 * `'@<audience>.<operationId>': 'reason'`. The comparison accepts exactly
 * their `missing-in-api`, prints them on every run, and refuses an entry that
 * names no route of the contract, gives no reason, or whose operation the API
 * already serves — the list only shrinks.
 */
export type PendingOperations = Readonly<Record<string, string>>

/** A pending entry resolved to the operation the comparison names. */
export type PendingOperation = {
	audience: string
	key: string
	operation: string
	reason: string
}

/**
 * The drift split by the pending list: what is accepted (each pending entry,
 * resolved), and what still refuses the run — every other difference, and a
 * pending entry the API now serves.
 */
export function splitPendingDrift(
	contract: Contract,
	drift: readonly ContractDrift[],
	pending: PendingOperations,
): {
	blocking: string[]
	pending: PendingOperation[]
} {
	const resolved = Object.entries(pending).map(([key, reason]) => {
		const route = contract.routes.find(
			(candidate) => `@${candidate.audience}.${candidate.operationId}` === key,
		)

		if (!route) {
			throw new Error(
				`pending operation ${key} names no route of the contract — write it as @<audience>.<operationId>, or remove it`,
			)
		}

		if (reason.trim() === '') {
			throw new Error(`pending operation ${key} gives no reason`)
		}

		return {
			audience: route.audience,
			key,
			operation: `${route.method} /${route.path}`,
			reason,
		}
	})
	const isPending = (difference: ContractDrift) =>
		difference.problem === 'missing-in-api' &&
		resolved.some(
			(entry) =>
				entry.audience === difference.audience &&
				entry.operation === difference.operation,
		)
	const served = resolved.filter(
		(entry) =>
			!drift.some(
				(difference) =>
					difference.problem === 'missing-in-api' &&
					difference.audience === entry.audience &&
					difference.operation === entry.operation,
			),
	)

	return {
		blocking: [
			...drift
				.filter((difference) => !isPending(difference))
				.map((difference) => JSON.stringify(difference)),
			...served.map(
				(entry) =>
					`pending operation ${entry.key} (${entry.audience} ${entry.operation}) is served by the API now — remove it from the pending list`,
			),
		],
		pending: resolved,
	}
}

/**
 * The OpenAPI the API publishes, audience by audience, against the contract:
 * empty is the only answer the suite runs on, but for the operations the
 * project declares pending (each printed with its reason). Each finding names the route
 * and what differs, so the drift is fixed where it is — the controller, or
 * the contract through the Design.
 */
export async function assertApiIsTheContract(
	target: Pick<StageTarget, 'apiUrl'>,
	contract: Contract,
	pendingOperations: PendingOperations = {},
): Promise<void> {
	const documents: Record<string, Record<string, unknown>> = {}

	for (const audience of audiencesOf(contract)) {
		const response = await fetch(`${target.apiUrl}/api/v1/${audience}/openapi`)

		if (!response.ok) {
			throw new Error(
				`${target.apiUrl} publishes no OpenAPI for ${audience} (${response.status}): the API under test is not the one the contract declares`,
			)
		}

		documents[audience] = (await response.json()) as Record<string, unknown>
	}

	const drift = diffContract(contract, documents)
	const undeclaredAccess = drift.filter(({ problem }) => problem === 'access')

	// One cause, told once: every guarded route differs until the contract
	// knows what the guards know.
	if (contract.access === undefined && undeclaredAccess.length > 0) {
		throw new Error(
			`the contract is not told who may call each audience, and ${undeclaredAccess.length} route(s) of the API are guarded: pass defineContract({ access }) the audiences AccessModule.register receives, so each route declares its 401 and its 403`,
		)
	}

	const { blocking, pending } = splitPendingDrift(
		contract,
		drift,
		pendingOperations,
	)

	if (pending.length > 0) {
		console.info(
			`the contract declares ${pending.length} operation(s) the API does not serve yet, accepted as pending:\n${pending
				.map(
					(entry) =>
						`  @${entry.audience} ${entry.operation} — ${entry.reason}`,
				)
				.join('\n')}`,
		)
	}

	if (blocking.length > 0) {
		throw new Error(
			`the API at ${target.apiUrl} is not its contract — ${blocking.length} difference(s):\n${blocking
				.map((difference) => `  ${difference}`)
				.join('\n')}`,
		)
	}
}

/**
 * The files of the suite no project runs, and those more than one runs: a
 * suite split by domain must run each file once.
 */
export function filesOutsideOneProject(
	suiteFiles: readonly string[],
	projectFiles: Readonly<Record<string, readonly string[]>>,
): {
	orphans: string[]
	shared: string[]
} {
	const orphans: string[] = []
	const shared: string[] = []

	for (const file of suiteFiles) {
		const owners = Object.entries(projectFiles)
			.filter(([, files]) => files.includes(file))
			.map(([name]) => name)

		if (owners.length === 0) {
			orphans.push(file)
		}

		if (owners.length > 1) {
			shared.push(`${file} (${owners.join(', ')})`)
		}
	}

	return {
		orphans,
		shared,
	}
}

/**
 * When the config splits the suite in projects and the run takes all of
 * them: every file of the suite (`e2e/**\/*.e2e.test.ts` under the root)
 * runs in exactly one — a new domain folder no project names never passes
 * unnoticed. A run of chosen projects (`--project`) is not checked.
 */
async function assertEveryFileInOneProject(
	project: TestProject,
): Promise<void> {
	const vitest = project.vitest as TestProject['vitest'] | undefined

	if (!vitest) {
		return
	}

	const projects = vitest.projects.filter(
		(candidate) => !candidate.isRootProject(),
	)
	const chosen = vitest.config.project?.length ?? 0

	if (projects.length === 0 || chosen > 0) {
		return
	}

	const suite = await vitest.getRootProject().globTestFiles()
	const projectFiles: Record<string, string[]> = {}

	for (const candidate of projects) {
		projectFiles[candidate.name] = (await candidate.globTestFiles()).testFiles
	}

	const { orphans, shared } = filesOutsideOneProject(
		suite.testFiles,
		projectFiles,
	)

	if (orphans.length > 0 || shared.length > 0) {
		throw new Error(
			[
				'the E2E projects must run every file of the suite once:',
				...orphans.map((file) => `  in no project: ${file}`),
				...shared.map((file) => `  in more than one: ${file}`),
			].join('\n'),
		)
	}
}
