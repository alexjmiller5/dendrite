import { beforeEach, expect, test } from 'bun:test';
import { fromPubSub, sha256 } from '../src/auth.js';
import { authentic, Gmail } from '../src/gmail.js';
import worker, { parseRegistration } from '../src/index.js';
import { Store } from '../src/store.js';
import { hourly, rescan, sync } from '../src/sync.js';
import { d1, google, mail, PASS } from './helpers.js';

const TASK = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
let db, store;
beforeEach(async () => {
	db = d1();
	store = new Store(db);
	await store.advance('10');
});
const add = (over = {}) =>
	store.register({
		id: Math.random().toString(36).slice(2, 10),
		task: TASK,
		about: 'a reply from support',
		searches: [],
		starts_at: 0,
		ends_at: 1e15,
		created_at: 0,
		...over
	});
const gmail = (state) => {
	const g = google(state);
	return { client: new Gmail({}, g.fetcher), calls: g.calls };
};

test('nothing registered: no message is ever read', async () => {
	const { client, calls } = gmail({ messages: [mail('m1')], history: ['m1'] });
	await sync(client, store, 2000);
	expect(calls.filter((c) => c.startsWith('messages'))).toEqual([]);
	expect(await store.all('SELECT * FROM messages')).toEqual([]);
	expect(await store.get('history_id')).toBe('50');
});

test('a search match goes to its task once, however often it is seen', async () => {
	await add({ searches: ['from:a@example.com'] });
	const { client } = gmail({
		messages: [mail('m1')],
		history: ['m1'],
		searches: { 'from:a@example.com': ['m1'] }
	});
	await sync(client, store, 2000);
	await sync(client, store, 2000);
	await rescan(client, store, 2000);
	expect(await store.waiting()).toEqual([{ task: TASK, seqs: '1' }]);
	expect(await store.checks()).toEqual([]);
});

test('several emails for one task arrive as one item, in order', async () => {
	await add({ searches: ['from:x', 'from:y'] });
	const { client } = gmail({
		messages: [mail('m1', { at: 1500 }), mail('m2', { at: 1200 })],
		history: ['m1', 'm2'],
		searches: { 'from:x': ['m1'], 'from:y': ['m2'] }
	});
	await sync(client, store, 2000);
	expect(await store.waiting()).toHaveLength(1);
	expect((await store.inbox(TASK)).map((m) => m.message)).toEqual(['m2', 'm1']);
});

test('one email can match two tasks', async () => {
	await add({ searches: ['from:x'] });
	await add({ task: OTHER, searches: ['from:x'] });
	const { client } = gmail({ messages: [mail('m1')], history: ['m1'], searches: { 'from:x': ['m1'] } });
	await sync(client, store, 2000);
	expect((await store.waiting()).map((w) => w.task).sort()).toEqual([TASK, OTHER]);
});

test('thread registrations match by thread ID', async () => {
	await add({ searches: ['thread:aa'] });
	const { client } = gmail({ messages: [mail('m1'), mail('m2', { thread: 'bb' })], history: ['m1', 'm2'] });
	await sync(client, store, 2000);
	expect((await store.inbox(TASK)).map((m) => m.message)).toEqual(['m1']);
});

test('mail outside the expected dates is ignored', async () => {
	await add({ searches: ['from:x'], starts_at: 5000 });
	const { client } = gmail({
		messages: [mail('m1', { at: 4999 })],
		history: ['m1'],
		searches: { 'from:x': ['m1'] }
	});
	await sync(client, store, 6000);
	expect(await store.waiting()).toEqual([]);
	expect(await store.checks()).toEqual([]);
});

test('unmatched mail waits for a description check', async () => {
	await add();
	const { client } = gmail({ messages: [mail('m1')], history: ['m1'] });
	await sync(client, store, 2000);
	expect((await store.checks()).map((m) => m.id)).toEqual(['m1']);
	expect(await store.waiting()).toEqual([]);
});

test('sent, spam and unauthenticated mail never matches', async () => {
	await add({ searches: ['from:x'] });
	const messages = [
		mail('m1', { labels: ['SENT'] }),
		mail('m2', { labels: ['SPAM'] }),
		mail('m3', { auth: null })
	];
	const ids = messages.map((m) => m.id);
	const { client } = gmail({ messages, history: ids, searches: { 'from:x': ids } });
	await sync(client, store, 2000);
	expect(await store.all('SELECT * FROM messages')).toEqual([]);
});

