// Web Push sending from the Worker.
// Payload-less push: we send a VAPID-signed empty push; the service worker shows a
// generic "Carnival needs you" notification and opens the app. This avoids RFC 8291
// payload encryption and leaks no message content to push services.
import { b64url, b64urlDecode } from './util';
import type { Env } from './hub';

export async function vapidJwt(env: Env, audience: string): Promise<string> {
  const pub = b64urlDecode(env.VAPID_PUBLIC_KEY!); // 65-byte uncompressed P-256 point
  if (pub.length !== 65 || pub[0] !== 0x04) throw new Error('VAPID_PUBLIC_KEY must be a base64url uncompressed P-256 point');
  const jwk: JsonWebKey = {
    kty: 'EC', crv: 'P-256',
    x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33, 65)),
    d: env.VAPID_PRIVATE_KEY!,
  };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const header = b64url(new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64url(new TextEncoder().encode(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: env.VAPID_SUBJECT || 'mailto:owner@example.com',
  })));
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(`${header}.${payload}`),
  );
  return `${header}.${payload}.${b64url(new Uint8Array(signature))}`;
}

/** Notify all owner push subscriptions. No-op (returns 0) when VAPID keys are not configured. */
export async function sendOwnerPush(env: Env): Promise<number> {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return 0;
  const { results } = await env.DB.prepare('SELECT id, endpoint FROM push_subscriptions').all<any>();
  let sent = 0;
  for (const sub of results) {
    try {
      const audience = new URL(sub.endpoint).origin;
      const jwt = await vapidJwt(env, audience);
      const res = await fetch(sub.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`,
          TTL: '86400',
          Urgency: 'high',
          'Content-Length': '0',
        },
      });
      if (res.status === 404 || res.status === 410) {
        await env.DB.prepare('DELETE FROM push_subscriptions WHERE id = ?').bind(sub.id).run();
      } else if (res.ok || res.status === 201) {
        sent += 1;
      }
    } catch {
      // Push is best-effort; never fail the request that triggered it.
    }
  }
  return sent;
}
