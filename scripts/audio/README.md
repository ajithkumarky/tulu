# Tulu Talk word and sentence clips

Tulu Talk plays audio in this order:

1. **Family recording on this device.** Recorded in Tulu Talk → Grown-ups and kept in the browser (IndexedDB).
2. **Shared recording.** Recorded in Grown-ups while signed in as the admin and saved for everyone. These are stored in the site's D1 database, at up to 1 MB per clip and 100 MB in total, so no paid storage is needed.
3. **Static sentence clip** from `public/talk/audio/sentences.json`.
4. **Word clips played one after another**, when every word in the sentence has a clip in `public/talk/audio/words.json`. Word clips also make the underlined words tappable and turn on *Play sentence* in the Builder.

If a sentence has none of these, no play button is shown.

The two scripts here build the static clips (3 and 4) from open recordings. You need Node 18 or later and `ffmpeg` on your PATH.

## 1. Find matching recordings

```
node scripts/audio/import-tulu-audio.mjs
```

This looks up Tulu pronunciations on Wikimedia Commons (`Category:Lingua_Libre_pronunciation-tcy` and `Category:Tulu_pronunciation_of_the_words_with_Tulu_script`). It matches them against Tulu Talk's lesson and Builder words, and against the word list from `https://tulu.kidiyoor.com/api/talk/sentences`. Matching ignores capital letters, punctuation and vowel length, so `nIr` matches `neer`.

To also pull directly from the Hugging Face dataset [JayanthaNayak/tulu-speech-audioset](https://huggingface.co/datasets/JayanthaNayak/tulu-speech-audioset) (CC BY 4.0, about 1,300 clips with romanized Tulu) without installing Python, pass `--hf-api`:

```
node scripts/audio/import-tulu-audio.mjs --hf-api
```

Or export it locally once with Python (`pip install datasets`):

```python
import json, os
from datasets import load_dataset, Audio
ds = load_dataset("JayanthaNayak/tulu-speech-audioset").cast_column("audio", Audio(decode=False))
os.makedirs("hf-export", exist_ok=True)
with open("hf-export/rows.jsonl", "w") as out:
    for split in ds:
        for row in ds[split]:
            a = row["audio"]
            name = f"{row['audio_id']}{os.path.splitext(a.get('path') or '')[1] or '.wav'}"
            with open(os.path.join("hf-export", name), "wb") as f:
                f.write(a["bytes"])
            out.write(json.dumps({"audio_id": row["audio_id"], "audio_path": name,
                                  "tulu_latin": row["tulu_latin"],
                                  "english_translation": row["english_translation"]}) + "\n")
```

Then run:

```
node scripts/audio/import-tulu-audio.mjs --hf-jsonl hf-export/rows.jsonl
```

Keep `hf-export/` out of git.

## 2. Review

Open `scripts/audio/audio-manifest.json`. Each entry lists the word or sentence, the clip it matched, the speaker, the license and where it came from. Every entry starts as `"approved": false`. Listen to each clip (`sourceUrl` or `localPath`) and set `"approved": true` for the ones that sound right for your family's Tulu. Running the importer again keeps your approvals.

## 3. Process and publish

```
node scripts/audio/process-tulu-audio.mjs
```

For each approved entry (the first one per word or sentence), this trims silence at both ends, evens out loudness to about −16 LUFS, and converts to mono AAC `.m4a`, which plays on iPhones. It writes:

- `tulu-titans-web/public/talk/audio/words/*.m4a` and `sentences/*.m4a`
- `words.json` and `sentences.json`, which tell the page which clip goes with which word or sentence
- `attribution.json`, the credits shown in Tulu Talk → Grown-ups

Then commit those files, build and deploy.

**Licenses:** keep the credits. CC BY and CC BY-SA require credit to the speaker. CC BY-SA also means the trimmed clips are shared under the same license.

## Tests

```
node --test scripts/audio/audio.test.mjs
```
