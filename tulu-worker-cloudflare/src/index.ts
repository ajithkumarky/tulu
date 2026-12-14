// tulu-worker-cloudflare/src/index.ts

interface Env {
	DB: D1Database;
	ASSETS: Fetcher;
	AUTH_SECRET: string;
	AUDIO_MAX_TOTAL_BYTES?: string; // optional cap on all shared recordings together (default 100 MB)
}

// --- Admin access control ---
const ADMIN_USERS = ['ajith'];
function isAdmin(username: string): boolean { return ADMIN_USERS.includes(username); }

// --- Column migration flags ---
let sentenceColumnsEnsured = false;

// --- Rate limiting (in-memory, resets on worker restart) ---
const failedLoginAttempts = new Map<string, { count: number; lastAttempt: number }>();
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000; // 5 minutes

// --- Column migration flag ---
let columnsEnsured = false;

// --- Allowed CORS origins ---
const ALLOWED_ORIGINS = [
	'https://tulu.kidiyoor.com',
	'https://tulu-worker-cloudflare.ajithkumarky.workers.dev',
	'http://localhost:3000',
	'http://localhost:5173',
];

function getCorsOrigin(request: Request): string {
	const origin = request.headers.get('Origin');
	if (origin && ALLOWED_ORIGINS.includes(origin)) {
		return origin;
	}
	return ALLOWED_ORIGINS[0]; // default fallback
}

function makeApiHeaders(request: Request): Record<string, string> {
	return {
		'Content-Type': 'application/json',
		'Access-Control-Allow-Origin': getCorsOrigin(request),
		'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
		'Access-Control-Allow-Headers': 'Content-Type, Authorization',
	};
}

// Helper function to calculate level based on experience
const calculateLevel = (experience: number): number => {
	if (experience < 100) return 1;
	if (experience < 250) return 2;
	if (experience < 500) return 3;
	if (experience < 800) return 4;
	if (experience < 1200) return 5;
	return 6; // Ascension
};

// --- HMAC Token functions ---
async function createToken(username: string, secret: string): Promise<string> {
	const timestamp = Date.now().toString();
	const data = `${username}:${timestamp}`;
	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);
	const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
	const hmacHex = Array.from(new Uint8Array(signature)).map(b => b.toString(16).padStart(2, '0')).join('');
	return `${username}:${timestamp}:${hmacHex}`;
}

async function verifyToken(token: string, secret: string): Promise<string | null> {
	const parts = token.split(':');
	if (parts.length < 3) return null;

	// Username could contain colons? No — we validate alphanumeric+underscore.
	// But to be safe, rejoin: the format is username:timestamp:hmac
	const hmacHex = parts[parts.length - 1];
	const timestamp = parts[parts.length - 2];
	const username = parts.slice(0, parts.length - 2).join(':');

	if (!username || !timestamp || !hmacHex) return null;

	// Check expiry (7 days)
	const tokenAge = Date.now() - parseInt(timestamp, 10);
	if (isNaN(tokenAge) || tokenAge > 7 * 24 * 60 * 60 * 1000 || tokenAge < 0) return null;

	const data = `${username}:${timestamp}`;
	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['verify']
	);

	// Convert hex back to bytes
	const sigBytes = new Uint8Array(hmacHex.length / 2);
	for (let i = 0; i < sigBytes.length; i++) {
		sigBytes[i] = parseInt(hmacHex.substring(i * 2, i * 2 + 2), 16);
	}

	const valid = await crypto.subtle.verify('HMAC', key, sigBytes, encoder.encode(data));
	return valid ? username : null;
}

// Extract and verify username from Authorization header
async function getUsernameFromRequest(request: Request, secret: string): Promise<string | null> {
	const authHeader = request.headers.get('Authorization');
	if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
	const token = authHeader.slice(7).trim();
	if (!token) return null;
	return verifyToken(token, secret);
}

