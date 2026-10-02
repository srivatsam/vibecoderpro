import { randomBytes, timingSafeEqual } from 'node:crypto';

// A token belongs to one server launch. Only the studio origin may bootstrap it.
export function createAccess({ host, port, token = randomBytes(32).toString('hex') }) {
  const hosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
  if (!['0.0.0.0', '::', '::0'].includes(host)) hosts.add(host.includes(':') ? `[${host}]` : host);
  function validHost(req) {
    try {
      const url = new URL(`http://${req.headers.host}`);
      return url.host === req.headers.host && hosts.has(url.hostname) && Number(url.port || 80) === port && !url.username && !url.password;
    } catch { return false; }
  }
  function validOrigin(req) {
    if (!req.headers.origin) return true; // CLI clients still need the token.
    return req.headers.origin === `http://${req.headers.host}`;
  }
  function authenticated(req) {
    const bearer = String(req.headers.authorization || '').replace(/^Bearer /, '');
    const protocols = String(req.headers['sec-websocket-protocol'] || '').split(',').map(s => s.trim());
    const supplied = bearer || (protocols[0] === 'harness' ? protocols[1] : '');
    const actual = Buffer.from(supplied || '');
    const expected = Buffer.from(token);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }
  function allowed(req) {
    return validHost(req) && validOrigin(req) && authenticated(req);
  }
  function middleware(req, res, next) {
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!validHost(req) || !validOrigin(req)) return res.status(403).json({ error: 'Untrusted request origin.' });
    const route = req.path.toLowerCase();
    if (route === '/api/auth') {
      if (req.method !== 'GET' || (req.headers['sec-fetch-site'] !== 'same-origin' && !authenticated(req))) {
        return res.status(403).json({ error: 'Open VibeCoderPro to connect.' });
      }
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ token });
    }
    if (route.startsWith('/api/') && !route.startsWith('/api/preview/') &&
        !['/api/health', '/api/version'].includes(route) && !authenticated(req)) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    next();
  }
  return { middleware, allowed };
}
