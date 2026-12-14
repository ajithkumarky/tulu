#!/usr/bin/env node
// Step 1: find open Tulu recordings that match Tulu Talk's words and sentences,
// and write a manifest for a person to review (every entry starts approved: false).
//
//   node scripts/audio/import-tulu-audio.mjs [--hf-jsonl export.jsonl] [--hf-api] [--no-commons] [--no-api]
//
// Sources:
//   - Wikimedia Commons: Lingua Libre Tulu pronunciations and Tulu word pronunciations
//   - optional: Hugging Face JayanthaNayak/tulu-speech-audioset (CC BY 4.0) via --hf-api or --hf-jsonl
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { extractTalkVocab, addApiVocab, labelFromCommonsTitle, stripHtml, matchCandidates, mergeManifest } from './lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const UA = 'TuluTalkAudioImporter/1.0 (https://tulu.kidiyoor.com/talk/; family learning site)';
const COMMONS = 'https://commons.wikimedia.org/w/api.php';
const CATEGORIES = [
	'Category:Lingua_Libre_pronunciation-tcy',
	'Category:Lingua_Libre_pronunciation-other_(Q67999865)',
	'Category:Tulu_pronunciation_of_the_words_with_Tulu_script',
];
const HF_URL = 'https://huggingface.co/datasets/JayanthaNayak/tulu-speech-audioset';
const HF_API = 'https://datasets-server.huggingface.co';

function args(argv) {
	const a = { talk: path.join(repo, 'tulu-titans-web/public/talk/index.html'), api: 'https://tulu.kidiyoor.com/api/talk/sentences', manifest: path.join(here, 'audio-manifest.json'), commons: true, hf: null, hfApi: false };
	for (let i = 0; i < argv.length; i++) {
		const k = argv[i];
		if (k === '--talk') a.talk = argv[++i];
		else if (k === '--api') a.api = argv[++i];
		else if (k === '--no-api') a.api = null;
		else if (k === '--manifest') a.manifest = argv[++i];
		else if (k === '--no-commons') a.commons = false;
		else if (k === '--hf-jsonl') a.hf = argv[++i];
		else if (k === '--hf-api') a.hfApi = true;
		else throw new Error(`Unknown option ${k}`);
	}
	return a;
}

async function getJson(url) {
	const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
	if (!res.ok) throw new Error(`${res.status} from ${url}`);
	return res.json();
}

export async function commonsCandidates(fetchJson = getJson) {
	const titles = [];
	for (const cat of CATEGORIES) {
		let cont = {};
		do {
			const q = new URLSearchParams({ action: 'query', list: 'categorymembers', cmtitle: cat, cmtype: 'file', cmlimit: '500', format: 'json', ...cont });
			const j = await fetchJson(`${COMMONS}?${q}`);
			for (const m of j?.query?.categorymembers || []) titles.push(m.title);
			cont = j.continue ? { cmcontinue: j.continue.cmcontinue, continue: j.continue.continue } : null;
		} while (cont);
	}
	const out = [];
	for (let i = 0; i < titles.length; i += 50) {
		const q = new URLSearchParams({ action: 'query', titles: titles.slice(i, i + 50).join('|'), prop: 'imageinfo', iiprop: 'url|extmetadata', format: 'json' });
		const j = await fetchJson(`${COMMONS}?${q}`);
		for (const page of Object.values(j?.query?.pages || {})) {
			const info = page.imageinfo && page.imageinfo[0];
			if (!info) continue;
			const meta = info.extmetadata || {};
			const { label, speaker } = labelFromCommonsTitle(page.title);
			out.push({
				label,
				source: 'Wikimedia Commons',
				sourceUrl: info.url,
				filePage: info.descriptionurl,
				author: stripHtml(meta.Artist && meta.Artist.value) || speaker,
				license: stripHtml(meta.LicenseShortName && meta.LicenseShortName.value),
				licenseUrl: stripHtml(meta.LicenseUrl && meta.LicenseUrl.value).replace(/^http:\/\/creativecommons\.org\//, 'https://creativecommons.org/'),
			});
		}
	}
	return out;
}

export function hfCandidates(file) {
	const dir = path.dirname(path.resolve(file));
	return fs
		.readFileSync(file, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map(line => JSON.parse(line))
		.filter(r => r.tulu_latin && (r.audio_path || r.path))
		.map(r => ({
			label: r.tulu_latin,
			source: 'Hugging Face: tulu-speech-audioset',
			sourceUrl: `${HF_URL}#${r.audio_id || ''}`,
			filePage: HF_URL,
			localPath: path.resolve(dir, r.audio_path || r.path),
			author: 'JayanthaNayak/tulu-speech-audioset contributors',
			license: 'CC BY 4.0',
			licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
		}));
}

export async function hfApiCandidates(fetchJson = getJson) {
	const size = await fetchJson(`${HF_API}/size?dataset=JayanthaNayak%2Ftulu-speech-audioset`);
	const splits = size?.size?.splits || [];
	const out = [];
	for (const sp of splits) {
		const total = sp.num_rows || 0;
		for (let offset = 0; offset < total; offset += 100) {
			const len = Math.min(100, total - offset);
			const j = await fetchJson(`${HF_API}/rows?dataset=JayanthaNayak%2Ftulu-speech-audioset&config=${encodeURIComponent(sp.config || 'default')}&split=${encodeURIComponent(sp.split)}&offset=${offset}&length=${len}`);
			for (const item of j?.rows || []) {
				const r = item.row || {};
				if (!r.tulu_latin || String(r.source || '').startsWith('Wikimedia Commons')) continue;
				out.push({
					label: r.tulu_latin,
					source: `Hugging Face: tulu-speech-audioset (${r.source || 'native speaker'})`,
					sourceUrl: `${HF_URL}#${r.audio_id || ''}`,
					filePage: HF_URL,
					author: r.source ? `${r.source} via JayanthaNayak/tulu-speech-audioset` : 'JayanthaNayak/tulu-speech-audioset contributors',
					license: 'CC BY 4.0',
					licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
				});
			}
		}
	}
	return out;
}

async function main() {
	const a = args(process.argv.slice(2));
	const vocab = extractTalkVocab(fs.readFileSync(a.talk, 'utf8'));
	if (a.api) {
		try {
			addApiVocab(vocab, await getJson(a.api));
		} catch (e) {
			console.warn(`Could not read the word list from ${a.api} (${e.message}); using lesson words only.`);
		}
	}
	console.log(`Looking for ${vocab.words.size} words and ${vocab.sentences.length} sentences.`);

	const candidates = [];
	if (a.commons) {
		const c = await commonsCandidates();
		console.log(`Wikimedia Commons: ${c.length} Tulu recordings found.`);
		candidates.push(...c);
	}
	if (a.hf) {
		const h = hfCandidates(a.hf);
		console.log(`Hugging Face export: ${h.length} rows with romanized Tulu.`);
		candidates.push(...h);
	}
	if (a.hfApi) {
		const h = await hfApiCandidates();
		console.log(`Hugging Face API: ${h.length} non-Commons rows with romanized Tulu.`);
		candidates.push(...h);
	}
	const fresh = matchCandidates(vocab, candidates);
	const old = fs.existsSync(a.manifest) ? JSON.parse(fs.readFileSync(a.manifest, 'utf8')) : [];
	const merged = mergeManifest(old, fresh);
	fs.writeFileSync(a.manifest, JSON.stringify(merged, null, 2) + '\n');
	const words = new Set(merged.filter(e => e.kind === 'word').map(e => e.key)).size;
	const sents = new Set(merged.filter(e => e.kind === 'sentence').map(e => e.key)).size;
	console.log(`Matched ${words} words and ${sents} sentences (${merged.length} clips).`);
	console.log(`Review ${path.relative(process.cwd(), a.manifest)}: listen to each clip, set "approved": true for good ones, then run process-tulu-audio.mjs.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
	main().catch(e => {
		console.error(e.message || e);
		process.exit(1);
	});
}
