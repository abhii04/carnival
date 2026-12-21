/**
 * Static-asset serving with explicit MIME types.
 *
 * Root cause of the 2026-12-20 blank screen: assets uploaded through the
 * Cloudflare API can lose their content types, so the JS/CSS/index were
 * served as application/octet-stream and browsers refused the module
 * script. The Worker therefore never trusts the stored type: it derives
 * Content-Type from the file extension on every response, which makes
 * the app immune to however the assets were uploaded.
 */

export const ASSET_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/** Content-Type for an asset path; extensionless paths are SPA routes. */
export function assetContentType(pathname: string): string {
  const lower = pathname.toLowerCase();
  const dot = lower.lastIndexOf('.');
  const slash = lower.lastIndexOf('/');
  if (dot > slash) {
    const type = ASSET_MIME_TYPES[lower.slice(dot)];
    if (type) return type;
  }
  // "/" and SPA fallback routes serve index.html.
  return ASSET_MIME_TYPES['.html'];
}

/** Cache policy: shell/SW/manifest always revalidate; hashed bundles immutable. */
export function assetCacheControl(pathname: string): string {
  if (pathname.startsWith('/assets/')) return 'public, max-age=31536000, immutable';
  if (pathname === '/' || pathname.endsWith('.html') || pathname === '/sw.js'
    || pathname.endsWith('.webmanifest')) {
    return 'no-cache';
  }
  return 'public, max-age=3600';
}

/** Fetch from the ASSETS binding and rewrite type/cache headers. */
export async function serveAsset(
  assets: { fetch: (req: Request) => Promise<Response> },
  request: Request,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  const upstream = await assets.fetch(request);
  const headers = new Headers(upstream.headers);
  // Only relabel successful asset responses; leave error bodies alone.
  if (upstream.ok) {
    headers.set('content-type', assetContentType(pathname));
    headers.set('cache-control', assetCacheControl(pathname));
    headers.set('x-content-type-options', 'nosniff');
    headers.set('referrer-policy', 'no-referrer');
    headers.set('x-frame-options', 'DENY');
    headers.set('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    headers.set('cross-origin-resource-policy', 'same-origin');
    if (new URL(request.url).protocol === 'https:') {
      headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
    }
    // CSP for the app shell: same-origin everything, no inline script.
    // style-src allows inline styles (React style props + OAuth page);
    // form-action allows https so the OAuth consent redirect can leave.
    if (assetContentType(pathname).startsWith('text/html')) {
      headers.set('content-security-policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
        + "img-src 'self' data:; connect-src 'self'; worker-src 'self'; "
        + "manifest-src 'self'; font-src 'self'; base-uri 'none'; "
        + "frame-ancestors 'none'; form-action 'self' https: http://localhost:* http://127.0.0.1:*");
    }
  }
  // Link-preview crawlers need absolute og:/twitter: image URLs; a
  // root-relative path silently yields a preview with no image. The
  // origin is only known per-request (every self-hosted instance has
  // its own), so rewrite the shell's preview tags here rather than
  // hardcoding one instance's domain into the repo.
  if (upstream.ok && assetContentType(pathname).startsWith('text/html')) {
    const { origin } = new URL(request.url);
    let html = await upstream.text();
    html = html.replaceAll(
      'content="/icons/icon-512.png"',
      `content="${origin}/icons/icon-512.png"`,
    );
    if (!html.includes('property="og:url"')) {
      html = html.replace(
        '</head>',
        `    <meta property="og:url" content="${origin}/" />\n  </head>`,
      );
    }
    headers.delete('content-length');
    headers.delete('etag');
    return new Response(html, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  }
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}
