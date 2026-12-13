#!/usr/bin/env node
// Step 2: turn the approved clips in audio-manifest.json into files Tulu Talk can play.
// Trims silence, evens out loudness (about -16 LUFS) and converts to .m4a (AAC), which plays on iPhones.
//
//   node scripts/audio/process-tulu-audio.mjs
//
// Writes tulu-titans-web/public/talk/audio/{words,sentences}/*.m4a, words.json, sentences.json
// and attribution.json (the credits shown in Tulu Talk). Needs ffmpeg on your PATH.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { safeName, buildOutputs } from './lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const UA = 'TuluTalkAudioImporter/1.0 (https://tulu.kidiyoor.com/talk/; family learning site)';

const TRIM = 'silenceremove=start_periods=1:start_silence=0.05:start_threshold=-45dB';
export const FILTER = `${TRIM},areverse,${TRIM},areverse,loudnorm=I=-16:TP=-1.5:LRA=11`;

export function convert(input, output) {
	fs.mkdirSync(path.dirname(output), { recursive: true });
	execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-af', FILTER, '-ar', '44100', '-ac', '1', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', output], { stdio: 'pipe' });
	const size = fs.existsSync(output) ? fs.statSync(output).size : 0;
	if (size < 1000) {
		fs.rmSync(output, { force: true });
		throw new Error('the clip was silent after trimming');
	}
}

async function download(url, cacheDir) {
	const file = path.join(cacheDir, crypto.createHash('sha1').update(url).digest('hex') + path.extname(new URL(url).pathname));
	if (fs.existsSync(file)) return file;
	fs.mkdirSync(cacheDir, { recursive: true });
	const res = await fetch(url, { headers: { 'User-Agent': UA } });
	if (!res.ok) throw new Error(`${res.status} downloading ${url}`);
	fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
	return file;
}

export async function processManifest({ manifest, outDir, cacheDir, log = console.log }) {
	const entries = JSON.parse(fs.readFileSync(manifest, 'utf8')).filter(e => e.approved);
	const processed = [];
	const done = new Set();
	for (const e of entries) {
		const slot = `${e.kind}|${e.key}`;
		if (done.has(slot)) continue; // one clip per word or sentence; the first approved wins
		const rel = `audio/${e.kind === 'sentence' ? 'sentences' : 'words'}/${safeName(e.key)}.m4a`;
		try {
			const input = e.localPath && fs.existsSync(e.localPath) ? e.localPath : await download(e.sourceUrl, cacheDir);
			convert(input, path.join(outDir, rel.replace(/^audio\//, '')));
			processed.push({ entry: e, file: rel });
			done.add(slot);
			log(`ok    ${e.kind} ${e.key}`);
		} catch (err) {
			log(`skip  ${e.kind} ${e.key}: ${err.message}`);
		}
	}
	const { words, sentences, attribution } = buildOutputs(processed);
	fs.mkdirSync(outDir, { recursive: true });
	fs.writeFileSync(path.join(outDir, 'words.json'), JSON.stringify(words, null, 2) + '\n');
	fs.writeFileSync(path.join(outDir, 'sentences.json'), JSON.stringify(sentences, null, 2) + '\n');
	fs.writeFileSync(path.join(outDir, 'attribution.json'), JSON.stringify(attribution, null, 2) + '\n');
	return { words, sentences, attribution };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
	const outDir = path.join(repo, 'tulu-titans-web/public/talk/audio');
	processManifest({ manifest: path.join(here, 'audio-manifest.json'), outDir, cacheDir: path.join(here, '.cache') })
		.then(r => console.log(`Wrote ${Object.keys(r.words).length} word clips and ${Object.keys(r.sentences).length} sentence clips. Rebuild and deploy to publish them.`))
		.catch(e => {
			console.error(e.message || e);
			process.exit(1);
		});
}
