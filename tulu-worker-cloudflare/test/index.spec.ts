import { env, SELF } from 'cloudflare:test';
import { describe, it, expect, beforeAll } from 'vitest';

// The real vocabulary table is created outside this repo; this mirrors the columns the worker reads.
beforeAll(async () => {
	await env.DB.exec(
		"CREATE TABLE IF NOT EXISTS vocabulary (id INTEGER PRIMARY KEY, tulu_word TEXT, english_translation TEXT, image_name TEXT, tulu_sentence_roman TEXT, sentence_english_translation TEXT, sentence_status TEXT DEFAULT 'pending', sentence_notes TEXT DEFAULT NULL)"
	);
	// let the worker create its own tables (talk_audio) once, outside the per-test rollback
	await (await SELF.fetch('https://example.com/api/talk/sentences')).arrayBuffer();
});

describe('GET /api/talk/sentences', () => {
	it('returns empty lists when there are no words yet', async () => {
		const res = await SELF.fetch('https://example.com/api/talk/sentences');
		expect(res.status).toBe(200);
		const body = (await res.json()) as { sentences: unknown[]; words: unknown[] };
		expect(body.sentences).toEqual([]);
		expect(body.words).toEqual([]);
	});

	it('returns only approved sentences that have both Tulu and English, plus the word list', async () => {
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO vocabulary (id, tulu_word, english_translation, tulu_sentence_roman, sentence_english_translation, sentence_status) VALUES (1, 'neer', 'water', 'Enk neer bodu.', 'I want water.', 'approved')"
			),
			env.DB.prepare(
				"INSERT INTO vocabulary (id, tulu_word, english_translation, tulu_sentence_roman, sentence_english_translation, sentence_status) VALUES (2, 'paer', 'milk', 'Enk paer bodu.', 'I want milk.', 'pending')"
			),
			env.DB.prepare(
				"INSERT INTO vocabulary (id, tulu_word, english_translation, tulu_sentence_roman, sentence_english_translation, sentence_status) VALUES (3, 'ill', 'house', '  ', 'My house.', 'approved')"
			),
			env.DB.prepare(
				"INSERT INTO vocabulary (id, tulu_word, english_translation, tulu_sentence_roman, sentence_english_translation, sentence_status) VALUES (4, 'pili', 'tiger', 'Pili bale!', 'Come, tiger!', 'needs_correction')"
			),
		]);

		const res = await SELF.fetch('https://example.com/api/talk/sentences');
		expect(res.status).toBe(200);
		expect(res.headers.get('Cache-Control')).toBe('public, max-age=300');
		const body = (await res.json()) as {
			sentences: { id: number; tulu_word: string; tulu_sentence_roman: string }[];
			words: [string, string][];
		};
		expect(body.sentences.map(s => s.id)).toEqual([1]);
		expect(body.sentences[0].tulu_sentence_roman).toBe('Enk neer bodu.');
		expect(body.words).toEqual(
			expect.arrayContaining([
				['neer', 'water'],
				['paer', 'milk'],
				['ill', 'house'],
				['pili', 'tiger'],
			])
		);
	});

	it('needs no login', async () => {
		const res = await SELF.fetch('https://example.com/api/talk/sentences', { headers: { Authorization: 'Bearer nonsense' } });
		expect(res.status).toBe(200);
	});
});

describe('unknown API routes', () => {
	it('still return 404', async () => {
		const res = await SELF.fetch('https://example.com/api/nope');
		expect(res.status).toBe(404);
	});
});