test("authentication reads only Gmail's own header", () => {
	const h = (value) => ({ name: 'Authentication-Results', value });
	expect(authentic([h(PASS)])).toBe(true);
	expect(authentic([h('mx.google.com; spf=pass; dkim=pass; dmarc=fail')])).toBe(false);
	expect(authentic([h('evil.example; dmarc=pass')])).toBe(false);
	expect(authentic([h('mx.google.com; dmarc=fail'), h(PASS)])).toBe(false);
	expect(authentic([h('mx.google.com; dkim=pass; spf=softfail')])).toBe(true);
	expect(authentic([h('mx.google.com; dkim=fail; spf=softfail')])).toBe(false);
	expect(authentic([])).toBe(false);
});

test('expired history falls back to a dated search and loses nothing', async () => {
	await add({ searches: ['from:x'] });
	const { client } = gmail({
		messages: [mail('m1')],
		gone: true,
		historyId: '900',
		searches: { 'from:x': ['m1'] }
	});
	await sync(client, store, 2000);
	expect(await store.waiting()).toHaveLength(1);
	expect(await store.get('history_id')).toBe('900');
});

test('a Google failure keeps the saved position', async () => {
	await add({ searches: ['from:x'] });
	await expect(sync(gmail({ down: true }).client, store, 2000)).rejects.toThrow('invalid_grant');
	expect(await store.get('history_id')).toBe('10');
});

test('the saved position never moves back', async () => {
	await store.advance('100');
	await store.advance('99');
	expect(await store.get('history_id')).toBe('100');
});

test('hourly renews the Gmail watch only when it is a day old', async () => {
	const { client, calls } = gmail({});
	await hourly(client, store, Date.now());
	await hourly(client, store, Date.now());
	expect(calls.filter((c) => c.endsWith('watch'))).toHaveLength(1);
	await hourly(client, store, Date.now() + 1.1 * 86_400_000);
	expect(calls.filter((c) => c.endsWith('watch'))).toHaveLength(2);
});

test('registration input is checked', () => {
	const base = { task: TASK, about: 'a reply from support' };
	expect(parseRegistration(base, 1000)).toMatchObject({
		searches: [],
		starts_at: 1000,
		ends_at: 1000 + 30 * 86_400_000
	});
	expect(parseRegistration({ ...base, searches: ['from:x subject:y', 'thread:1a2b'] }, 0).id).toHaveLength(8);
	for (const wrong of [
		null,
		{},
		{ ...base, task: 'x' },
		{ ...base, about: 'hi' },
		{ ...base, searches: ['invoice'] },
		{ ...base, searches: ['notfrom:x'] },
		{ ...base, searches: 'from:x' },
		{ ...base, ends_at: 5 },
		{ ...base, starts_at: 9e9, ends_at: 8e9 },
		{ ...base, ends_at: 1e15 }
	])
		expect(typeof parseRegistration(wrong, 1000)).toBe('string');
});

async function call(method, path, body, token = 'secret') {
	const reply = await worker.fetch(
		new Request(`https://x${path}`, {
			method,
			headers: { authorization: `Bearer ${token}` },
			...(body && { body: JSON.stringify(body) })
		}),
		{ DB: db }
	);
	return { status: reply.status, body: await reply.json() };
}

test('API: client tokens, description check, handoff and reading', async () => {
	await store.run(
		'INSERT INTO clients(token_hash, name, created_at) VALUES(?,?,0)',
		await sha256('secret'),
		'test'
	);
	expect((await call('GET', '/v1/work', null, 'wrong')).status).toBe(401);
	expect((await call('GET', '/')).status).toBe(404);
	const { body: r } = await call('POST', '/v1/registrations', { task: TASK, about: 'a reply from support' });
	const now = Date.now();
	const { client } = gmail({
		messages: [mail('m1', { at: now + 1 }), mail('m2', { at: now + 2 })],
		history: ['m1', 'm2']
	});
	await sync(client, store, now);
	const { body: work } = await call('GET', '/v1/work');
	expect(work.checks[0]).toMatchObject({
		id: 'm1',
		registrations: [{ id: r.id, about: 'a reply from support' }]
	});
	expect((await call('POST', '/v1/checks/m1', { registrations: [r.id, 'nope'] })).body).toEqual({
		matched: 1
	});
	expect((await call('POST', '/v1/checks/m1', { registrations: [r.id] })).body).toEqual({ matched: 0 });
	await call('POST', '/v1/checks/m2', { registrations: [] });
	expect(await store.known('m2')).toBe(false);
	const { body: next } = await call('GET', '/v1/work');
	expect(next).toEqual({ checks: [], tasks: [{ task: TASK, seqs: [1] }], hooks: [] });
	await call('POST', '/v1/handed', { task: TASK, seqs: [1] });
	expect((await call('GET', '/v1/work')).body.tasks).toEqual([]);
	expect((await call('GET', `/v1/inbox?task=${TASK}`)).body).toHaveLength(1);
	await call('POST', '/v1/read', { task: TASK, seqs: [1] });
	expect((await call('GET', `/v1/inbox?task=${TASK}`)).body).toEqual([]);
	await store.run('UPDATE clients SET revoked_at = 1');
	expect((await call('GET', '/v1/work')).status).toBe(401);
});

