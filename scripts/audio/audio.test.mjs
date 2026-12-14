// node --test scripts/audio/
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { wordKey, kannadaToLatin, matchKey, extractTalkVocab, addApiVocab, labelFromCommonsTitle, matchCandidates, mergeManifest, buildOutputs } from './lib.mjs';
import { commonsCandidates } from './import-tulu-audio.mjs';
import { processManifest } from './process-tulu-audio.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const talkDir = path.resolve(here, '../../tulu-titans-web/public/talk');

test('wordKey ignores case, punctuation, accents and vowel length', () => {
	assert.equal(wordKey('Neer!'), wordKey('neer'));
	assert.equal(wordKey('nIr'), wordKey('neer'));
	assert.equal(wordKey('daada?'), wordKey('dada'));
	assert.equal(wordKey('Pīli'), wordKey('pili'));
	assert.notEqual(wordKey('bala'), wordKey('bale'));
});

test('wordKey matches the copy the page uses (audio.js)', () => {
	const ctx = { window: {}, Blob: class {}, URL };
	vm.runInNewContext(fs.readFileSync(path.join(talkDir, 'audio.js'), 'utf8'), ctx);
	for (const w of ['Neer!', 'nIr', 'kullule.', 'Ajjig', 'bonda neer', 'Pīli', 'gobbuga!']) {
		assert.equal(ctx.window.TuluAudio.wordKey(w), wordKey(w), w);
	}
});

test('reads lesson words and sentences from the Tulu Talk page', () => {
	const v = extractTalkVocab(fs.readFileSync(path.join(talkDir, 'index.html'), 'utf8'));
	assert.ok(v.words.has(wordKey('neer')), 'neer');
	assert.ok(v.words.has(wordKey('kullule')), 'polite verb');
	assert.ok(v.words.has(wordKey('raddu')), 'number');
	assert.ok(v.words.has(wordKey('Palaye')), 'family word after "/"');
	assert.ok(!v.words.has(wordKey('{N}')));
	const g1 = v.sentences.find(s => s.id === 'g1');
	assert.equal(g1.tulu, 'Namaskara!');
	assert.ok(v.sentences.length > 60);
	addApiVocab(v, { words: [['pili', 'tiger']], sentences: [{ id: 7, tulu_sentence_roman: 'Pili bale.', sentence_english_translation: 'Come, tiger.' }] });
	assert.ok(v.words.has('pili'));
	assert.ok(v.sentences.some(s => s.id === 'd7'));
});

test('kannadaToLatin and matchKey handle Kannada Commons titles, ITRANS M, and -ae spellings', () => {
	assert.equal(kannadaToLatin('ಸೊಲ್ಮೆಲು'), 'solmelu');
	assert.equal(kannadaToLatin('ಮೀನ್'), 'meen');
	assert.equal(matchKey('ಸೊಲ್ಮೆಲು'), matchKey('Solmelu'));
	assert.equal(matchKey('oMji'), matchKey('onji'));
	assert.equal(matchKey('ಎಲ್ಲೆ'), matchKey('ellae'));
	assert.equal(matchKey('ಕಾಂಡೆ'), matchKey('kANDae'));
});

test('extractTalkVocab handles Windows CRLF line endings', () => {
	const lf = fs.readFileSync(path.join(talkDir, 'index.html'), 'utf8');
	const crlf = lf.replace(/\r?\n/g, '\r\n');
	const v = extractTalkVocab(crlf);
	assert.ok(v.words.has(wordKey('neer')));
	assert.ok(v.sentences.length > 60);
});

test('labels from Wikimedia Commons file names', () => {
	assert.deepEqual(labelFromCommonsTitle('File:LL-Q34251 (tcy)-Somebody-neer.wav'), { label: 'neer', speaker: 'Somebody' });
	assert.equal(labelFromCommonsTitle('File:Tcy-bonda_neer.ogg').label, 'bonda neer');
});

