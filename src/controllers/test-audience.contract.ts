import { z } from 'zod'

import {
	MINIMUM_SWEEP_IDLE_HOURS,
	TEST_FACTORY_NAME_PATTERN,
	TEST_RUN_HEADER,
	TEST_RUN_ID_PATTERN,
} from '@/test-audience.constants.js'

export const testRunIdSchema = z.string().regex(TEST_RUN_ID_PATTERN).meta({
	description: 'Test run id',
	example: 'e2e-202611231200-1a2b3c4d',
})

export const testRunPathParameters = z.object({
	run_id: testRunIdSchema,
})

export const testRunResponse = z.object({
	created_at: z.date(),
	run_id: testRunIdSchema,
})

export const testRunOpenedResponse = testRunResponse.extend({
	address_domain: z.string().meta({
		description: 'The domain every address of the run lives under',
		example: 'e2e.acme.dev',
	}),
	address_prefix: z.string().meta({
		description: 'What every address of the run starts with',
		example: 'e2e+dev-e2e-202611231200-1a2b3c4d-',
	}),
	phone_country: z.string().meta({
		description:
			'The country of every number of the run, ISO 3166-1 alpha-2, lowercase: the NANP fiction block',
		example: 'us',
	}),
	phone_prefixes: z.array(z.string()).meta({
		description:
			"The run's phone range: each prefix followed by two digits is a number of it, E.164, reserved for fiction (NANP 555-0100 to 555-0199)",
		example: [
			'+120155501',
			'+120255501',
		],
	}),
	phone_taken: z.array(z.string()).meta({
		description:
			"The numbers of the run's range a person already holds — left by an aborted run that shares the range — E.164: the client never hands them",
		example: [
			'+12015550103',
		],
	}),
})

export const testRunMessagesQuery = z.object({
	to: z.string().min(1).max(320).meta({
		description:
			"An address of the run, a number of its phone range, or the phone of one of the run's people",
		example: 'e2e+dev-e2e-202611231200-1a2b3c4d-ana@e2e.acme.dev',
	}),
})

/**
 * Each message as the JSON text the sender kept. A message carries what the
 * person receives — a code, an invitation's token — and every response
 * strips a \`token\` at any depth; the mailbox exists to hand it over, so it
 * answers text, which the client parses.
 */
export const testRunMessagesResponse = z.object({
	messages: z.array(z.string()),
})

export const testRowPathParameters = z.object({
	row_id: z.string().min(1).max(200).meta({
		description: 'The primary key of the row',
		example: 'usr_00VdE0G3dfqGMeKg0JaM0PDl',
	}),
	table: z
		.string()
		.regex(/^[a-z][a-z0-9_]*$/u)
		.meta({
			description: 'The table of the row',
			example: 'user',
		}),
})

export const testRowTablePathParameters = testRowPathParameters.pick({
	table: true,
})

export const testRowFindQuery = z
	.object({})
	.catchall(
		z.union([
			z.string().min(1).max(200),
			z.array(z.string().min(1).max(200)).min(1).max(200),
		]),
	)
	.meta({
		description:
			'Column = value, every one held: a column repeated holds any of its values',
		example: {
			user_id: 'usr_00VdE0G3dfqGMeKg0JaM0PDl',
		},
	})

export const testRowFindResponse = z.object({
	rows: z.array(z.record(z.string(), z.unknown())),
})

export const testRowChangeBody = z.object({
	changes: z.record(z.string(), z.unknown()),
})

export const testRowResponse = z.record(z.string(), z.unknown())

export const testRunDescriptionResponse = testRunResponse.extend({
	rows: z.record(z.string(), z.number().int()),
})

const providerReport = z.union([
	z.object({
		provider: z.string(),
		purged: z.number().int(),
		status: z.literal('purged'),
	}),
	z.object({
		error: z.string(),
		provider: z.string(),
		status: z.literal('failed'),
	}),
])

export const testRunCleanupResponse = z.object({
	ledger_removed: z.boolean(),
	providers: z.array(providerReport),
	refused_organization_ids: z.array(z.string()),
	run_id: z.string(),
	tables: z.record(z.string(), z.number().int()),
})

export const testRunLedgerBody = z.object({
	entries: z
		.array(
			z.object({
				id: z.string().min(1),
				table: z.string().min(1),
			}),
		)
		.min(1)
		.max(500),
})

export const testRunLedgerResponse = z.object({
	recorded: z.number().int(),
})

export const testTenantBody = z.object({
	attributes: z
		.record(z.string(), z.unknown())
		.optional()
		.meta({
			description:
				"What the test asks of the tenant beyond the defaults, read by the project's factory: a person with no organization, a profile, a member of a tenant the run holds",
			example: {
				kind: 'person',
			},
		}),
	label: z.string().min(1).max(120),
	transaction_id: z.string().min(1).max(200).optional().meta({
		description:
			'An authorization in progress the owner completes, as their sign-in would have: the answer says where to go next',
	}),
})

