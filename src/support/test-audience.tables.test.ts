import { boolean, pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'

import { DEFAULT_TEST_AUDIENCE_MODEL } from '@/test-audience.module.js'

import {
	asColumnValue,
	asColumnValues,
	assertReleasedWith,
} from '@/support/test-audience.tables.js'

const user = pgTable('user', {
	user_id: text('user_id').primaryKey(),
})

const crewMember = pgTable('crew_member', {
	approver_user_id: text('approver_user_id')
		.notNull()
		.references(() => user.user_id),
	candidate_user_id: text('candidate_user_id').references(() => user.user_id),
	crew_member_id: text('crew_member_id').primaryKey(),
	is_test: boolean('is_test').notNull(),
	name: text('name').notNull(),
	organization_id: text('organization_id'),
	proposed_at: timestamp('proposed_at'),
	viewer_user_id: text('viewer_user_id').references(() => user.user_id, {
		onDelete: 'set null',
	}),
})

const event = pgTable('event', {
	event_id: text('event_id').primaryKey(),
	starts_at: timestamp('starts_at', {
		withTimezone: true,
	}),
	title: text('title'),
})

describe('asColumnValue', () => {
	it('takes an ISO string into a timestamp column as a Date, and leaves the rest as JSON carried it', () => {
		expect(
			asColumnValue(event, 'starts_at', '2026-12-20T09:00:00.000Z'),
		).toEqual(new Date('2026-12-20T09:00:00.000Z'))
		expect(asColumnValue(event, 'starts_at', null)).toBeNull()
		expect(asColumnValue(event, 'title', '2026-12-20T09:00:00.000Z')).toBe(
			'2026-12-20T09:00:00.000Z',
		)
		expect(asColumnValue(event, 'missing', 'x')).toBe('x')
	})
})

describe('asColumnValues', () => {
	it('takes a whole row as its columns take it', () => {
		expect(
			asColumnValues(event, {
				event_id: 'evn_1',
				starts_at: '2026-12-20T09:00:00.000Z',
				title: 'Downwind',
			}),
		).toEqual({
			event_id: 'evn_1',
			starts_at: new Date('2026-12-20T09:00:00.000Z'),
			title: 'Downwind',
		})
	})
})

describe('assertReleasedWith', () => {
	const check = (keys: Record<string, string[]>, table = 'crew_member') =>
		assertReleasedWith(
			{
				crew_member: crewMember,
				user,
			},
			DEFAULT_TEST_AUDIENCE_MODEL,
			{
				[table]: keys,
			},
		)

	it('takes an optional key to a person and columns that take a null', () => {
		expect(() =>
			check({
				candidate_user_id: [
					'proposed_at',
				],
			}),
		).not.toThrow()
	})

	it('refuses a table or a column the schema has not', () => {
		expect(() =>
			check(
				{
					candidate_user_id: [],
				},
				'crew',
			),
		).toThrow(/no table "crew"/u)
		expect(() =>
			check({
				candidate_user_id: [
					'proposed_on',
				],
			}),
		).toThrow(/no column "proposed_on"/u)
	})

	it.each([
		'name',
		'approver_user_id',
		'viewer_user_id',
	])('refuses "%s", a column the purge never clears', (column) => {
		expect(() =>
			check({
				[column]: [
					'proposed_at',
				],
			}),
		).toThrow(/which the purge never clears/u)
	})

	it.each([
		[
			'name',
			/it is not null/u,
		],
		[
			'organization_id',
			/it is the tenant column/u,
		],
	])('refuses to clear "%s" with the key', (column, message) => {
		expect(() =>
			check({
				candidate_user_id: [
					column,
				],
			}),
		).toThrow(message)
	})
})