test('reads Commons category pages through the API (fake responses)', async () => {
	const calls = [];
	const fake = async url => {
		calls.push(url);
		const q = new URL(url).searchParams;
		if (q.get('list') === 'categorymembers') {
			if (q.get('cmtitle').includes('Lingua') && !q.get('cmcontinue')) return { query: { categorymembers: [{ title: 'File:LL-Q34251 (tcy)-Asha-neer.wav' }] }, continue: { cmcontinue: 'x', continue: '-||' } };
			if (q.get('cmcontinue')) return { query: { categorymembers: [{ title: 'File:LL-Q34251 (tcy)-Asha-paer.wav' }] } };
			return { query: { categorymembers: [] } };
		}
		return {
			query: {
				pages: {
					1: { title: 'File:LL-Q34251 (tcy)-Asha-neer.wav', imageinfo: [{ url: 'https://upload.wikimedia.org/a/neer.wav', descriptionurl: 'https://commons.wikimedia.org/wiki/File:neer', extmetadata: { Artist: { value: '<a href="x">Asha</a>' }, LicenseShortName: { value: 'CC BY-SA 4.0' }, LicenseUrl: { value: 'https://creativecommons.org/licenses/by-sa/4.0' } } }] },
					2: { title: 'File:LL-Q34251 (tcy)-Asha-paer.wav', imageinfo: [{ url: 'https://upload.wikimedia.org/a/paer.wav', descriptionurl: 'https://commons.wikimedia.org/wiki/File:paer', extmetadata: {} }] },
				},
			},
		};
	};
	const c = await commonsCandidates(fake);
	assert.equal(c.length, 2);
	assert.deepEqual(c.map(x => x.label).sort(), ['neer', 'paer']);
	const neer = c.find(x => x.label === 'neer');
	assert.equal(neer.author, 'Asha');
	assert.equal(neer.license, 'CC BY-SA 4.0');
	assert.ok(calls.some(u => u.includes('cmcontinue=x')), 'follows continuation');
});

test('matches clips to words and keeps approvals when run again', () => {
	const v = extractTalkVocab(fs.readFileSync(path.join(talkDir, 'index.html'), 'utf8'));
	const cands = [
		{ label: 'nIr', source: 'Commons', sourceUrl: 'https://u/neer.wav', license: 'CC BY-SA 4.0' },
		{ label: 'not a lesson word at all', source: 'Commons', sourceUrl: 'https://u/x.wav' },
		{ label: 'Onte mella paaterle', source: 'HF', sourceUrl: 'https://hf#12', localPath: '/tmp/12.wav' },
	];
	const fresh = matchCandidates(v, cands);
	assert.ok(fresh.some(e => e.kind === 'word' && e.key === wordKey('neer') && e.approved === false));
	assert.ok(fresh.some(e => e.kind === 'sentence' && e.key === 'a4'), 'whole sentence match');
	assert.ok(!fresh.some(e => e.matchedSource === 'not a lesson word at all'));
	const reviewed = fresh.map(e => ({ ...e, approved: e.kind === 'word' }));
	const again = mergeManifest(reviewed, matchCandidates(v, cands.slice(0, 1)));
	assert.equal(again.find(e => e.kind === 'word').approved, true);
	const out = buildOutputs([{ entry: again.find(e => e.kind === 'word'), file: 'audio/words/ner.m4a' }]);
	assert.deepEqual(out.words, { [wordKey('neer')]: 'audio/words/ner.m4a' });
	assert.equal(out.attribution[0].license, 'CC BY-SA 4.0');
});

test('processes an approved clip with ffmpeg: trims silence, writes m4a and maps', async () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tulu-audio-'));
	const wav = path.join(tmp, 'neer.wav');
	// 0.6 s silence + 1 s tone + 0.6 s silence
	execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=1', '-af', 'adelay=600,apad=pad_dur=0.6', '-ar', '44100', '-ac', '1', wav]);
	const manifest = path.join(tmp, 'm.json');
	fs.writeFileSync(manifest, JSON.stringify([
		{ kind: 'word', key: 'ner', word: 'neer', localPath: wav, sourceUrl: 'https://hf#1', author: 'A', license: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/', approved: true },
		{ kind: 'word', key: 'par', word: 'paer', localPath: wav, sourceUrl: 'https://hf#2', approved: false },
	]));
	const out = path.join(tmp, 'out');
	const r = await processManifest({ manifest, outDir: out, cacheDir: path.join(tmp, 'cache'), log: () => {} });
	assert.deepEqual(r.words, { ner: 'audio/words/ner.m4a' });
	const file = path.join(out, 'words/ner.m4a');
	assert.ok(fs.existsSync(file));
	const dur = parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).toString());
	assert.ok(dur > 0.8 && dur < 1.4, `trimmed duration ${dur}`);
	const codec = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file]).toString().trim();
	assert.equal(codec, 'aac');
	assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'attribution.json'), 'utf8')).length, 1);
	assert.ok(!fs.existsSync(path.join(out, 'words/par.m4a')), 'unapproved clips are skipped');
});
