/* Tulu Talk audio helpers: window.TuluAudio = { player, store, recorder, wordKey }
   - player:   play one clip or a sequence, slow mode, one clip at a time, state for buttons
   - store:    family recordings in IndexedDB (never in localStorage)
   - recorder: MediaRecorder with a Safari-safe format, time limit and friendly errors
   No speech synthesis: Tulu has no reliable browser voice. */
(function () {
  'use strict';

  /* ---------- player ---------- */
  const player = (function () {
    let el = null;
    let token = 0;
    let objectUrl = null;
    let state = 'idle';
    let key = null;
    const listeners = new Set();

    function audio() {
      if (!el) {
        el = new Audio();
        el.preload = 'auto';
      }
      return el;
    }
    function emit(next, k) {
      state = next;
      key = k;
      listeners.forEach(fn => {
        try { fn(state, key); } catch (e) { /* ignore listener errors */ }
      });
    }
    function setSource(a, src) {
      if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; }
      if (src instanceof Blob) { objectUrl = URL.createObjectURL(src); a.src = objectUrl; }
      else a.src = src;
    }
    function setRate(a, slow) {
      const rate = slow ? 0.75 : 1;
      a.defaultPlaybackRate = rate;
      a.playbackRate = rate;
      a.preservesPitch = true;
      a.mozPreservesPitch = true;
      a.webkitPreservesPitch = true;
    }
    // Plays one source and resolves when it ends, is stopped, or fails.
    // a.play() is called synchronously so iOS treats it as part of the tap.
    function playOne(src, slow, myToken) {
      const a = audio();
      setSource(a, src);
      setRate(a, slow);
      return new Promise((resolve, reject) => {
        const done = ok => {
          a.removeEventListener('ended', onEnd);
          a.removeEventListener('error', onErr);
          a.removeEventListener('pause', onPause);
          ok ? resolve() : reject(new Error('Audio could not be played'));
        };
        const onEnd = () => done(true);
        const onErr = () => done(false);
        const onPause = () => { if (myToken !== token) done(true); };
        a.addEventListener('ended', onEnd);
        a.addEventListener('error', onErr);
        a.addEventListener('pause', onPause);
        let p;
        try { p = a.play(); } catch (e) { done(false); return; }
        if (p && p.then) {
          p.then(() => { if (myToken === token) { setRate(a, slow); emit('playing', key); } })
            .catch(() => done(false));
        } else if (myToken === token) emit('playing', key);
      });
    }
    async function play(src, opts) {
      return playSequence([src], opts);
    }
    async function playSequence(sources, opts) {
      const o = opts || {};
      stop();
      const myToken = ++token;
      const list = (sources || []).filter(Boolean);
      if (!list.length) return;
      emit('loading', o.key || null);
      try {
        for (let i = 0; i < list.length; i++) {
          if (myToken !== token) return;
          await playOne(list[i], !!o.slow, myToken);
          if (i < list.length - 1 && myToken === token) await new Promise(r => setTimeout(r, o.gap == null ? 50 : o.gap));
        }
      } finally {
        if (myToken === token) emit('idle', null);
      }
    }
    function stop() {
      token++;
      if (el) {
        try { el.pause(); } catch (e) { /* ignore */ }
      }
      if (state !== 'idle') emit('idle', null);
    }
    return {
      play, playSequence, stop,
      get state() { return state; },
      get key() { return key; },
      onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    };
  })();

  /* ---------- family recordings (IndexedDB) ---------- */
  const store = (function () {
    const DB = 'tulutalk-audio', STORE = 'clips';
    let dbp = null;
    function open() {
      if (dbp) return dbp;
      dbp = new Promise((resolve, reject) => {
        if (!window.indexedDB) { reject(new Error('This browser cannot save recordings.')); return; }
        const req = indexedDB.open(DB, 1);
        req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('Could not open recordings storage.'));
      });
      dbp.catch(() => { dbp = null; });
      return dbp;
    }
    function run(mode, fn) {
      return open().then(db => new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const s = tx.objectStore(STORE);
        let result;
        const req = fn(s);
        if (req) req.onsuccess = () => { result = req.result; };
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Saving the recording failed.'));
      }));
    }
    return {
      get: id => run('readonly', s => s.get(id)),
      set: (id, blob, meta) => run('readwrite', s => s.put(Object.assign({ blob, type: blob.type, savedAt: Date.now() }, meta || {}), id)),
      delete: id => run('readwrite', s => s.delete(id)),
      listIds: () => run('readonly', s => s.getAllKeys()),
      clearAll: () => run('readwrite', s => s.clear()),
      // Every recording at once, so taps can play without waiting on IndexedDB (iOS needs that).
      getAll: () => open().then(db => new Promise((resolve, reject) => {
        const out = new Map();
        const tx = db.transaction(STORE, 'readonly');
        const req = tx.objectStore(STORE).openCursor();
        req.onsuccess = () => {
          const c = req.result;
          if (c) { out.set(String(c.key), c.value); c.continue(); }
        };
        tx.oncomplete = () => resolve(out);
        tx.onerror = () => reject(tx.error);
      })),
    };
  })();

  /* ---------- recorder ---------- */
  const recorder = (function () {
    function pickMime() {
      if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
      const prefs = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
      for (const t of prefs) { try { if (MediaRecorder.isTypeSupported(t)) return t; } catch (e) { /* ignore */ } }
      return '';
    }
    function friendly(err) {
      const name = err && err.name;
      if (name === 'NotAllowedError' || name === 'SecurityError') return 'Microphone access was blocked. Allow the microphone for this site in your browser settings, then try again. Listening still works.';
      if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone was found on this device.';
      if (name === 'NotReadableError') return 'The microphone is busy in another app. Close it and try again.';
      return (err && err.message) || 'Recording could not start.';
    }
    function supported() {
      return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
    }
    // Starts recording. Returns { stop(): Promise<{blob, type, ms}>, cancel() }.
    async function start(opts) {
      const o = opts || {};
      const maxMs = o.maxMs || 15000;
      if (!supported()) throw new Error('This browser cannot record audio here. Try Chrome or Safari on a secure (https) page.');
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      } catch (e) {
        throw new Error(friendly(e));
      }
      const mime = pickMime();
      let mr;
      try {
        // 64 kbps keeps a 15 s clip near 120 KB, small enough to store many in the site's database
        const ropts = { audioBitsPerSecond: 64000 };
        if (mime) ropts.mimeType = mime;
        mr = new MediaRecorder(stream, ropts);
      } catch (e) {
        stream.getTracks().forEach(t => t.stop());
        throw new Error('Recording is not supported in this browser.');
      }
      const chunks = [];
      const began = Date.now();
      let finished = false, tick = null, limit = null, resolveStop, rejectStop;
      const stopped = new Promise((res, rej) => { resolveStop = res; rejectStop = rej; });
      const release = () => {
        clearInterval(tick); clearTimeout(limit);
        stream.getTracks().forEach(t => t.stop());
      };
      mr.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
      mr.onstop = () => {
        release();
        const type = (mr.mimeType || mime || 'audio/webm');
        const blob = new Blob(chunks, { type });
        if (!blob.size) rejectStop(new Error('Nothing was recorded. Try again.'));
        else resolveStop({ blob, type, ms: Date.now() - began });
      };
      mr.onerror = e => { release(); rejectStop(new Error((e && e.error && e.error.message) || 'Recording failed.')); };
      mr.start();
      if (o.onTick) tick = setInterval(() => o.onTick(Date.now() - began, maxMs), 200);
      limit = setTimeout(() => { if (!finished) { finished = true; try { mr.stop(); } catch (e) { release(); } } }, maxMs);
      if (o.onLimit) stopped.then(r => { if (r.ms >= maxMs - 50) o.onLimit(r); }, () => {});
      return {
        stop() {
          if (!finished) { finished = true; try { mr.stop(); } catch (e) { release(); } }
          return stopped;
        },
        cancel() {
          finished = true;
          mr.ondataavailable = null;
          mr.onstop = () => { release(); rejectStop(new Error('cancelled')); };
          try { mr.stop(); } catch (e) { release(); }
          stopped.catch(() => {});
        },
      };
    }
    return { start, pickMime, supported, friendly };
  })();

  /* ---------- word keys (shared with scripts/audio/lib.mjs) ----------
     Loose spelling key so "neer", "nIr" and "Neer!" find the same word clip:
     long-vowel capitals expanded, accents and punctuation dropped, doubled letters merged. */
  function wordKey(s) {
    return String(s || '')
      .replace(/I/g, 'ee').replace(/U/g, 'oo')
      .toLowerCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z]/g, '')
      .replace(/(.)\1+/g, '$1');
  }

  window.TuluAudio = { player, store, recorder, wordKey };
})();