test('API: closing a task ends its registrations and drops waiting mail', async () => {
	await store.run(
		'INSERT INTO clients(token_hash, name, created_at) VALUES(?,?,0)',
		await sha256('secret'),
		'test'
	);
	const r = await add({ searches: ['from:x'] });
	await store.save({ id: 'm1', thread: 'aa', sender: 'x', subject: '', snippet: '', received_at: 1 }, false);
	await store.match(r, 'm1', 'search', 1);
	await call('POST', `/v1/tasks/${TASK}/end`, { reason: 'Completed' });
	expect((await call('GET', '/v1/registrations')).body).toEqual([]);
	expect((await call('GET', '/v1/work')).body.tasks).toEqual([]);
	expect((await call('DELETE', `/v1/registrations/${r.id}`)).status).toBe(404);
});

const b64 = (data) =>
	Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)).toString('base64url');
async function signed(claims, keys) {
	const text = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64(claims)}`;
	const signature = await crypto.subtle.sign(
		'RSASSA-PKCS1-v1_5',
		keys.privateKey,
		new TextEncoder().encode(text)
	);
	return `${text}.${Buffer.from(signature).toString('base64url')}`;
}

test('push accepts only Google-signed tokens for this service', async () => {
	const rsa = {
		name: 'RSASSA-PKCS1-v1_5',
		modulusLength: 2048,
		publicExponent: new Uint8Array([1, 0, 1]),
		hash: 'SHA-256'
	};
	const keys = await crypto.subtle.generateKey(rsa, true, ['sign', 'verify']);
	const forger = await crypto.subtle.generateKey(rsa, true, ['sign', 'verify']);
	const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1' };
	const env = { PUSH_AUDIENCE: 'https://x/gmail/push', PUSH_IDENTITY: 'push@p.iam.gserviceaccount.com' };
	const claims = {
		iss: 'https://accounts.google.com',
		aud: env.PUSH_AUDIENCE,
		email: env.PUSH_IDENTITY,
		email_verified: true,
		exp: 2000
	};
	const accepts = async (token) =>
		fromPubSub(
			new Request('https://x/gmail/push', {
				method: 'POST',
				headers: token ? { authorization: `Bearer ${token}` } : {}
			}),
			env,
			async () => Response.json({ keys: [jwk] }),
			1_000_000
		);
	expect(await accepts(await signed(claims, keys))).toBe(true);
	expect(await accepts(await signed(claims, forger))).toBe(false);
	expect(await accepts(null)).toBe(false);
	for (const wrong of [
		{ aud: 'https://y' },
		{ email: 'z@z' },
		{ email_verified: false },
		{ exp: 999 },
		{ iss: 'https://evil' }
	])
		expect(await accepts(await signed({ ...claims, ...wrong }, keys))).toBe(false);
});

test('an unauthenticated push is refused', async () => {
	const response = await worker.fetch(new Request('https://x/gmail/push', { method: 'POST' }), { DB: db });
	expect(response.status).toBe(401);
});

test('a Gmail outage keeps the saved position, so nothing is skipped', async () => {
	await add();
	const { client } = gmail({ messages: [mail('m1')], history: ['m1'], broken: true });
	await expect(sync(client, store, 2000)).rejects.toThrow();
	expect(await store.get('history_id')).toBe('10');
});

const enroll = async () => {
	await store.run(
		'INSERT INTO clients(token_hash, name, created_at) VALUES(?,?,0)',
		await sha256('secret'),
		'test'
	);
	await store.run(
		'INSERT INTO hook_sources(token_hash, source, created_at) VALUES(?,?,0)',
		await sha256('hooksecret'),
		'cortex'
	);
};
const TO = 'claude 11111111-2222-4333-8444-555555555555 /work/my project';
const hook = (body, source = 'cortex', token = 'hooksecret') => call('POST', `/hooks/${source}`, body, token);
const events = () => store.all('SELECT * FROM hook_events');

test('hooks: only the live token of that source is accepted', async () => {
	await enroll();
	await store.run(
		'INSERT INTO hook_sources(token_hash, source, created_at) VALUES(?,?,0)',
		await sha256('othersecret'),
		'other'
	);
	const body = { key: 'item-1', to: TO };
	for (const token of ['wrong', 'secret', 'othersecret'])
		expect((await hook(body, 'cortex', token)).status).toBe(401);
	const bare = await worker.fetch(
		new Request('https://x/hooks/cortex', { method: 'POST', body: JSON.stringify(body) }),
		{ DB: db }
	);
	expect(bare.status).toBe(401);
	expect((await call('GET', '/v1/work', null, 'hooksecret')).status).toBe(401);
	expect(await events()).toEqual([]);
	expect((await hook(body)).status).toBe(200);
	await store.run("UPDATE hook_sources SET revoked_at = 1 WHERE source = 'cortex'");
	expect((await hook({ key: 'item-2', to: TO })).status).toBe(401);
	expect(await events()).toHaveLength(1);
});

test('hooks: the source, key and label are checked', async () => {
	await enroll();
	for (const wrong of [
		null,
		{},
		{ key: 'item-1' },
		{ to: TO },
		{ key: '', to: TO },
		{ key: 'a b', to: TO },
		{ key: "x'; DROP TABLE hook_events; --", to: TO },
		{ key: 'k'.repeat(65), to: TO },
		{ key: 7, to: TO },
		{ key: 'item-1', to: 'x'.repeat(601) },
		{ key: 'item-1', to: ['claude'] }
	])
		expect((await hook(wrong)).status).toBe(400);
	for (const source of ['Cortex', '1cortex', 'c'.repeat(41), 'a_b'])
		expect((await hook({ key: 'item-1', to: TO }, source)).status).toBe(400);
	expect(await events()).toEqual([]);
	expect((await hook({ key: 'k'.repeat(64), to: 'x'.repeat(600) })).status).toBe(200);
});

test('hooks: a repeat is accepted and stored once, with nothing else from the body', async () => {
	await enroll();
	const first = await hook({ key: 'item-1', to: TO, note: 'ignore me', text: 'rm -rf' });
	const again = await hook({ key: 'item-1', to: 'codex other /elsewhere' });
	expect([first.status, again.status]).toEqual([200, 200]);
	expect(await events()).toEqual([
		{ id: 1, source: 'cortex', key: 'item-1', reply_to: TO, created_at: expect.any(Number), handed_at: null }
	]);
});

test('hooks: an event is in the work list until it is handed', async () => {
	await enroll();
	await hook({ key: 'item-1', to: TO });
	await hook({ key: 'item-2', to: TO });
	expect((await call('GET', '/v1/work')).body).toEqual({
		checks: [],
		tasks: [],
		hooks: [
			{ id: 1, source: 'cortex', key: 'item-1', to: TO },
			{ id: 2, source: 'cortex', key: 'item-2', to: TO }
		]
	});
	expect((await call('POST', '/v1/hooks/handed', { ids: 1 })).status).toBe(400);
	expect((await call('POST', '/v1/hooks/handed', { ids: [1, 99] })).body).toEqual({ marked: 1 });
	expect((await call('GET', '/v1/work')).body.hooks.map((h) => h.id)).toEqual([2]);
	// The same item ready again after it was handed (a page finished a second time) is sent again.
	expect((await hook({ key: 'item-1', to: 'codex other /elsewhere' })).status).toBe(200);
	expect((await call('GET', '/v1/work')).body.hooks).toEqual([
		{ id: 1, source: 'cortex', key: 'item-1', to: 'codex other /elsewhere' },
		{ id: 2, source: 'cortex', key: 'item-2', to: TO }
	]);
	expect((await call('POST', '/v1/hooks/handed', { ids: [2] }, 'hooksecret')).status).toBe(401);
});

test('hooks: a new event ends a waiting poll', async () => {
	await enroll();
	let done = false;
	const waiting = call('GET', '/v1/work?wait=25').then((r) => ((done = true), r));
	await new Promise((r) => setTimeout(r, 300));
	expect(done).toBe(false);
	const started = Date.now();
	await hook({ key: 'item-1', to: TO });
	expect((await waiting).body.hooks).toHaveLength(1);
	expect(Date.now() - started).toBeLessThan(4000);
}, 10_000);

test('hooks: events older than 30 days are deleted', async () => {
	const now = 100 * 86_400_000;
	for (const [key, age, handed] of [
		['old', 31, null],
		['old-handed', 31, 5],
		['recent', 29, 5]
	])
		await store.run(
			'INSERT INTO hook_events(source, key, reply_to, created_at, handed_at) VALUES(?,?,?,?,?)',
			'cortex',
			key,
			TO,
			now - age * 86_400_000,
			handed
		);
	await store.prune(now);
	expect((await events()).map((e) => e.key)).toEqual(['recent']);
});
