import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config, isKnownWorkspace } from './config.js';
import { collections, getDb } from './db.js';
import { getRedis } from './redis.js';
import type { SessionRecord, WorkspaceMembership } from './types.js';

const SESSION_COOKIE = 'sb_session';
const TX_COOKIE = 'sb_oidc_tx';
const SESSION_TTL_SEC = 86400;
const TX_TTL_SEC = 600;

interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint: string;
  jwks_uri: string;
}

interface JwkKey extends crypto.JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

let cachedDiscovery: { data: OidcDiscovery; fetchedAt: number } | null = null;
let cachedJwks: { keys: JwkKey[]; fetchedAt: number } | null = null;

function signValue(value: string): string {
  const sig = crypto.createHmac('sha256', config.sessionSecret).update(value).digest('base64url');
  return `${value}.${sig}`;
}

function verifySignedValue(signed: string | undefined): string | null {
  if (!signed) return null;
  const dot = signed.lastIndexOf('.');
  if (dot <= 0) return null;
  const value = signed.slice(0, dot);
  const sig = signed.slice(dot + 1);
  const expected = crypto.createHmac('sha256', config.sessionSecret).update(value).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return value;
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[name] = decodeURIComponent(val);
    } catch {
      out[name] = val;
    }
  }
  return out;
}

async function getDiscovery(): Promise<OidcDiscovery> {
  if (cachedDiscovery && Date.now() - cachedDiscovery.fetchedAt < 300_000) {
    return cachedDiscovery.data;
  }
  const url = `${config.oidc.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`OIDC discovery failed: ${res.status}`);
  const data = (await res.json()) as OidcDiscovery;
  cachedDiscovery = { data, fetchedAt: Date.now() };
  return data;
}

async function getJwks(jwksUri: string, forceRefresh = false): Promise<JwkKey[]> {
  if (!forceRefresh && cachedJwks && Date.now() - cachedJwks.fetchedAt < 300_000) {
    return cachedJwks.keys;
  }
  const res = await fetch(jwksUri, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
  const data = (await res.json()) as { keys: JwkKey[] };
  cachedJwks = { keys: data.keys || [], fetchedAt: Date.now() };
  return cachedJwks.keys;
}

async function verifyIdToken(
  idToken: string,
  discovery: OidcDiscovery,
  expectedNonce: string,
): Promise<{ sub: string; name: string; email: string; workspaces: WorkspaceMembership[] }> {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Malformed id_token JWT');
  const [headB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(Buffer.from(headB64, 'base64url').toString('utf8')) as { alg?: string; kid?: string };
  const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<string, unknown>;

  if (header.alg !== 'RS256') throw new Error(`Unsupported JWT alg: ${header.alg}`);

  let keys = await getJwks(discovery.jwks_uri, false);
  let jwk = keys.find((k) => !header.kid || k.kid === header.kid);
  if (!jwk) {
    keys = await getJwks(discovery.jwks_uri, true);
    jwk = keys.find((k) => !header.kid || k.kid === header.kid);
  }
  if (!jwk) throw new Error('Matching JWK not found');

  const keyObj = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const verified = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${headB64}.${payloadB64}`),
    keyObj,
    Buffer.from(sigB64, 'base64url'),
  );
  if (!verified) throw new Error('Invalid id_token signature');

  const now = Math.floor(Date.now() / 1000);
  if (payload.iss !== discovery.issuer) throw new Error('Invalid id_token issuer');
  if (payload.aud !== config.oidc.clientId) throw new Error('Invalid id_token audience');
  if (typeof payload.exp !== 'number' || payload.exp <= now - 30) throw new Error('Expired id_token');
  if (payload.nonce !== expectedNonce) throw new Error('Invalid id_token nonce');
  if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('Missing sub claim');

  const rawWs = Array.isArray(payload.workspaces) ? payload.workspaces : [];
  const workspaces: WorkspaceMembership[] = rawWs
    .filter((w): w is { id: string; role: string } => typeof w === 'object' && w !== null && typeof (w as { id?: unknown }).id === 'string')
    .map((w) => ({
      id: w.id,
      role: w.role === 'admin' ? 'admin' : 'agent',
    }));

  return {
    sub: payload.sub,
    name: typeof payload.name === 'string' ? payload.name : payload.sub,
    email: typeof payload.email === 'string' ? payload.email : '',
    workspaces,
  };
}

export async function getSessionFromCookieHeader(cookieHeader: string | undefined): Promise<SessionRecord | null> {
  const cookies = parseCookies(cookieHeader);
  const sid = verifySignedValue(cookies[SESSION_COOKIE]);
  if (!sid) return null;

  const redis = getRedis();
  const raw = await redis.get(`session:${sid}`);
  if (!raw) return null;
  try {
    const rec = JSON.parse(raw) as SessionRecord;
    if (rec.expiresAt < Date.now()) {
      await redis.del(`session:${sid}`);
      return null;
    }
    return rec;
  } catch {
    return null;
  }
}

export interface AuthenticatedRequest extends Request {
  user?: SessionRecord;
  workspaceRole?: 'admin' | 'agent';
}

export async function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const session = await getSessionFromCookieHeader(req.headers.cookie);
    if (!session) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    req.user = session;
    next();
  } catch (err) {
    next(err);
  }
}

export function resolveWorkspaceParam(req: Request): string {
  const q = typeof req.query.workspace === 'string' ? req.query.workspace : '';
  const p = typeof req.params.workspace === 'string' ? req.params.workspace : '';
  const b = req.body && typeof req.body.workspace === 'string' ? req.body.workspace : '';
  return q || p || b;
}

