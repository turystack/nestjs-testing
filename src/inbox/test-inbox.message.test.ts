import { describe, expect, it } from 'vitest'

import {
	addressOfTestInboxKey,
	encodeTestMessage,
	parseTestInboxMessage,
	receivedAtOfTestInboxKey,
	renderTestInboxMessage,
	TEST_MESSAGE_HEADER,
	testInboxKey,
} from '@/inbox/test-inbox.message.js'

const RECEIVED_AT = new Date('2026-11-23T12:00:00.000Z')
const ADDRESS = 'e2e+dev-e2e-202611231200-1a2b3c4d-invitee@e2e.dev.acme.com'
const INVITATION = {
	channel: 'email',
	kind: 'invitation',
	link: 'https://dev-auth.acme.com/invitation?token=a-token',
	to: ADDRESS,
	token: 'a-token',
}

describe('the test inbox keys', () => {
	it('files a message under its address, lowercase, by when it arrived', () => {
		const key = testInboxKey(ADDRESS.toUpperCase(), RECEIVED_AT, 'm-1')

		expect(key).toBe(`inbox/${ADDRESS}/2026-11-23T12:00:00.000Z-m-1.eml`)
		expect(addressOfTestInboxKey(key)).toBe(ADDRESS)
		expect(receivedAtOfTestInboxKey(key)).toEqual(RECEIVED_AT)
	})

	it('reads no address nor time from a key of another shape', () => {
		expect(addressOfTestInboxKey('raw/m-1')).toBeUndefined()
		expect(receivedAtOfTestInboxKey(`inbox/${ADDRESS}/m-1.eml`)).toBeUndefined()
	})
})

describe('a message of the test inbox', () => {
	it('reads back the JSON a kept message was written with', () => {
		const raw = renderTestInboxMessage({
			message: INVITATION,
			messageId: 'm-1',
			receivedAt: RECEIVED_AT,
			subject: 'invitation',
		})

		expect(parseTestInboxMessage(raw, ADDRESS)).toEqual(INVITATION)
	})

	it('reads the JSON from a header SES folded over lines, among real MIME', () => {
		const encoded = encodeTestMessage(INVITATION)
		const raw = [
			'Return-Path: <no-reply@dev.acme.com>',
			'From: Acme <no-reply@dev.acme.com>',
			`To: ${ADDRESS}`,
			'Subject: You are invited',
			`${TEST_MESSAGE_HEADER}: ${encoded.slice(0, 40)}`,
			` ${encoded.slice(40, 90)}`,
			`\t${encoded.slice(90)}`,
			'MIME-Version: 1.0',
			'Content-Type: multipart/alternative; boundary="b"',
			'',
			'--b',
			`${TEST_MESSAGE_HEADER}: not the header`,
			'--b--',
		].join('\r\n')

		expect(parseTestInboxMessage(raw, ADDRESS)).toEqual(INVITATION)
	})

	it('reads the html and text of the MIME body SES received — quoted-printable and base64 — beside the JSON', () => {
		const encoded = encodeTestMessage(INVITATION)
		const text = Buffer.from('Você foi convidado: •••• 4321', 'utf8').toString(
			'base64',
		)
		const raw = [
			'From: Acme <no-reply@dev.acme.com>',
			`To: ${ADDRESS}`,
			`${TEST_MESSAGE_HEADER}: ${encoded}`,
			'MIME-Version: 1.0',
			'Content-Type: multipart/mixed; boundary="outer"',
			'',
			'--outer',
			'Content-Type: multipart/alternative; boundary=inner',
			'',
			'--inner',
			'Content-Type: text/plain; charset=UTF-8',
			'Content-Transfer-Encoding: base64',
			'',
			text,
			'--inner',
			'Content-Type: text/html; charset=UTF-8',
			'Content-Transfer-Encoding: quoted-printable',
			'',
			'<p style=3D"color:#333">Voc=C3=AA foi convidado: =E2=80=A2=E2=80=A2=E2=80=A2=E2=80=A2 4321=',
			'</p>',
			'--inner--',
			'--outer',
			'Content-Type: text/html',
			'Content-Disposition: attachment; filename="other.html"',
			'',
			'<p>attachment</p>',
			'--outer--',
			'',
		].join('\r\n')

		expect(parseTestInboxMessage(raw, ADDRESS)).toEqual({
			...INVITATION,
			html: '<p style="color:#333">Você foi convidado: •••• 4321</p>\r\n',
			text: 'Você foi convidado: •••• 4321',
		})
	})

	it('keeps the html and text the JSON carries over the MIME body', () => {
		const carried = {
			...INVITATION,
			html: '<p>carried</p>',
			text: 'carried',
		}
		const raw = [
			`To: ${ADDRESS}`,
			`${TEST_MESSAGE_HEADER}: ${encodeTestMessage(carried)}`,
			'Content-Type: text/html; charset=utf-8',
			'',
			'<p>from the body</p>',
		].join('\r\n')

		expect(parseTestInboxMessage(raw, ADDRESS)).toEqual(carried)
	})

	it('answers who sent it and its subject when it carries no JSON', () => {
		const raw = 'From: someone@else.com\nSubject: Hello\n\nbody'

		expect(parseTestInboxMessage(raw, ADDRESS)).toEqual({
			from: 'someone@else.com',
			subject: 'Hello',
			to: ADDRESS,
		})
	})

	it('ignores a header whose JSON is broken or has no recipient', () => {
		const broken = `${TEST_MESSAGE_HEADER}: bm90IGpzb24=\nSubject: x\n\n`
		const noRecipient = `${TEST_MESSAGE_HEADER}: ${Buffer.from('{"kind":"code"}').toString('base64')}\n\n`

		expect(parseTestInboxMessage(broken, ADDRESS)).toMatchObject({
			subject: 'x',
			to: ADDRESS,
		})
		expect(parseTestInboxMessage(noRecipient, ADDRESS)).toMatchObject({
			to: ADDRESS,
		})
	})

	it('keeps a subject on one line', () => {
		const raw = renderTestInboxMessage({
			message: INVITATION,
			messageId: 'm-1',
			receivedAt: RECEIVED_AT,
			subject: 'two\r\nBcc: lines',
		})

		expect(raw).toContain('Subject: two Bcc: lines\r\n')
		expect(raw).not.toMatch(/^Bcc:/mu)
	})
})
