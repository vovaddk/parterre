const SAFE = ['GET', 'HEAD', 'OPTIONS'];

/**
 * True when another site may have made the visitor's browser send this request.
 *
 * Astro has a check of its own, but it compares with the address that the server
 * sees. Behind a proxy that ends TLS this is http, so every form from a browser
 * without Sec-Fetch-Site would be refused. This one compares with SITE_URL.
 */
export function fromAnotherSite(request: Request, siteOrigin: string): boolean {
  if (SAFE.includes(request.method)) return false;
  const site = request.headers.get('sec-fetch-site');
  if (site) return site !== 'same-origin' && site !== 'none';
  const origin = request.headers.get('origin');
  // Without either header it is not a browser: the bank's webhook, for example.
  return origin !== null && origin !== siteOrigin;
}