export function requireWorkspaceMember(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  const workspace = resolveWorkspaceParam(req);
  if (!workspace || !isKnownWorkspace(workspace)) {
    res.status(400).json({ error: 'invalid_workspace' });
    return;
  }
  const membership = req.user.workspaces.find((w) => w.id === workspace);
  if (!membership) {
    res.status(403).json({ error: 'forbidden_workspace' });
    return;
  }
  req.workspaceRole = membership.role;
  next();
}

export function requireWorkspaceAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  requireWorkspaceMember(req, res, () => {
    if (req.workspaceRole !== 'admin') {
      res.status(403).json({ error: 'admin_required' });
      return;
    }
    next();
  });
}

function safeReturnTo(req: Request): string {
  const requested = typeof req.query.return_to === 'string' ? req.query.return_to : '';
  if (requested.startsWith('/') && !requested.startsWith('//')) {
    return requested;
  }
  if (requested && requested.startsWith(config.webOrigin)) {
    return requested;
  }
  const referer = req.headers.referer || '';
  if (referer.startsWith(config.webOrigin)) {
    return config.webOrigin;
  }
  return '/';
}

export async function handleLogin(req: Request, res: Response): Promise<void> {
  try {
    const discovery = await getDiscovery();
    const state = crypto.randomBytes(24).toString('hex');
    const nonce = crypto.randomBytes(24).toString('hex');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    const returnTo = safeReturnTo(req);

    const redis = getRedis();
    await redis.set(
      `oidc:tx:${state}`,
      JSON.stringify({ codeVerifier, nonce, returnTo, createdAt: Date.now() }),
      'EX',
      TX_TTL_SEC,
    );

    res.cookie(TX_COOKIE, signValue(state), {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: TX_TTL_SEC * 1000,
    });

    const authUrl = new URL(discovery.authorization_endpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', config.oidc.clientId);
    authUrl.searchParams.set('redirect_uri', config.oidc.redirectUri);
    authUrl.searchParams.set('scope', 'openid profile email');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('nonce', nonce);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    res.redirect(302, authUrl.toString());
  } catch (err) {
    console.error('[auth] login error:', err);
    res.status(502).json({ error: 'oidc_unavailable' });
  }
}

export async function handleCallback(req: Request, res: Response): Promise<void> {
  try {
    if (req.query.error) {
      res.status(400).json({ error: String(req.query.error) });
      return;
    }

    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (!code || !state) {
      res.status(400).json({ error: 'missing_code_or_state' });
      return;
    }

    const cookies = parseCookies(req.headers.cookie);
    const cookieState = verifySignedValue(cookies[TX_COOKIE]);
    if (!cookieState || cookieState !== state) {
      res.status(400).json({ error: 'invalid_oidc_state_cookie' });
      return;
    }

    const redis = getRedis();
    const txKey = `oidc:tx:${state}`;
    const rawTx = await redis.get(txKey);
    await redis.del(txKey);
    res.clearCookie(TX_COOKIE, { path: '/' });

    if (!rawTx) {
      res.status(400).json({ error: 'expired_or_unknown_state' });
      return;
    }

    const tx = JSON.parse(rawTx) as { codeVerifier: string; nonce: string; returnTo: string };
    const discovery = await getDiscovery();

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: config.oidc.redirectUri,
      client_id: config.oidc.clientId,
      client_secret: config.oidc.clientSecret,
      code_verifier: tx.codeVerifier,
    });

    const tokenRes = await fetch(discovery.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(5000),
    });

    if (!tokenRes.ok) {
      const errBody = await tokenRes.text().catch(() => '');
      console.error('[auth] token exchange failed:', tokenRes.status, errBody);
      res.status(401).json({ error: 'token_exchange_failed' });
      return;
    }

    const tokenJson = (await tokenRes.json()) as { id_token?: string; access_token?: string };
    if (!tokenJson.id_token) {
      res.status(401).json({ error: 'missing_id_token' });
      return;
    }

    const user = await verifyIdToken(tokenJson.id_token, discovery, tx.nonce);

    const db = await getDb();
    await collections(db).users.updateOne(
      { _id: user.sub },
      { $set: { name: user.name, email: user.email, workspaces: user.workspaces, updatedAt: new Date() } },
      { upsert: true },
    );

    const sid = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    const session: SessionRecord = {
      sid,
      sub: user.sub,
      name: user.name,
      email: user.email,
      workspaces: user.workspaces,
      createdAt: now,
      expiresAt: now + SESSION_TTL_SEC * 1000,
    };

    await redis.set(`session:${sid}`, JSON.stringify(session), 'EX', SESSION_TTL_SEC);

    res.cookie(SESSION_COOKIE, signValue(sid), {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: SESSION_TTL_SEC * 1000,
    });

    res.redirect(302, tx.returnTo || '/');
  } catch (err) {
    console.error('[auth] callback error:', err);
    res.status(401).json({ error: 'authentication_failed' });
  }
}

export async function handleLogout(req: Request, res: Response): Promise<void> {
  const cookies = parseCookies(req.headers.cookie);
  const sid = verifySignedValue(cookies[SESSION_COOKIE]);
  if (sid) {
    await getRedis().del(`session:${sid}`).catch(() => {});
  }
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  if (req.method === 'GET') {
    res.redirect(302, '/');
    return;
  }
  res.json({ ok: true });
}

export function handleMe(req: AuthenticatedRequest, res: Response): void {
  if (!req.user) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  res.json({
    sub: req.user.sub,
    name: req.user.name,
    email: req.user.email,
    workspaces: req.user.workspaces,
  });
}
