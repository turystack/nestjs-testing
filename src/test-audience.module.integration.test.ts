import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type INestApplication, Module } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { ConfigModule } from '@turystack/nestjs-config'
import { ContextModule } from '@turystack/nestjs-context'
import {
	DatabaseModule,
	defineDatabaseSchema,
} from '@turystack/nestjs-database'
import {
	createSchemaBuilder,
	materializeSchema,
} from '@turystack/nestjs-database/postgresql'
import { Server } from '@turystack/nestjs-server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { TEST_INBOX_STORE } from '@/test-audience.constants.js'
import { TestAudienceModule } from '@/test-audience.module.js'
import { testAudienceTables } from '@/test-audience.schema.js'
import type {
	TestAudienceOptions,
	TestAudienceOptionsInput,
	TestInboxOptions,
} from '@/test-audience.types.js'

import {
	MemoryTestInboxStore,
	type TestInboxStore,
} from '@/inbox/test-inbox.store.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? ''

const databaseSchema = defineDatabaseSchema((schema) => ({
	organization: schema.table({
		created_at: schema
			.timestamp({
				withTimezone: true,
			})
			.notNull()
			.defaultNow(),
		organization_id: schema.id('org'),
	}),
	user: schema.table({
		created_at: schema
			.timestamp({
				withTimezone: true,
			})
			.notNull()
			.defaultNow(),
		email: schema.text().notNull(),
		user_id: schema.id('usr'),
	}),
	...testAudienceTables(schema),
}))

const options: TestAudienceOptions = {
	apiKey: undefined,
	emailDomain: 'e2e.acme.test',
	stage: 'dev',
	tables: materializeSchema(databaseSchema(createSchemaBuilder())),
	tenantFactory: class {
		async create() {
			return {
				email: 'never',
				user_id: 'never',
			}
		}
	},
}

const importsOf = (input: TestAudienceOptionsInput) => [
	ContextModule.register(),
	DatabaseModule.register(
		{
			adapter: 'postgresql',
			postgresql: {
				url: DATABASE_URL,
			},
			schemaResolver: databaseSchema as never,
		},
		{
			tables: {
				organization: {},
				user: {},
			} as never,
		},
	),
	TestAudienceModule.register(input),
]

describe('TestAudienceModule.register', () => {
	const directory = mkdtempSync(join(tmpdir(), 'test-inbox-module-'))

	afterEach(() => {
		vi.unstubAllEnvs()
		rmSync(directory, {
			force: true,
			recursive: true,
		})
	})

	it('reads its options from the configuration, once it is loaded', async () => {
		vi.stubEnv('TEST_INBOX_BUCKET', 'acme-dev-test-inbox')

		const moduleRef = await Test.createTestingModule({
			imports: [
				ConfigModule.register({
					envFilePath: false,
					schema: {
						TEST_INBOX_BUCKET: z.string(),
					} as never,
				}),
				...importsOf((config) => ({
					...options,
					inbox: {
						bucket: config.get('TEST_INBOX_BUCKET' as never) as string,
						region: 'sa-east-1',
					},
				})),
			],
		}).compile()

		expect(moduleRef.get(TEST_INBOX_STORE)).toMatchObject({
			bucket: 'acme-dev-test-inbox',
			name: 's3',
		})
		await moduleRef.close()
	})

	it('says a config function needs ConfigModule when there is none', async () => {
		await expect(
			Test.createTestingModule({
				imports: importsOf(() => options),
			}).compile(),
		).rejects.toThrow(
			'requires ConfigModule (@turystack/nestjs-config) to be registered',
		)
	})

	it.each<{
		inbox: TestInboxOptions | undefined
		name: string
	}>([
		{
			inbox: undefined,
			name: 'memory',
		},
		{
			inbox: {
				directory,
			},
			name: 'directory',
		},
		{
			inbox: {
				emulator: 'http://localhost:4566',
			},
			name: 'emulator-ses',
		},
	])(
		'keeps the mail in the store `inbox` names: $name',
		async ({ inbox, name }) => {
			const moduleRef = await Test.createTestingModule({
				imports: importsOf({
					...options,
					inbox,
				}),
			}).compile()

			expect(moduleRef.get<TestInboxStore>(TEST_INBOX_STORE).name).toBe(name)
			await moduleRef.close()
		},
	)

	it('keeps the mail in the store it is given', async () => {
		const store = new MemoryTestInboxStore()
		const moduleRef = await Test.createTestingModule({
			imports: importsOf({
				...options,
				inbox: {
					store,
				},
			}),
		}).compile()

		expect(moduleRef.get(TEST_INBOX_STORE)).toBe(store)
		await moduleRef.close()
	})

	it('is closed on a stage without a key: no key opens it, an empty one included', async () => {
		@Module({
			imports: importsOf(options),
		})
		class AppModule {}

		const application: INestApplication = await Server.create(AppModule, {
			description: 'test audience',
			port: 0,
			title: 'test audience',
		})

		try {
			for (const headers of [
				undefined,
				{
					'x-api-key': '',
				},
				{
					'x-api-key': 'anything',
				},
			]) {
				const response = await fetch(
					`${await application.getUrl()}/api/v1/test/runs`,
					{
						headers,
						method: 'POST',
					},
				)

				expect(response.status).toBe(401)
			}
		} finally {
			await application.close()
		}
	})
})
