import { createPublicKey, verify as verifySig, type JsonWebKey } from 'node:crypto';

// Cloudflare Access: requests that came through brain.chia.so carry a JWT signed by the team
// (header Cf-Access-Jwt-Assertion, also the CF_Authorization cookie). Checking it is the only way
// to tell them apart from requests made straight on the LAN (brain.local / :3333 / :3033), which
// have no auth at all. Used for the task board's actions, which drive Claude Code on the Mac.
// Not secrets: the team domain and the app's audience tag (both visible in Access's login redirect).

export const CF_TEAM_DOMAIN = process.env.CF_ACCESS_TEAM_DOMAIN || 'coldbrain.cloudflareaccess.com';
export const CF_ACCESS_AUD = process.env.CF_ACCESS_AUD || 'b6adfd5db3361a3dc58e3981e9dab6001a193d28ab622ed0024d23c6fca6b3f0';

export interface AccessIdentity { email: string | null; sub: string | null; exp: number }
export type AccessResult = { ok: true; identity: AccessIdentity } | { ok: false; reason: string };

export interface AccessConfig {
  teamDomain: string;
  aud: string;
  /** JWKS fetcher (tests inject one). */
  fetchKeys: () => Promise<JsonWebKey[]>;
  now?: () => number;
}

const LEEWAY_S = 60;

function b64url(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/** Keys cached for an hour; an unknown kid refetches at most once a minute. */
export function cachedKeys(fetchKeys: () => Promise<JsonWebKey[]>): (kid: string) => Promise<JsonWebKey | undefined> {
  let keys: JsonWebKey[] = [];
  let at = 0;
  return async (kid) => {
    const find = () => keys.find((k) => (k as { kid?: string }).kid === kid);
    const age = Date.now() - at;
    if (!at || age > 3600_000 || (!find() && age > 60_000)) {
      try {
        keys = await fetchKeys();
        at = Date.now();
      } catch (err) {
        if (!keys.length) throw err;
      }
    }
    return find();
  };
}

export function teamKeysFetcher(teamDomain: string): () => Promise<JsonWebKey[]> {
  return async () => {
    const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) throw new Error(`certs ${res.status}`);
    const body = (await res.json()) as { keys?: JsonWebKey[] };
    if (!Array.isArray(body.keys) || !body.keys.length) throw new Error('no keys');
    return body.keys;
  };
}

/** Verifies an Access JWT: RS256 signature by the team's keys, issuer, audience, expiry. */
export function accessVerifier(cfg: AccessConfig): (token: string | null | undefined) => Promise<AccessResult> {
  const keyFor = cachedKeys(cfg.fetchKeys);
  const iss = `https://${cfg.teamDomain}`;
  return async (token) => {
    if (!token) return { ok: false, reason: 'no Cloudflare Access token' };
    const parts = token.split('.');
    if (parts.length !== 3) return { ok: false, reason: 'malformed token' };
    let header: { alg?: string; kid?: string };
    let payload: { iss?: string; aud?: string | string[]; exp?: number; nbf?: number; iat?: number; email?: string; sub?: string; type?: string };
    try {
      header = JSON.parse(b64url(parts[0]).toString('utf8'));
      payload = JSON.parse(b64url(parts[1]).toString('utf8'));
    } catch {
      return { ok: false, reason: 'malformed token' };
    }
    if (header.alg !== 'RS256' || !header.kid) return { ok: false, reason: 'unexpected algorithm' };
    let jwk: JsonWebKey | undefined;
    try {
      jwk = await keyFor(header.kid);
    } catch {
      return { ok: false, reason: 'could not load the Access keys' };
    }
    if (!jwk) return { ok: false, reason: 'unknown signing key' };
    let good = false;
    try {
      good = verifySig('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: jwk, format: 'jwk' }), b64url(parts[2]));
    } catch {
      good = false;
    }
    if (!good) return { ok: false, reason: 'bad signature' };
    if (payload.iss !== iss) return { ok: false, reason: 'wrong issuer' };
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(cfg.aud)) return { ok: false, reason: 'wrong audience' };
    if (payload.type && payload.type !== 'app') return { ok: false, reason: 'not an app token' };
    const now = Math.floor((cfg.now ? cfg.now() : Date.now()) / 1000);
    if (typeof payload.exp !== 'number' || payload.exp + LEEWAY_S < now) return { ok: false, reason: 'token expired' };
    if (typeof payload.nbf === 'number' && payload.nbf - LEEWAY_S > now) return { ok: false, reason: 'token not valid yet' };
    return { ok: true, identity: { email: payload.email ?? null, sub: payload.sub ?? null, exp: payload.exp } };
  };
}

/** The token from the header Access adds, or its cookie. */
export function accessToken(headers: { get(name: string): string | null | undefined }): string | null {
  const h = headers.get('cf-access-jwt-assertion');
  if (h) return h.trim();
  const cookie = headers.get('cookie') ?? '';
  const m = cookie.match(/(?:^|;\s*)CF_Authorization=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

let defaultVerifier: ((t: string | null | undefined) => Promise<AccessResult>) | null = null;
export function verifyAccess(token: string | null | undefined): Promise<AccessResult> {
  defaultVerifier ??= accessVerifier({ teamDomain: CF_TEAM_DOMAIN, aud: CF_ACCESS_AUD, fetchKeys: teamKeysFetcher(CF_TEAM_DOMAIN) });
  return defaultVerifier(token);
}

/** The dashboard's public origin(s): actions are accepted only from pages served there. */
export const ACTION_ORIGINS = (process.env.BOARD_ALLOWED_ORIGINS || 'https://brain.chia.so').split(',').map((s) => s.trim()).filter(Boolean);

interface GuardContext {
  req: { raw: { headers: Headers }; header(name: string): string | undefined };
  json(body: unknown, status?: number): Response;
}

/**
 * For dashboard actions that do things (board actions, run retries): a valid Access JWT, an
 * Origin from `origins`, no cross-site Sec-Fetch-Site, and a JSON body. Returns the caller's
 * email, or the refusal response (401 / 403 / 415).
 */
export function accessGuard(opts: { verify?: (token: string | null | undefined) => Promise<AccessResult>; origins?: string[] } = {}) {
  const verify = opts.verify ?? verifyAccess;
  const origins = opts.origins ?? ACTION_ORIGINS;
  return async (c: GuardContext): Promise<{ email: string | null } | Response> => {
    const auth = await verify(accessToken(c.req.raw.headers));
    if (!auth.ok) return c.json({ error: `actions need Cloudflare Access (brain.chia.so): ${auth.reason}` }, 401);
    const origin = c.req.header('origin');
    if (!origin || !origins.includes(origin)) return c.json({ error: 'cross-origin request refused' }, 403);
    const site = c.req.header('sec-fetch-site');
    if (site && site !== 'same-origin') return c.json({ error: 'cross-site request refused' }, 403);
    if (!/^application\/json\b/i.test(c.req.header('content-type') ?? '')) return c.json({ error: 'JSON body required' }, 415);
    return { email: auth.identity.email };
  };
}
