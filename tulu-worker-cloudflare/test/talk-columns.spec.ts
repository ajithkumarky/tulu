import { env, SELF } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';

// A vocabulary table from before sentence review existed: no sentence_status / sentence_notes columns.
describe('GET /api/talk/sentences on an older database', () => {
	it('adds the review columns itself and answers with no sentences', async () => {
		await env.DB.exec(
			'CREATE TABLE vocabulary (id INTEGER PRIMARY KEY, tulu_word TEXT, english_translation TEXT, image_name TEXT, tulu_sentence_roman TEXT, sentence_english_translation TEXT)'
		);
		await env.DB.exec("INSERT INTO vocabulary (id, tulu_word, english_translation, tulu_sentence_roman, sentence_english_translation) VALUES (1, 'neer', 'water', 'Enk neer bodu.', 'I want water.')");
		const res = await SELF.fetch('https://example.com/api/talk/sentences');
		expect(res.status).toBe(200);
		const body = (await res.json()) as { sentences: unknown[]; words: [string, string][] };
		expect(body.sentences).toEqual([]);
		expect(body.words).toEqual([['neer', 'water']]);
	});
});
