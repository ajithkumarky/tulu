import { env, SELF } from 'cloudflare:test';
import { describe, it, expect, beforeAll } from 'vitest';

const BASE = 'https://example.com';
let adminToken = '';
let otherToken = '';

async function tokenFor(username: string): Promise<string> {
	await status(SELF.fetch(`${BASE}/api/auth/register`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ username, password: 'pass-1234' }),
	}));
	const res = await SELF.fetch(`${BASE}/api/auth/login`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ username, password: 'pass-1234' }),
	});
	return ((await res.json()) as { token: string }).token;
}

const status = async (r: Promise<Response>) => {
	const res = await r;
	await res.arrayBuffer();
	return res.status;
};

const clip = (n: number) => new Uint8Array(Array.from({ length: n }, (_, i) => i % 251));

function upload(id: string, body: BodyInit, token: string, type = 'audio/mp4') {
	return SELF.fetch(`${BASE}/api/talk/audio/${id}`, {
		method: 'POST',
		headers: { 'Content-Type': type, Authorization: `Bearer ${token}` },
		body,
	});
}

// Work done in beforeAll is kept for the whole file (each test's own writes are rolled back).
beforeAll(async () => {
	await env.DB.exec('CREATE TABLE IF NOT EXISTS users (username TEXT PRIMARY KEY, password_hash TEXT)');
	await env.DB.exec(
		"CREATE TABLE IF NOT EXISTS vocabulary (id INTEGER PRIMARY KEY, tulu_word TEXT, english_translation TEXT, image_name TEXT, tulu_sentence_roman TEXT, sentence_english_translation TEXT, sentence_status TEXT DEFAULT 'pending', sentence_notes TEXT DEFAULT NULL)"
	);
	adminToken = await tokenFor('ajith');
	otherToken = await tokenFor('someone');
	// creates the talk_audio table
	await status(SELF.fetch(`${BASE}/api/talk/sentences`));
});