export const testTenantResponse = z
	.object({
		email: z.string(),
		organization_id: z.string().optional(),
		phone: z.string().optional(),
		redirect_to: z.string().optional(),
		user_id: z.string(),
	})
	.catchall(z.unknown())

export const testFactoryPathParameters = z.object({
	name: z.string().max(120).regex(TEST_FACTORY_NAME_PATTERN).meta({
		description: 'A factory of the project, by its name',
		example: 'stock-level.set',
	}),
	run_id: testRunIdSchema,
})

export const testFactoryBody = z.record(z.string(), z.unknown()).meta({
	description: "The factory's input, validated by the factory itself",
})

export const testFactoryResponse = z.record(z.string(), z.unknown()).meta({
	description: 'What the factory answered, as it answered it',
})

export const testRunFrozenBody = z.object({
	organization_ids: z.array(z.string().min(1)).max(500).default([]),
	user_ids: z.array(z.string().min(1)).max(500).default([]),
})

export const testRunFrozenResponse = z.object({
	organization_ids: z.array(z.string()),
	user_ids: z.array(z.string()),
})

export const testOperatorBody = z.object({
	keys: z
		.array(z.string().min(1).max(200))
		.max(200)
		.optional()
		.meta({
			description:
				"The only keys the operator holds, each of the platform audience: a run-scoped platform role of their own. Absent: the platform's operator role",
			example: [
				'backoffice:organization.read',
			],
		}),
	label: z.string().min(1).max(120).meta({
		description:
			"Names the operator's address in the run: e2e+<stage>-<run_id>-<label>@<domain>",
		example: 'operator',
	}),
	transaction_id: z.string().min(1).max(200).optional().meta({
		description:
			'An authorization in progress the operator completes, as a password would have: the answer says where to go next',
	}),
})

export const testOperatorResponse = z
	.object({
		email: z.string(),
		keys: z.array(z.string()).optional(),
		organization_id: z.string(),
		phone: z.string().optional(),
		redirect_to: z.string().optional(),
		user_id: z.string(),
	})
	.catchall(z.unknown())

export const testSeedPathParameters = z.object({
	table: z
		.string()
		.regex(/^[a-z][a-z0-9_]*$/u)
		.meta({
			description: 'The table to seed',
			example: 'workspace',
		}),
})

export const testSeedHeaders = z.object({
	[TEST_RUN_HEADER]: testRunIdSchema,
})

export const testSeedBody = z.object({
	rows: z.array(z.record(z.string(), z.unknown())).min(1).max(500),
})

export const testSeedResponse = z.object({
	rows: z.array(z.record(z.string(), z.unknown())),
})

export const testSweepBody = z.object({
	older_than_hours: z
		.number()
		.int()
		.min(MINIMUM_SWEEP_IDLE_HOURS)
		.max(720)
		.optional()
		.meta({
			description: 'How long a run sits idle before it is swept; 24 at least',
			example: 24,
		}),
})

export const testSweepResponse = z.object({
	created_before: z.string(),
	failed_run_ids: z.array(z.string()),
	orphan_organizations: z.number().int(),
	orphan_users: z.number().int(),
	orphans_purged: z.boolean(),
	providers: z.array(providerReport),
	runs: z.array(testRunCleanupResponse),
})

/** What each route reads from its request, for `RequestInput<…>`. */
export type TestRunRequest = {
	pathParameters: typeof testRunPathParameters
}

export type TestRunLedgerRequest = {
	body: typeof testRunLedgerBody
	pathParameters: typeof testRunPathParameters
}

export type TestRunMessagesRequest = {
	pathParameters: typeof testRunPathParameters
	query: typeof testRunMessagesQuery
}

export type TestRowRequest = {
	headers: typeof testSeedHeaders
	pathParameters: typeof testRowPathParameters
}

export type TestRowFindRequest = {
	headers: typeof testSeedHeaders
	pathParameters: typeof testRowTablePathParameters
	query: typeof testRowFindQuery
}

export type TestRowChangeRequest = TestRowRequest & {
	body: typeof testRowChangeBody
}

export type TestTenantRequestSchema = {
	body: typeof testTenantBody
	pathParameters: typeof testRunPathParameters
}

export type TestFactoryRequestSchema = {
	body: typeof testFactoryBody
	pathParameters: typeof testFactoryPathParameters
}

export type TestRunFrozenRequest = {
	body: typeof testRunFrozenBody
	pathParameters: typeof testRunPathParameters
}

export type TestOperatorRequestSchema = {
	body: typeof testOperatorBody
	pathParameters: typeof testRunPathParameters
}

export type TestSeedRequest = {
	body: typeof testSeedBody
	headers: typeof testSeedHeaders
	pathParameters: typeof testSeedPathParameters
}

export type TestSweepRequest = {
	body: typeof testSweepBody
}
