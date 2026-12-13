// Shared helpers for the Tulu Talk audio importer (no dependencies, Node 18+).
import vm from 'node:vm';

// Loose spelling key so "neer", "nIr" and "Neer!" find the same clip.
// Must match wordKey() in tulu-titans-web/public/talk/audio.js.
export function wordKey(s) {
	return String(s || '')
		.replace(/I/g, 'ee')
		.replace(/U/g, 'oo')
		.toLowerCase()
		.normalize('NFD')
		.replace(/[̀-ͯ]/g, '')
		.replace(/[^a-z]/g, '')
		.replace(/(.)\1+/g, '$1');
}

export const safeName = key => String(key).replace(/[^a-z0-9_-]/gi, '').slice(0, 60) || 'clip';

// Reads the lesson data arrays straight out of Tulu Talk's index.html.
export function extractTalkVocab(html) {
	const grab = name => {
		const m = html.match(new RegExp(`const ${name}=(\\[[\\s\\S]*?\\]);\\n`));
		if (!m) return [];
		return vm.runInNewContext(m[1], {}, { timeout: 1000 });
	};
	const words = new Map(); // key -> { word, gloss, from }
	const add = (word, gloss, from) => {
		const clean = String(word).replace(/[.,!?]/g, '').trim();
		if (!clean || clean.includes('{N}')) return;
		for (const part of clean.split(/\s*\/\s*/)) {
			const k = wordKey(part);
			if (k && !words.has(k)) words.set(k, { word: part, gloss: gloss || '', from });
		}
	};
	const sentences = [];
	for (const [id, , , , en, w] of grab('RAW')) {
		const parts = String(w).split('|').map(p => {
			const i = p.indexOf(':');
			return i < 0 ? [p, ''] : [p.slice(0, i), p.slice(i + 1)];
		});
		parts.forEach(([t, g]) => add(t, g, 'lesson'));
		sentences.push({ id, tulu: parts.map(p => p[0]).join(' '), en });
	}
	for (const [t, g] of grab('THINGS')) add(t, g, 'builder');
	grab('NUMS').forEach((t, i) => add(t, String(i + 1), 'builder'));
	for (const [t, g] of grab('PEOPLE')) add(t, g, 'builder');
	for (const [g, friendly, polite] of grab('VERBS')) {
		add(friendly, g, 'builder');
		add(polite, g + ' (polite)', 'builder');
	}
	for (const [t, g] of grab('FAMW')) add(t, g, 'lesson');
	return { words, sentences };
}

// Adds words and sentences from /api/talk/sentences (the Tulu Titans word list).
export function addApiVocab(vocab, api) {
	for (const p of api && Array.isArray(api.words) ? api.words : []) {
		if (Array.isArray(p) && typeof p[0] === 'string') {
			for (const part of p[0].split(/\s*\/\s*/)) {
				const k = wordKey(part);
				if (k && !vocab.words.has(k)) vocab.words.set(k, { word: part, gloss: String(p[1] || ''), from: 'word list' });
			}
		}
	}
	for (const s of api && Array.isArray(api.sentences) ? api.sentences : []) {
		if (s && s.id != null && s.tulu_sentence_roman) vocab.sentences.push({ id: 'd' + s.id, tulu: s.tulu_sentence_roman, en: s.sentence_english_translation || '' });
	}
	return vocab;
}

// "File:LL-Q34251 (tcy)-Speaker-neer.wav" -> { label: "neer", speaker: "Speaker" }
export function labelFromCommonsTitle(title) {
	const base = String(title).replace(/^File:/, '').replace(/\.[A-Za-z0-9]{2,4}$/, '');
	const ll = base.match(/^LL-Q\d+ \([^)]*\)-([^-]+)-(.+)$/);
	if (ll) return { label: ll[2].replace(/_/g, ' ').trim(), speaker: ll[1] };
	return { label: base.replace(/^(tcy|tulu)[-_ ]+/i, '').replace(/_/g, ' ').trim(), speaker: '' };
}

export const stripHtml = s => String(s || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();

// candidates: [{ label, source, sourceUrl, filePage, author, license, licenseUrl, localPath? }]
export function matchCandidates(vocab, candidates) {
	const bySentence = new Map(vocab.sentences.map(s => [wordKey(s.tulu.replace('{N}', '')), s]));
	const out = [];
	for (const c of candidates) {
		const k = wordKey(c.label);
		if (!k) continue;
		const w = vocab.words.get(k);
		if (w) out.push({ kind: 'word', key: k, word: w.word, gloss: w.gloss, matchedSource: c.label, ...pick(c), approved: false });
		const s = bySentence.get(k);
		if (s && k.length > 6) out.push({ kind: 'sentence', key: s.id, sentence: s.tulu, english: s.en, matchedSource: c.label, ...pick(c), approved: false });
	}
	return out;
}
const pick = c => ({
	source: c.source,
	sourceUrl: c.sourceUrl || '',
	filePage: c.filePage || '',
	localPath: c.localPath || undefined,
	author: c.author || '',
	license: c.license || '',
	licenseUrl: c.licenseUrl || '',
});

// Keeps a reviewer's approvals when the importer is run again.
export function mergeManifest(oldEntries, fresh) {
	const id = e => `${e.kind}|${e.key}|${e.sourceUrl || e.localPath}`;
	const old = new Map((oldEntries || []).map(e => [id(e), e]));
	const merged = fresh.map(e => (old.has(id(e)) ? { ...e, approved: !!old.get(id(e)).approved } : e));
	const seen = new Set(merged.map(id));
	for (const e of oldEntries || []) if (e.approved && !seen.has(id(e))) merged.push({ ...e, notFoundOnLastRun: true });
	return merged.sort((a, b) => a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key) || String(a.sourceUrl).localeCompare(String(b.sourceUrl)));
}

// processed: [{ entry, file }] where file is relative to the talk/ folder, e.g. "audio/words/neer.m4a"
export function buildOutputs(processed) {
	const words = {}, sentences = {}, attribution = [];
	for (const { entry, file } of processed) {
		const map = entry.kind === 'sentence' ? sentences : words;
		if (map[entry.key]) continue; // first approved clip wins
		map[entry.key] = file;
		attribution.push({
			key: entry.kind === 'sentence' ? entry.sentence || entry.key : entry.word || entry.key,
			kind: entry.kind,
			author: entry.author,
			license: entry.license,
			licenseUrl: entry.licenseUrl,
			sourceUrl: entry.filePage || entry.sourceUrl,
		});
	}
	return { words, sentences, attribution };
}
