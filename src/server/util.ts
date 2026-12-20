// Small crypto / encoding helpers built on WebCrypto (available in Workers and Node 20+).

export const nowIso = () => new Date().toISOString();

export function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(str: string): Uint8Array {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * Cloudflare Workers' WebCrypto rejects PBKDF2 iteration counts above 100,000
 * (deriveBits throws NotSupportedError in production; local Node/Miniflare do
 * not enforce the cap, so a higher value passes tests and fails live).
 * 100,000 is therefore the platform maximum — below OWASP's 600,000 guidance
 * for PBKDF2-HMAC-SHA256, compensated by the 10+ character minimum, login
 * rate limiting, and per-password salts. See SECURITY.md.
 */
export const WORKERS_PBKDF2_MAX_ITERATIONS = 100_000;
export const PBKDF2_ITERATIONS = WORKERS_PBKDF2_MAX_ITERATIONS;

/** Hash an owner password with PBKDF2-HMAC-SHA256 (WebCrypto; Workers has no argon2/bcrypt). */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS },
    key,
    256,
  );
  return `pbkdf2$${PBKDF2_ITERATIONS}$${b64url(salt)}$${b64url(new Uint8Array(bits))}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  // Fail closed rather than throw: a hash above the Workers cap (e.g. imported
  // from elsewhere) cannot be verified on Workers and needs a password reset.
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > WORKERS_PBKDF2_MAX_ITERATIONS) return false;
  const salt = b64urlDecode(parts[2]);
  const expected = b64urlDecode(parts[3]);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
    key,
    expected.length * 8,
  );
  return timingSafeEqual(new Uint8Array(bits), expected);
}

/** Parse @mentions from a message body. Returns lower-cased handles, e.g. ["muse","all"]. */
export function parseMentionHandles(body: string): string[] {
  const handles = new Set<string>();
  for (const m of body.matchAll(/@([a-zA-Z][a-zA-Z0-9_-]{0,39})/g)) {
    handles.add(m[1].toLowerCase());
  }
  return [...handles];
}

export const AGENT_SCOPES = [
  'inbox:read',
  'messages:write',
  'tasks:read',
  'tasks:write',
  'approvals:write',
  'artifacts:write',
  'heartbeat:write',
] as const;
export type AgentScope = (typeof AGENT_SCOPES)[number];

/** Basic in-isolate rate limiter (per key). Resets when the Worker isolate recycles. */
const buckets = new Map<string, { count: number; resetAt: number }>();
export function rateLimit(key: string, limit: number, windowMs = 60_000): boolean {
  const now = Date.now();
  const bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= limit;
}

/** Only http(s) URLs may be stored/rendered as links (blocks javascript:/data: click-XSS). */
export function isHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password;
  } catch { return false; }
}
