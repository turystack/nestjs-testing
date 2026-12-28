import { defineContract, defineRoute } from '@turystack/nestjs-server/contract'
import { z } from 'zod'

/** A contract of one route: what the setup holds a published OpenAPI to. */
export const contract = defineContract({
	routes: [
		defineRoute({
			audience: 'console',
			method: 'GET',
			mocks: {
				default: {
					name: 'Ana',
				},
			},
			operationId: 'getProfile',
			path: 'profile',
			response: z.object({
				name: z.string(),
			}),
			summary: 'Read the profile',
			tag: 'Profile',
		}),
	],
	title: 'fixture',
})
