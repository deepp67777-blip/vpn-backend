/**
 * Cloudflare Worker — Arion VPN API Mirror
 * ==========================================
 * 
 * PURPOSE: Acts as a CDN proxy/mirror for the Arion VPN backend API.
 * This makes the API reachable even when the primary backend domain
 * (vpn-backend-6ls8.onrender.com) is blocked by firewalls/DPI.
 *
 * Traffic to this Worker looks like normal HTTPS to Cloudflare — nearly
 * impossible to block without blocking all of Cloudflare (which would break
 * millions of websites).
 * 
 * DEPLOYMENT:
 *   1. Sign up at https://dash.cloudflare.com
 *   2. Go to Workers & Pages → Create Worker
 *   3. Paste this code
 *   4. Deploy
 *   5. Update MIRROR_HOSTS in your Flutter app's resilient_api_client.dart
 *      with your worker's URL (e.g., arion-mirror.your-subdomain.workers.dev)
 * 
 * FREE TIER: 100,000 requests/day — more than enough for a VPN app.
 *
 * DO NOT deploy automatically — this is a reference file.
 */

const BACKEND_ORIGIN = 'https://vpn-backend-6ls8.onrender.com';

export default {
  async fetch(request) {
    const url = new URL(request.url);

    // Only proxy /api/ paths
    if (!url.pathname.startsWith('/api/')) {
      return new Response('OK', { status: 200 });
    }

    // Build the proxied URL
    const targetUrl = `${BACKEND_ORIGIN}${url.pathname}${url.search}`;

    // Forward all headers except Host (Cloudflare sets it correctly)
    const headers = new Headers(request.headers);
    headers.delete('host');

    try {
      const response = await fetch(targetUrl, {
        method: request.method,
        headers,
        body: request.method !== 'GET' && request.method !== 'HEAD'
          ? request.body
          : undefined,
      });

      // Return the response with CORS headers for mobile clients
      const responseHeaders = new Headers(response.headers);
      responseHeaders.set('Access-Control-Allow-Origin', '*');
      responseHeaders.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      responseHeaders.set('Access-Control-Allow-Headers',
        'Content-Type, X-API-Key, X-App-Version, X-App-Platform, X-Install-ID');

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
      });
    } catch (err) {
      return new Response(
        JSON.stringify({ success: false, error: 'Mirror upstream unreachable' }),
        {
          status: 502,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
        },
      );
    }
  },
};