describe('Tulu Talk audio', () => {
	it('lists no audio before anything is recorded', async () => {
		const body = (await (await SELF.fetch(`${BASE}/api/talk/sentences`)).json()) as { audio: Record<string, string> };
		expect(body.audio).toEqual({});
		expect(await status(SELF.fetch(`${BASE}/api/talk/audio/g1`))).toBe(404);
	});

	it('only lets the admin upload', async () => {
		expect(await status(SELF.fetch(`${BASE}/api/talk/audio/g1`, { method: 'POST', headers: { 'Content-Type': 'audio/mp4' }, body: clip(10) }))).toBe(401);
		expect(await status(upload('g1', clip(10), otherToken))).toBe(403);
		expect(await status(upload('g1', clip(10), 'ajith:1:bad'))).toBe(401);
	});

	it('rejects bad ids, types, empty and oversized clips', async () => {
		expect(await status(upload('..%2Fsecret', clip(10), adminToken))).toBe(400);
		expect(await status(upload('g1', clip(10), adminToken, 'text/html'))).toBe(415);
		expect(await status(upload('g1', new Uint8Array(0), adminToken))).toBe(400);
		expect(await status(upload('g1', clip(1024 * 1024 + 1), adminToken))).toBe(413);
	});

	it('stores a clip, lists it, and serves it whole or by byte range', async () => {
		const data = clip(1000);
		const res = await upload('g1', data, adminToken, 'audio/mp4;codecs=mp4a.40.2');
		expect(res.status).toBe(201);
		const { url } = (await res.json()) as { url: string };
		expect(url).toMatch(/^\/api\/talk\/audio\/g1\?v=\d+$/);

		const list = (await (await SELF.fetch(`${BASE}/api/talk/sentences`)).json()) as { audio: Record<string, string> };
		expect(list.audio).toEqual({ g1: url });

		const whole = await SELF.fetch(BASE + url);
		expect(whole.status).toBe(200);
		expect(whole.headers.get('Content-Type')).toBe('audio/mp4');
		expect(whole.headers.get('Accept-Ranges')).toBe('bytes');
		expect(new Uint8Array(await whole.arrayBuffer())).toEqual(data);

		const part = await SELF.fetch(BASE + url, { headers: { Range: 'bytes=0-1' } });
		expect(part.status).toBe(206);
		expect(part.headers.get('Content-Range')).toBe('bytes 0-1/1000');
		expect(new Uint8Array(await part.arrayBuffer())).toEqual(data.slice(0, 2));

		const tail = await SELF.fetch(BASE + url, { headers: { Range: 'bytes=990-' } });
		expect(tail.status).toBe(206);
		expect(tail.headers.get('Content-Range')).toBe('bytes 990-999/1000');
		expect((await tail.arrayBuffer()).byteLength).toBe(10);

		const head = await SELF.fetch(BASE + url, { method: 'HEAD' });
		expect(head.status).toBe(200);
		expect(head.headers.get('Content-Length')).toBe('1000');
	});

	it('replaces an older clip and removes the old file', async () => {
		const first = (await (await upload('d12', clip(50), adminToken)).json()) as { url: string };
		await new Promise(r => setTimeout(r, 5));
		const second = (await (await upload('d12', clip(80), adminToken, 'audio/webm')).json()) as { url: string };
		expect(second.url).not.toBe(first.url);
		const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM talk_audio_clips WHERE sentence_id = 'd12'").first<{ n: number }>();
		expect(rows?.n).toBe(1);
		const res = await SELF.fetch(BASE + second.url);
		expect(res.headers.get('Content-Type')).toBe('audio/webm');
		expect((await res.arrayBuffer()).byteLength).toBe(80);
	});

	it('refuses uploads past the total storage cap (6000 bytes in tests)', async () => {
		expect(await status(upload('g5', clip(2500), adminToken))).toBe(201);
		expect(await status(upload('g6', clip(2500), adminToken))).toBe(201);
		const full = await upload('g7', clip(1500), adminToken);
		expect(full.status).toBe(507);
		expect(((await full.json()) as { error: string }).error).toMatch(/full/);
		// replacing a clip only counts the new size
		expect(await status(upload('g6', clip(3400), adminToken))).toBe(201);
		// removing one frees room again
		expect(await status(SELF.fetch(`${BASE}/api/talk/audio/g5`, { method: 'DELETE', headers: { Authorization: `Bearer ${adminToken}` } }))).toBe(200);
		expect(await status(upload('g7', clip(1500), adminToken))).toBe(201);
	});

	it('answers a byte range it cannot satisfy with 416', async () => {
		const { url } = (await (await upload('g8', clip(100), adminToken)).json()) as { url: string };
		const res = await SELF.fetch(BASE + url, { headers: { Range: 'bytes=500-600' } });
		expect(res.status).toBe(416);
		expect(res.headers.get('Content-Range')).toBe('bytes */100');
		await res.arrayBuffer();
	});

	it('deletes a clip', async () => {
		await status(upload('g2', clip(20), adminToken));
		expect(await status(SELF.fetch(`${BASE}/api/talk/audio/g2`, { method: 'DELETE', headers: { Authorization: `Bearer ${otherToken}` } }))).toBe(403);
		expect(await status(SELF.fetch(`${BASE}/api/talk/audio/g2`, { method: 'DELETE', headers: { Authorization: `Bearer ${adminToken}` } }))).toBe(200);
		expect(await status(SELF.fetch(`${BASE}/api/talk/audio/g2`))).toBe(404);
		const list = (await (await SELF.fetch(`${BASE}/api/talk/sentences`)).json()) as { audio: Record<string, string> };
		expect(list.audio).toEqual({});
		const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM talk_audio_clips WHERE sentence_id = 'g2'").first<{ n: number }>();
		expect(rows?.n).toBe(0);
	});
});