// --- Salted password hashing ---
function generateSalt(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hashPasswordWithSalt(password: string, salt: string): Promise<string> {
	const encoder = new TextEncoder();
	const data = encoder.encode(salt + password);
	const hashBuffer = await crypto.subtle.digest('SHA-256', data);
	return Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// Legacy unsalted hash for migration
async function hashPasswordLegacy(password: string): Promise<string> {
	const encoder = new TextEncoder();
	const data = encoder.encode(password);
	const hashBuffer = await crypto.subtle.digest('SHA-256', data);
	return Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// Ensure users table has level/experience/currency/salt columns (idempotent, runs once per worker lifetime)
async function ensureUserColumns(db: D1Database): Promise<void> {
	if (columnsEnsured) return;

	const columns = [
		"ALTER TABLE users ADD COLUMN level INTEGER DEFAULT 1",
		"ALTER TABLE users ADD COLUMN experience INTEGER DEFAULT 0",
		"ALTER TABLE users ADD COLUMN currency INTEGER DEFAULT 0",
		"ALTER TABLE users ADD COLUMN salt TEXT DEFAULT NULL",
	];

	for (const sql of columns) {
		try {
			await db.prepare(sql).run();
		} catch (e: any) {
			const msg = String(e?.message || e || '').toLowerCase();
			if (msg.includes('duplicate') || msg.includes('already exists')) {
				// Column already exists, safe to ignore
			} else {
				throw e;
			}
		}
	}

	columnsEnsured = true;
}

// Ensure vocabulary table has sentence review columns (idempotent, runs once per worker lifetime)
async function ensureSentenceColumns(db: D1Database): Promise<void> {
	if (sentenceColumnsEnsured) return;

	const columns = [
		"ALTER TABLE vocabulary ADD COLUMN sentence_status TEXT DEFAULT 'pending'",
		"ALTER TABLE vocabulary ADD COLUMN sentence_notes TEXT DEFAULT NULL",
	];

	for (const sql of columns) {
		try {
			await db.prepare(sql).run();
		} catch (e: any) {
			const msg = String(e?.message || e || '').toLowerCase();
			if (msg.includes('duplicate') || msg.includes('already exists')) {
				// Column already exists, safe to ignore
			} else {
				throw e;
			}
		}
	}

	sentenceColumnsEnsured = true;
}

// --- Tulu Talk audio: one shared clip per sentence id, stored in D1 ---
// D1 on the Workers Free plan stops at its limits instead of billing, and each
// clip is small (15 s at 64 kbps is about 120 KB), so no paid storage is needed.
let audioTableEnsured = false;
async function ensureAudioTable(db: D1Database): Promise<void> {
	if (audioTableEnsured) return;
	await db.prepare(
		`CREATE TABLE IF NOT EXISTS talk_audio_clips (
			sentence_id TEXT PRIMARY KEY,
			content_type TEXT NOT NULL,
			bytes INTEGER NOT NULL,
			data BLOB NOT NULL,
			verified INTEGER NOT NULL DEFAULT 1,
			updated_at INTEGER NOT NULL
		)`
	).run();
	audioTableEnsured = true;
}

// Sentence ids look like g1, d123 (vocabulary row 123) or u... (family sentences).
const AUDIO_ID_RE = /^[a-z][a-z0-9_-]{0,40}$/i;
const AUDIO_TYPES = new Set(['audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/mpeg', 'audio/webm', 'audio/ogg', 'audio/wav', 'audio/x-wav']);
const MAX_AUDIO_BYTES = 1024 * 1024; // one clip; D1 allows up to 2 MB per value
const DEFAULT_MAX_TOTAL_AUDIO_BYTES = 100 * 1024 * 1024; // all clips together; the free D1 database holds 500 MB
const audioUrl = (id: string, updatedAt: number) => `/api/talk/audio/${encodeURIComponent(id)}?v=${updatedAt}`;

// D1 may hand BLOBs back as an ArrayBuffer, a typed array or an array of numbers.
function blobBytes(v: unknown): Uint8Array {
	if (v instanceof ArrayBuffer) return new Uint8Array(v);
	if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
	if (Array.isArray(v)) return Uint8Array.from(v as number[]);
	return new Uint8Array(0);
}

// One byte range ("bytes=0-1", "bytes=990-", "bytes=-10"). null = whole file, 'bad' = unsatisfiable.
function parseRange(header: string | null, size: number): { start: number; end: number } | null | 'bad' {
	if (!header) return null;
	const m = header.match(/^bytes=(\d*)-(\d*)$/);
	if (!m || (m[1] === '' && m[2] === '')) return null;
	let start: number, end: number;
	if (m[1] === '') {
		const suffix = parseInt(m[2], 10);
		if (!suffix) return 'bad';
		start = Math.max(0, size - suffix);
		end = size - 1;
	} else {
		start = parseInt(m[1], 10);
		end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
	}
	if (start >= size || start > end) return 'bad';
	return { start, end };
}

// --- Input validation ---
function validateUsername(username: string): string | null {
	if (!username || username.length < 1 || username.length > 30) {
		return 'Username must be 1-30 characters';
	}
	if (!/^[a-zA-Z0-9_]+$/.test(username)) {
		return 'Username must be alphanumeric (underscores allowed)';
	}
	return null;
}

function validatePassword(password: string): string | null {
	if (!password || password.length < 4) {
		return 'Password must be at least 4 characters';
	}
	return null;
}

// --- Rate limiting helpers ---
function isRateLimited(username: string): boolean {
	const entry = failedLoginAttempts.get(username);
	if (!entry) return false;
	if (Date.now() - entry.lastAttempt > RATE_LIMIT_WINDOW_MS) {
		failedLoginAttempts.delete(username);
		return false;
	}
	return entry.count >= RATE_LIMIT_MAX;
}

function recordFailedLogin(username: string): void {
	const entry = failedLoginAttempts.get(username);
	if (!entry || Date.now() - entry.lastAttempt > RATE_LIMIT_WINDOW_MS) {
		failedLoginAttempts.set(username, { count: 1, lastAttempt: Date.now() });
	} else {
		entry.count++;
		entry.lastAttempt = Date.now();
	}
}

function clearFailedLogins(username: string): void {
	failedLoginAttempts.delete(username);
}

function delay(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		const apiHeaders = makeApiHeaders(request);

		// Handle CORS preflight requests for API routes
		if (request.method === 'OPTIONS' && url.pathname.startsWith('/api')) {
			return new Response(null, { status: 204, headers: apiHeaders });
		}

		// --- API ROUTES ---
		if (url.pathname.startsWith('/api')) {

			// --- Auth: Register ---
			if (url.pathname === '/api/auth/register' && request.method === 'POST') {
				try {
					const { username, password } = await request.json() as { username: string; password: string };

					const usernameError = validateUsername(username);
					if (usernameError) {
						return new Response(JSON.stringify({ error: usernameError }), { status: 400, headers: apiHeaders });
					}
					const passwordError = validatePassword(password);
					if (passwordError) {
						return new Response(JSON.stringify({ error: passwordError }), { status: 400, headers: apiHeaders });
					}

					await ensureUserColumns(env.DB);

					const existingUser = await env.DB.prepare("SELECT username FROM users WHERE username = ?").bind(username).first();
					if (existingUser) {
						return new Response(JSON.stringify({ error: "User already exists" }), { status: 409, headers: apiHeaders });
					}

					const salt = generateSalt();
					const hashedPassword = await hashPasswordWithSalt(password, salt);

					await env.DB.prepare("INSERT INTO users (username, password_hash, salt) VALUES (?, ?, ?)").bind(username, hashedPassword, salt).run();
					return new Response(JSON.stringify({ message: "User registered successfully" }), { status: 201, headers: apiHeaders });
				} catch (error) {
					console.error("Error during registration:", error);
					return new Response(JSON.stringify({ error: "Internal server error during registration" }), { status: 500, headers: apiHeaders });
				}
			}

			// --- Auth: Login ---
			if (url.pathname === '/api/auth/login' && request.method === 'POST') {
				try {
					const { username, password } = await request.json() as { username: string; password: string };
					if (!username || !password) {
						return new Response(JSON.stringify({ error: "Username and password are required" }), { status: 400, headers: apiHeaders });
					}

					// Rate limiting
					if (isRateLimited(username)) {
						return new Response(JSON.stringify({ error: "Too many failed attempts. Try again in a few minutes." }), { status: 429, headers: apiHeaders });
					}

					await ensureUserColumns(env.DB);

					const user = await env.DB.prepare("SELECT username, password_hash, salt FROM users WHERE username = ?").bind(username).first<{ username: string; password_hash: string; salt: string | null }>();

					if (!user) {
						await delay(1000);
						recordFailedLogin(username);
						return new Response(JSON.stringify({ error: "Invalid credentials" }), { status: 401, headers: apiHeaders });
					}

					let isPasswordValid = false;

					if (user.salt) {
						// New salted hash
						const hash = await hashPasswordWithSalt(password, user.salt);
						isPasswordValid = hash === user.password_hash;
					} else {
						// Legacy unsalted hash — migrate on successful login
						const legacyHash = await hashPasswordLegacy(password);
						isPasswordValid = legacyHash === user.password_hash;

						if (isPasswordValid) {
							// Migrate to salted hash
							const newSalt = generateSalt();
							const newHash = await hashPasswordWithSalt(password, newSalt);
							await env.DB.prepare("UPDATE users SET password_hash = ?, salt = ? WHERE username = ?").bind(newHash, newSalt, username).run();
						}
					}

					if (!isPasswordValid) {
						await delay(1000);
						recordFailedLogin(username);
						return new Response(JSON.stringify({ error: "Invalid credentials" }), { status: 401, headers: apiHeaders });
					}

					clearFailedLogins(username);
					const token = await createToken(user.username, env.AUTH_SECRET);
					return new Response(JSON.stringify({ message: "Login successful", token, user: { username: user.username } }), { status: 200, headers: apiHeaders });
				} catch (error) {
					console.error("Error during login:", error);
					return new Response(JSON.stringify({ error: "Internal server error during login" }), { status: 500, headers: apiHeaders });
				}
			}

			// --- User /me route ---
			if (url.pathname === '/api/game/me' && request.method === 'GET') {
				try {
					const username = await getUsernameFromRequest(request, env.AUTH_SECRET);
					if (!username) {
						return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: apiHeaders });
					}
					await ensureUserColumns(env.DB);
					const user = await env.DB.prepare("SELECT username, level, experience, currency FROM users WHERE username = ?").bind(username).first<{ username: string; level: number; experience: number; currency: number }>();
					if (!user) {
						return new Response(JSON.stringify({ error: "User not found" }), { status: 404, headers: apiHeaders });
					}
					return Response.json({ username: user.username, level: user.level ?? 1, experience: user.experience ?? 0, currency: user.currency ?? 0 }, { headers: apiHeaders });
				} catch (error) {
					console.error("Error fetching user stats:", error);
					return new Response(JSON.stringify({ error: "Internal server error" }), { status: 500, headers: apiHeaders });
				}
			}

			// --- Vocabulary ---
			if (url.pathname === '/api/vocabulary' && request.method === 'GET') {
				try {
					const { results } = await env.DB.prepare(
						"SELECT tulu_word, english_translation, image_name FROM vocabulary"
					).all();
					return Response.json(results, { headers: apiHeaders });
				} catch (error) {
					console.error("Error fetching vocabulary:", error);
					return new Response(JSON.stringify({ error: "Error fetching vocabulary" }), { status: 500, headers: apiHeaders });
				}
			}

			if (url.pathname === '/api/vocabulary/with-images' && request.method === 'GET') {
				try {
					const { results } = await env.DB.prepare(
						"SELECT tulu_word, english_translation, image_name FROM vocabulary WHERE image_name IS NOT NULL AND image_name != ''"
					).all();
					return Response.json(results, { headers: apiHeaders });
				} catch (error) {
					console.error("Error fetching vocabulary with images:", error);
					return new Response(JSON.stringify({ error: "Error fetching vocabulary with images" }), { status: 500, headers: apiHeaders });
				}
			}

			// --- Tulu Talk: approved example sentences + word list (public, no login) ---
			if (url.pathname === '/api/talk/sentences' && request.method === 'GET') {
				try {
					await ensureSentenceColumns(env.DB);
					const [sentences, words] = await env.DB.batch([
						env.DB.prepare(
							`SELECT id, tulu_word, english_translation, tulu_sentence_roman, sentence_english_translation
							 FROM vocabulary
							 WHERE sentence_status = 'approved'
							   AND TRIM(COALESCE(tulu_sentence_roman, '')) != ''
							   AND TRIM(COALESCE(sentence_english_translation, '')) != ''
							 ORDER BY id ASC`
						),
						env.DB.prepare(
							"SELECT tulu_word, english_translation FROM vocabulary WHERE TRIM(COALESCE(tulu_word, '')) != '' AND TRIM(COALESCE(english_translation, '')) != ''"
						),
					]);
					const wordPairs = (words.results as { tulu_word: string; english_translation: string }[]).map(w => [w.tulu_word, w.english_translation]);
					const audio: Record<string, string> = {};
					await ensureAudioTable(env.DB);
					const { results: clips } = await env.DB.prepare(
						'SELECT sentence_id, updated_at FROM talk_audio_clips WHERE verified = 1'
					).all<{ sentence_id: string; updated_at: number }>();
					for (const c of clips) audio[c.sentence_id] = audioUrl(c.sentence_id, c.updated_at);
					return Response.json(
						{ sentences: sentences.results, words: wordPairs, audio },
						{ headers: { ...apiHeaders, 'Cache-Control': 'public, max-age=300' } }
					);
				} catch (error) {
					console.error("Error fetching Tulu Talk sentences:", error);
					return new Response(JSON.stringify({ error: "Error fetching sentences" }), { status: 500, headers: apiHeaders });
				}
			}

			// --- Tulu Talk: shared audio clips (anyone can listen; only the admin can upload or delete) ---
			const audioMatch = url.pathname.match(/^\/api\/talk\/audio\/([^/]+)$/);
			if (audioMatch) {
				let id = '';
				try {
					id = decodeURIComponent(audioMatch[1]);
				} catch {
					id = '';
				}
				if (!AUDIO_ID_RE.test(id)) {
					return new Response(JSON.stringify({ error: 'Invalid sentence id' }), { status: 400, headers: apiHeaders });
				}

				if (request.method === 'GET' || request.method === 'HEAD') {
					try {
						await ensureAudioTable(env.DB);
						const head = request.method === 'HEAD';
						const row = await env.DB.prepare(
							head
								? 'SELECT content_type, bytes, updated_at FROM talk_audio_clips WHERE sentence_id = ? AND verified = 1'
								: 'SELECT content_type, bytes, updated_at, data FROM talk_audio_clips WHERE sentence_id = ? AND verified = 1'
						)
							.bind(id)
							.first<{ content_type: string; bytes: number; updated_at: number; data?: unknown }>();
						if (!row) {
							return new Response(JSON.stringify({ error: 'No audio for this sentence' }), { status: 404, headers: apiHeaders });
						}
						const headers = new Headers({
							'Content-Type': row.content_type,
							'Accept-Ranges': 'bytes',
							// URLs carry ?v=<updated_at>, so a re-recording gets a new URL
							'Cache-Control': 'public, max-age=31536000, immutable',
							ETag: `"${id}-${row.updated_at}"`,
						});
						if (head) {
							headers.set('Content-Length', String(row.bytes));
							return new Response(null, { status: 200, headers });
						}
						const data = blobBytes(row.data);
						// iOS Safari only plays media from servers that answer byte-range requests
						const range = parseRange(request.headers.get('Range'), data.byteLength);
						if (range === 'bad') {
							return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${data.byteLength}` } });
						}
						if (range) {
							headers.set('Content-Range', `bytes ${range.start}-${range.end}/${data.byteLength}`);
							headers.set('Content-Length', String(range.end - range.start + 1));
							return new Response(data.slice(range.start, range.end + 1), { status: 206, headers });
						}
						headers.set('Content-Length', String(data.byteLength));
						return new Response(data, { status: 200, headers });
					} catch (error) {
						console.error('Error serving audio:', error);
						return new Response(JSON.stringify({ error: 'Error serving audio' }), { status: 500, headers: apiHeaders });
					}
				}

				if (request.method === 'POST' || request.method === 'DELETE') {
					try {
						const username = await getUsernameFromRequest(request, env.AUTH_SECRET);
						if (!username) {
							return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: apiHeaders });
						}
						if (!isAdmin(username)) {
							return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403, headers: apiHeaders });
						}
						await ensureAudioTable(env.DB);

						if (request.method === 'DELETE') {
							const res = await env.DB.prepare('DELETE FROM talk_audio_clips WHERE sentence_id = ?').bind(id).run();
							if (!res.meta.changes) {
								return new Response(JSON.stringify({ error: 'No audio for this sentence' }), { status: 404, headers: apiHeaders });
							}
							return Response.json({ deleted: true, sentenceId: id }, { headers: apiHeaders });
						}

						const type = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
						if (!AUDIO_TYPES.has(type)) {
							return new Response(JSON.stringify({ error: 'Unsupported audio type' }), { status: 415, headers: apiHeaders });
						}
						const declared = parseInt(request.headers.get('Content-Length') || '0', 10);
						if (declared > MAX_AUDIO_BYTES) {
							return new Response(JSON.stringify({ error: 'Recording is too long' }), { status: 413, headers: apiHeaders });
						}
						const body = await request.arrayBuffer();
						if (!body.byteLength) {
							return new Response(JSON.stringify({ error: 'Empty recording' }), { status: 400, headers: apiHeaders });
						}
						if (body.byteLength > MAX_AUDIO_BYTES) {
							return new Response(JSON.stringify({ error: 'Recording is too long' }), { status: 413, headers: apiHeaders });
						}
						// Hard cap on all shared recordings together, so the database never fills up
						const cap = parseInt(env.AUDIO_MAX_TOTAL_BYTES || '', 10) || DEFAULT_MAX_TOTAL_AUDIO_BYTES;
						const others = await env.DB.prepare('SELECT COALESCE(SUM(bytes), 0) AS total FROM talk_audio_clips WHERE sentence_id != ?')
							.bind(id)
							.first<{ total: number }>();
						if ((others?.total || 0) + body.byteLength > cap) {
							return new Response(
								JSON.stringify({ error: `Shared audio storage is full (${Math.round(cap / 1048576)} MB). Remove some shared recordings first.` }),
								{ status: 507, headers: apiHeaders }
							);
						}
						const now = Date.now();
						await env.DB.prepare(
							`INSERT INTO talk_audio_clips (sentence_id, content_type, bytes, data, verified, updated_at)
							 VALUES (?, ?, ?, ?, 1, ?)
							 ON CONFLICT(sentence_id) DO UPDATE SET
							   content_type = excluded.content_type, bytes = excluded.bytes,
							   data = excluded.data, verified = 1, updated_at = excluded.updated_at`
						)
							.bind(id, type, body.byteLength, body, now)
							.run();
						return Response.json({ sentenceId: id, url: audioUrl(id, now) }, { status: 201, headers: apiHeaders });
					} catch (error) {
						console.error('Error saving audio:', error);
						return new Response(JSON.stringify({ error: 'Error saving audio' }), { status: 500, headers: apiHeaders });
					}
				}

				return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: apiHeaders });
			}

			// --- Game: Question ---
			if (url.pathname === '/api/game/question' && request.method === 'GET') {
				try {
					const username = await getUsernameFromRequest(request, env.AUTH_SECRET);
					let userStats = { level: 1, experience: 0, currency: 0 };
					if (username) {
						await ensureUserColumns(env.DB);
						const user = await env.DB.prepare("SELECT level, experience, currency FROM users WHERE username = ?").bind(username).first<{ level: number; experience: number; currency: number }>();
						if (user) {
							userStats = { level: user.level ?? 1, experience: user.experience ?? 0, currency: user.currency ?? 0 };
						}
					}

					const countResult = await env.DB.prepare("SELECT COUNT(*) as count FROM vocabulary").first<{ count: number }>();
					const totalVocabulary = countResult ? countResult.count : 0;

					if (totalVocabulary === 0) {
						return new Response(JSON.stringify({ question: null, userStats }), { status: 200, headers: apiHeaders });
					}

					// Pick question type with weighted probability
					const roll = Math.random();
					let questionType: 'translation' | 'reverse' | 'image';
					if (roll < 0.4) {
						questionType = 'translation';
					} else if (roll < 0.7) {
						questionType = 'reverse';
					} else {
						questionType = 'image';
					}

					// For image type, check if vocab with images exists; fallback to translation
					let correctVocab: { id: number; tulu_word: string; english_translation: string; image_name: string; tulu_sentence_roman: string; sentence_english_translation: string } | null = null;

					if (questionType === 'image') {
						const imageCountResult = await env.DB.prepare("SELECT COUNT(*) as count FROM vocabulary WHERE image_name IS NOT NULL AND image_name != ''").first<{ count: number }>();
						const imageCount = imageCountResult ? imageCountResult.count : 0;
						if (imageCount > 0) {
							const randomOffset = Math.floor(Math.random() * imageCount);
							const rows = await env.DB.prepare(
								"SELECT id, tulu_word, english_translation, image_name, tulu_sentence_roman, sentence_english_translation FROM vocabulary WHERE image_name IS NOT NULL AND image_name != '' LIMIT 1 OFFSET ?"
							).bind(randomOffset).all();
							correctVocab = (rows.results as any[])[0] || null;
						}
						if (!correctVocab) {
							questionType = 'translation'; // fallback
						}
					}

					if (!correctVocab) {
						const randomOffset = Math.floor(Math.random() * totalVocabulary);
						const rows = await env.DB.prepare(
							"SELECT id, tulu_word, english_translation, image_name, tulu_sentence_roman, sentence_english_translation FROM vocabulary LIMIT 1 OFFSET ?"
						).bind(randomOffset).all();
						correctVocab = (rows.results as any[])[0] || null;
					}

					if (!correctVocab) {
						return new Response(JSON.stringify({ question: null, userStats }), { status: 200, headers: apiHeaders });
					}

					// Determine answer field and question text based on type
					const answerField = questionType === 'translation' ? 'english_translation' : 'tulu_word';
					const correctAnswer = questionType === 'translation' ? correctVocab.english_translation : correctVocab.tulu_word;

					let questionText: string;
					if (questionType === 'translation') {
						questionText = `What is the English translation of "${correctVocab.tulu_word}"?`;
					} else if (questionType === 'reverse') {
						questionText = `What is the Tulu word for "${correctVocab.english_translation}"?`;
					} else {
						questionText = `What Tulu word does this image represent?`;
					}

					// Get 3 unique incorrect options from the same field
					const incorrectOptions: string[] = [];
					let attempts = 0;
					while (incorrectOptions.length < 3 && attempts < 20) {
						attempts++;
						const randomIncorrectOffset = Math.floor(Math.random() * totalVocabulary);
						const incorrectRows = await env.DB.prepare(
							`SELECT ${answerField} AS answer FROM vocabulary LIMIT 1 OFFSET ?`
						).bind(randomIncorrectOffset).all();
						const row = (incorrectRows.results as any[])[0];
						if (row && row.answer !== correctAnswer && !incorrectOptions.includes(row.answer)) {
							incorrectOptions.push(row.answer);
						}
					}

					const options = [correctAnswer, ...incorrectOptions].sort(() => Math.random() - 0.5);

					const question = {
						id: correctVocab.id,
						type: questionType,
						question_text: questionText,
						options,
						image_name: correctVocab.image_name || null,
						tulu_sentence_roman: correctVocab.tulu_sentence_roman || null,
						sentence_english_translation: correctVocab.sentence_english_translation || null,
					};

					return Response.json({ question, userStats }, { headers: apiHeaders });

				} catch (error) {
					console.error("Error generating question:", error);
					return new Response(JSON.stringify({ error: "Error generating question" }), { status: 500, headers: apiHeaders });
				}
			}

			// --- Game: Answer ---
			if (url.pathname === '/api/game/answer' && request.method === 'POST') {
				try {
					const { questionId, selectedAnswer, questionType, comboMultiplier } = await request.json() as { questionId: number; selectedAnswer: string; questionType: string; comboMultiplier?: number };

					const correctVocab = await env.DB.prepare(
						"SELECT tulu_word, english_translation FROM vocabulary WHERE id = ?"
					).bind(questionId).first<{ tulu_word: string; english_translation: string }>();

					if (!correctVocab) {
						return new Response(JSON.stringify({ error: "Invalid question ID" }), { status: 400, headers: apiHeaders });
					}

					const correctAnswer = (questionType === 'reverse' || questionType === 'image')
						? correctVocab.tulu_word
						: correctVocab.english_translation;
					const isCorrect = correctAnswer === selectedAnswer;

					let experienceGain = 0;
					let currencyGain = 0;
					if (isCorrect) {
						// Apply combo multiplier (capped at 3x server-side)
						const mult = Math.min(Math.max(comboMultiplier || 1, 1), 3);
						experienceGain = Math.round(10 * mult);
						currencyGain = Math.round(5 * mult);
					}

					let userStats = { level: 1, experience: 0, currency: 0 };
					const username = await getUsernameFromRequest(request, env.AUTH_SECRET);
					if (username) {
						await ensureUserColumns(env.DB);
						const user = await env.DB.prepare("SELECT level, experience, currency FROM users WHERE username = ?").bind(username).first<{ level: number; experience: number; currency: number }>();
						if (user) {
							const newExperience = (user.experience ?? 0) + experienceGain;
							const newCurrency = (user.currency ?? 0) + currencyGain;
							const newLevel = calculateLevel(newExperience);
							await env.DB.prepare("UPDATE users SET experience = ?, level = ?, currency = ? WHERE username = ?").bind(newExperience, newLevel, newCurrency, username).run();
							userStats = { level: newLevel, experience: newExperience, currency: newCurrency };
						}
					}

					return Response.json({
						isCorrect,
						correctAnswer,
						experienceGain,
						currencyGain,
						userStats,
					}, { headers: apiHeaders });

				} catch (error) {
					console.error("Error processing answer:", error);
					return new Response(JSON.stringify({ error: "Error processing answer" }), { status: 500, headers: apiHeaders });
				}
			}

			// --- Game: Fifty-Fifty ---
			if (url.pathname === '/api/game/fifty-fifty' && request.method === 'POST') {
				try {
					const { questionId, currentOptions, questionType } = await request.json() as { questionId: number; currentOptions: string[]; questionType?: string };

					const correctVocab = await env.DB.prepare(
						"SELECT tulu_word, english_translation FROM vocabulary WHERE id = ?"
					).bind(questionId).first<{ tulu_word: string; english_translation: string }>();

					if (!correctVocab) {
						return new Response(JSON.stringify({ error: "Invalid question ID" }), { status: 400, headers: apiHeaders });
					}

					const correctAnswer = (questionType === 'reverse' || questionType === 'image')
						? correctVocab.tulu_word
						: correctVocab.english_translation;

					// Pick one random incorrect from the question's actual options
					const incorrectFromOptions = (currentOptions || []).filter(
						(o: string) => o !== correctAnswer
					);
					const randomIncorrect = incorrectFromOptions[Math.floor(Math.random() * incorrectFromOptions.length)];

					if (!randomIncorrect) {
						return new Response(JSON.stringify({ error: "Cannot reduce options" }), { status: 400, headers: apiHeaders });
					}

					const options = [correctAnswer, randomIncorrect].sort(() => Math.random() - 0.5);

					return Response.json({ options }, { headers: apiHeaders });

				} catch (error) {
					console.error("Error processing fifty-fifty:", error);
					return new Response(JSON.stringify({ error: "Error processing fifty-fifty" }), { status: 500, headers: apiHeaders });
				}
			}

			// --- Game: Death Reset ---
			if (url.pathname === '/api/game/reset' && request.method === 'POST') {
				try {
					const username = await getUsernameFromRequest(request, env.AUTH_SECRET);
					if (!username) {
						return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: apiHeaders });
					}
					await ensureUserColumns(env.DB);
					await env.DB.prepare("UPDATE users SET level = 1, experience = 0, currency = 0 WHERE username = ?").bind(username).run();
					return Response.json({ message: "Stats reset", userStats: { level: 1, experience: 0, currency: 0 } }, { headers: apiHeaders });
				} catch (error) {
					console.error("Error resetting stats:", error);
					return new Response(JSON.stringify({ error: "Internal server error" }), { status: 500, headers: apiHeaders });
				}
			}

			// --- Admin: List sentences ---
			if (url.pathname === '/api/admin/sentences' && request.method === 'GET') {
				try {
					const username = await getUsernameFromRequest(request, env.AUTH_SECRET);
					if (!username) {
						return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: apiHeaders });
					}
					if (!isAdmin(username)) {
						return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403, headers: apiHeaders });
					}

					await ensureSentenceColumns(env.DB);

					const status = url.searchParams.get('status');
					const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
					const pageSize = 20;
					const offset = (page - 1) * pageSize;

					let countSql = "SELECT COUNT(*) as total FROM vocabulary";
					let querySql = "SELECT id, tulu_word, english_translation, image_name, tulu_sentence_roman, sentence_english_translation, sentence_status, sentence_notes FROM vocabulary";
					const bindings: string[] = [];

					if (status && status !== 'all') {
						countSql += " WHERE sentence_status = ?";
						querySql += " WHERE sentence_status = ?";
						bindings.push(status);
					}

					querySql += " ORDER BY id ASC LIMIT ? OFFSET ?";

					const countStmt = bindings.length > 0
						? env.DB.prepare(countSql).bind(bindings[0])
						: env.DB.prepare(countSql);
					const countResult = await countStmt.first<{ total: number }>();
					const total = countResult?.total ?? 0;

					const queryBindings = [...bindings, pageSize.toString(), offset.toString()];
					let queryStmt;
					if (queryBindings.length === 3) {
						queryStmt = env.DB.prepare(querySql).bind(queryBindings[0], parseInt(queryBindings[1]), parseInt(queryBindings[2]));
					} else {
						queryStmt = env.DB.prepare(querySql).bind(pageSize, offset);
					}
					const { results } = await queryStmt.all();

					return Response.json({ sentences: results, total, page, pageSize }, { headers: apiHeaders });
				} catch (error) {
					console.error("Error fetching admin sentences:", error);
					return new Response(JSON.stringify({ error: "Internal server error" }), { status: 500, headers: apiHeaders });
				}
			}

			// --- Admin: Update sentence ---
			if (url.pathname.startsWith('/api/admin/sentences/') && request.method === 'POST') {
				try {
					const username = await getUsernameFromRequest(request, env.AUTH_SECRET);
					if (!username) {
						return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: apiHeaders });
					}
					if (!isAdmin(username)) {
						return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403, headers: apiHeaders });
					}

					await ensureSentenceColumns(env.DB);

					const idStr = url.pathname.split('/').pop();
					const id = parseInt(idStr || '', 10);
					if (isNaN(id)) {
						return new Response(JSON.stringify({ error: "Invalid ID" }), { status: 400, headers: apiHeaders });
					}

					const body = await request.json() as Record<string, string>;
					const allowedFields = ['tulu_sentence_roman', 'sentence_english_translation', 'sentence_status', 'sentence_notes'];
					const updates: string[] = [];
					const values: string[] = [];

					for (const field of allowedFields) {
						if (field in body) {
							updates.push(`${field} = ?`);
							values.push(body[field]);
						}
					}

					if (updates.length === 0) {
						return new Response(JSON.stringify({ error: "No valid fields to update" }), { status: 400, headers: apiHeaders });
					}

					const sql = `UPDATE vocabulary SET ${updates.join(', ')} WHERE id = ?`;
					await env.DB.prepare(sql).bind(...values, id).run();

					// Fetch updated row
					const updated = await env.DB.prepare(
						"SELECT id, tulu_word, english_translation, image_name, tulu_sentence_roman, sentence_english_translation, sentence_status, sentence_notes FROM vocabulary WHERE id = ?"
					).bind(id).first();

					return Response.json({ sentence: updated }, { headers: apiHeaders });
				} catch (error) {
					console.error("Error updating sentence:", error);
					return new Response(JSON.stringify({ error: "Internal server error" }), { status: 500, headers: apiHeaders });
				}
			}

			return new Response(JSON.stringify({ error: 'API Not Found' }), { status: 404, headers: apiHeaders });
		}

		// --- STATIC ASSET SERVING ---
		return env.ASSETS.fetch(request);
	},
};
