/**
 * Hamza Labs Auth OpenID Connect Relying Party for Mithqal.
 *
 * - Discovery from `{OIDC_ISSUER}/.well-known/openid-configuration` (cached 5 min).
 * - Authorization Code flow with PKCE (S256), state, nonce, and browser-binding cookie.
 * - ID token verification via Web Crypto (ES256 / RS256 only; never `none` or HS256).
 * - Identity is strictly `(iss, sub)` — never trusts email.
 * - Fail-closed allowlist: only subjects listed in `ALLOWED_OIDC_SUBS` can sign in;
 *   new accounts get no access by themselves.
 */

import { and, eq, gt, lt } from 'drizzle-orm'
import type { DrizzleD1Database } from 'drizzle-orm/d1'
import type * as schema from '../db/schema'
import { oidcRequests, oidcSessions } from '../db/schema'

type DB = DrizzleD1Database<typeof schema>

export interface OidcEnv {
  OIDC_ISSUER?: string
  OIDC_CLIENT_ID?: string
  OIDC_CLIENT_SECRET?: string
  APP_ORIGIN?: string
  API_ORIGIN?: string
  ALLOWED_OIDC_SUBS?: string
  DEFAULT_ORG_ID?: string
}

export interface OidcConfig {
  issuer: string
  clientId: string
  clientSecret: string
  appOrigin: string
  apiOrigin: string
  allowedSubs: Set<string>
  defaultOrgId: string
}

export interface OidcProvider {
  authorization: string
  token: string
  jwks: string
  authMethods: string[] | null
}

export interface MithqalSession {
  sub: string
  issuer: string
  orgId: string
  createdAt: number
}

export class OidcError extends Error {}

const MINUTES_5 = 300_000
const TEN_MINUTES_MS = 600_000
const TEN_MINUTES_S = 600
const SESSION_TTL_MS = 24 * 60 * 60 * 1000
const SESSION_TTL_S = 24 * 60 * 60
const SKEW_MS = 60_000
const MAX_TOKEN_AGE_MS = 600_000
const MAX_RESPONSE_BYTES = 64 * 1024
const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/

const discovered = new Map<string, { until: number; provider: OidcProvider }>()
const keySets = new Map<string, { until: number; keys: JsonWebKey[] }>()

export function resetOidcCachesForTests(): void {
  discovered.clear()
  keySets.clear()
}

export function base64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  return base64url(buf)
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  return base64url(new Uint8Array(digest))
}

export function equalInConstantTime(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function checkOriginUrl(raw: string | undefined, label: string): string {
  if (!raw?.trim()) throw new OidcError(`${label} is not configured`)
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    throw new OidcError(`${label} is not a valid URL`)
  }
  const local = u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')
  if ((u.protocol !== 'https:' && !local) || u.username || u.password || u.hash || u.search) {
    throw new OidcError(`${label} must be an https origin (or local http)`)
  }
  return u.origin
}

export function loadOidcConfig(env: OidcEnv): OidcConfig {
  const issuer = checkOriginUrl(env.OIDC_ISSUER, 'OIDC_ISSUER')
  const clientId = env.OIDC_CLIENT_ID?.trim() ?? ''
  if (!/^[\x21-\x7e]{1,255}$/.test(clientId)) throw new OidcError('OIDC_CLIENT_ID is missing or invalid')
  const appOrigin = checkOriginUrl(env.APP_ORIGIN, 'APP_ORIGIN')
  const apiOrigin = checkOriginUrl(env.API_ORIGIN, 'API_ORIGIN')
  const allowedSubs = new Set(
    (env.ALLOWED_OIDC_SUBS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  const clientSecret = env.OIDC_CLIENT_SECRET?.trim() ?? ''
  if (!clientSecret) throw new OidcError('OIDC_CLIENT_SECRET is required for confidential client')
  const defaultOrgId = env.DEFAULT_ORG_ID?.trim() || ''
  return {
    issuer,
    clientId,
    clientSecret,
    appOrigin,
    apiOrigin,
    allowedSubs,
    defaultOrgId,
  }
}

export const oidcBrowserCookieName = (apiOrigin: string) =>
  apiOrigin.startsWith('https:') ? '__Host-mithqal-oidc' : 'mithqal-oidc-local'

export const sessionCookieName = (apiOrigin: string) =>
  apiOrigin.startsWith('https:') ? '__Host-mithqal-session' : 'mithqal-session-local'

export function buildCookie(name: string, value: string, maxAge: number, secure: boolean): string {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
}

export function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim()
  }
  return null
}

async function readJsonBounded(res: Response): Promise<Record<string, unknown>> {
  const cl = Number(res.headers.get('Content-Length') ?? '0')
  if (cl > MAX_RESPONSE_BYTES) throw new OidcError('provider response too large')
  const text = await res.text()
  if (text.length > MAX_RESPONSE_BYTES) throw new OidcError('provider response too large')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new OidcError('provider response is not JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OidcError('provider response is not an object')
  }
  return parsed as Record<string, unknown>
}

function checkEndpoint(issuer: string, value: unknown): string {
  if (typeof value !== 'string') throw new OidcError('missing endpoint')
  let u: URL
  try {
    u = new URL(value)
  } catch {
    throw new OidcError('invalid endpoint')
  }
  const local =
    new URL(issuer).protocol === 'http:' &&
    u.protocol === 'http:' &&
    (u.hostname === 'localhost' || u.hostname === '127.0.0.1')
  if ((u.protocol !== 'https:' && !local) || u.username || u.password || u.hash) {
    throw new OidcError('unsafe endpoint')
  }
  return u.href
}

export async function discoverProvider(config: OidcConfig, now = Date.now()): Promise<OidcProvider> {
  const hit = discovered.get(config.issuer)
  if (hit && hit.until > now) return hit.provider
  const res = await fetch(`${config.issuer}/.well-known/openid-configuration`, {
    headers: { Accept: 'application/json' },
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  })
  if (res.status !== 200) throw new OidcError('OIDC discovery failed')
  const body = await readJsonBounded(res)
  if (body.issuer !== config.issuer) throw new OidcError('OIDC issuer mismatch')
  const methods = body.token_endpoint_auth_methods_supported
  const provider: OidcProvider = {
    authorization: checkEndpoint(config.issuer, body.authorization_endpoint),
    token: checkEndpoint(config.issuer, body.token_endpoint),
    jwks: checkEndpoint(config.issuer, body.jwks_uri),
    authMethods: Array.isArray(methods) ? methods.filter((m): m is string => typeof m === 'string') : null,
  }
  discovered.set(config.issuer, { until: now + MINUTES_5, provider })
  return provider
}

async function fetchJwks(provider: OidcProvider, fresh: boolean, now: number): Promise<JsonWebKey[]> {
  const hit = keySets.get(provider.jwks)
  if (hit && hit.until > now && !fresh) return hit.keys
  const res = await fetch(provider.jwks, {
    headers: { Accept: 'application/json' },
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  })
  if (res.status !== 200) throw new OidcError('JWKS fetch failed')
  const body = await readJsonBounded(res)
  if (!Array.isArray(body.keys)) throw new OidcError('JWKS missing keys')
  const keys = body.keys.filter((k): k is JsonWebKey => Boolean(k && typeof k === 'object'))
  keySets.set(provider.jwks, { until: now + MINUTES_5, keys })
  return keys
}

function decodeBase64Url(part: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(part)) throw new OidcError('malformed token')
  const padded = part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4)
  const bin = atob(padded)
  const out = new Uint8Array(new ArrayBuffer(bin.length))
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function decodeJwtJson(part: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decodeBase64Url(part)))
  } catch {
    throw new OidcError('malformed token JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new OidcError('malformed token object')
  return parsed as Record<string, unknown>
}

const ALGS = {
  ES256: { kty: 'EC', import: { name: 'ECDSA', namedCurve: 'P-256' }, verify: { name: 'ECDSA', hash: 'SHA-256' } },
  RS256: { kty: 'RSA', import: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, verify: { name: 'RSASSA-PKCS1-v1_5' } },
} as const

function pickJwk(keys: JsonWebKey[], alg: keyof typeof ALGS, kid: unknown): JsonWebKey | undefined {
  const usable = keys.filter(
    (k) =>
      k.kty === ALGS[alg].kty &&
      (k.use === undefined || k.use === 'sig') &&
      (k.alg === undefined || k.alg === alg) &&
      (alg !== 'ES256' || k.crv === 'P-256'),
  )
  if (typeof kid === 'string') return usable.find((k) => (k as { kid?: unknown }).kid === kid)
  return usable.length === 1 ? usable[0] : undefined
}

async function importJwk(alg: keyof typeof ALGS, jwk: JsonWebKey): Promise<CryptoKey> {
  const str = (v: unknown): string => {
    if (typeof v !== 'string') throw new OidcError('bad JWK')
    return v
  }
  if (alg === 'RS256' && decodeBase64Url(str(jwk.n)).length < 256) throw new OidcError('RSA key too short')
  const material: JsonWebKey =
    alg === 'ES256'
      ? { kty: 'EC', crv: 'P-256', x: str(jwk.x), y: str(jwk.y) }
      : { kty: 'RSA', n: str(jwk.n), e: str(jwk.e) }
  return crypto.subtle.importKey('jwk', material, ALGS[alg].import, false, ['verify'])
}

export async function verifyIdToken(
  config: OidcConfig,
  provider: OidcProvider,
  idToken: string,
  expectedNonce: string,
  now = Date.now(),
): Promise<string> {
  if (idToken.length > 16_384) throw new OidcError('ID token too large')
  const parts = idToken.split('.')
  if (parts.length !== 3) throw new OidcError('invalid ID token')
  const [head, payload, sig] = parts as [string, string, string]
  const header = decodeJwtJson(head)
  const alg = header.alg
  if (alg !== 'ES256' && alg !== 'RS256') throw new OidcError('unsupported alg')
  if (header.crit !== undefined) throw new OidcError('unsupported crit header')

  let jwk = pickJwk(await fetchJwks(provider, false, now), alg, header.kid)
  if (!jwk) jwk = pickJwk(await fetchJwks(provider, true, now), alg, header.kid)
  if (!jwk) throw new OidcError('unknown signing key')

  const key = await importJwk(alg, jwk)
  const rawSig = decodeBase64Url(sig)
  if (alg === 'ES256' && rawSig.length !== 64) throw new OidcError('bad signature length')
  const ok = await crypto.subtle.verify(ALGS[alg].verify, key, rawSig, new TextEncoder().encode(`${head}.${payload}`))
  if (!ok) throw new OidcError('invalid ID token signature')

  const claims = decodeJwtJson(payload)
  if (claims.iss !== config.issuer) throw new OidcError('issuer mismatch')
  const auds =
    typeof claims.aud === 'string'
      ? [claims.aud]
      : Array.isArray(claims.aud) && claims.aud.every((a) => typeof a === 'string')
        ? (claims.aud as string[])
        : []
  if (!auds.includes(config.clientId)) throw new OidcError('audience mismatch')
  if (claims.azp !== undefined && claims.azp !== config.clientId) throw new OidcError('azp mismatch')
  if (auds.length > 1 && claims.azp !== config.clientId) throw new OidcError('azp required for multi-audience token')
  if (typeof claims.exp !== 'number' || claims.exp * 1000 + SKEW_MS <= now) throw new OidcError('token expired')
  if (typeof claims.iat !== 'number' || claims.iat * 1000 - SKEW_MS > now || now - claims.iat * 1000 > MAX_TOKEN_AGE_MS) {
    throw new OidcError('token iat out of range')
  }
  if (typeof claims.nonce !== 'string' || !equalInConstantTime(claims.nonce, expectedNonce)) {
    throw new OidcError('nonce mismatch')
  }
  if (typeof claims.sub !== 'string' || !claims.sub || claims.sub !== claims.sub.trim() || claims.sub.length > 255) {
    throw new OidcError('invalid subject')
  }
  return claims.sub
}

const formEncode = (v: string) => new URLSearchParams({ v }).toString().slice(2)

export async function exchangeCodeForSubject(
  config: OidcConfig,
  provider: OidcProvider,
  params: { code: string; redirectUri: string; verifier: string; nonce: string },
  now = Date.now(),
): Promise<string> {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: params.redirectUri,
    code_verifier: params.verifier,
  })
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  }
  if (!config.clientSecret) {
    form.set('client_id', config.clientId)
  } else if (
    provider.authMethods &&
    !provider.authMethods.includes('client_secret_basic') &&
    provider.authMethods.includes('client_secret_post')
  ) {
    form.set('client_id', config.clientId)
    form.set('client_secret', config.clientSecret)
  } else {
    headers.Authorization = `Basic ${btoa(`${formEncode(config.clientId)}:${formEncode(config.clientSecret)}`)}`
  }
  const res = await fetch(provider.token, {
    method: 'POST',
    headers,
    body: form,
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  })
  if (res.status !== 200) throw new OidcError('token exchange failed')
  const body = await readJsonBounded(res)
  if (typeof body.id_token !== 'string') throw new OidcError('token response missing id_token')
  return verifyIdToken(config, provider, body.id_token, params.nonce, now)
}

export async function buildAuthorizationRedirect(
  config: OidcConfig,
  db: DB,
  existingBrowserCookie: string | null,
): Promise<{ url: string; browserCookie: string }> {
  const provider = await discoverProvider(config)
  const browser = existingBrowserCookie && TOKEN_RE.test(existingBrowserCookie) ? existingBrowserCookie : randomToken()
  const state = randomToken()
  const nonce = randomToken()
  const verifier = randomToken()
  const now = Date.now()
  // Reap expired pending requests to prevent unbounded D1 growth.
  await db.delete(oidcRequests).where(lt(oidcRequests.expiresAt, now))
  await db.insert(oidcRequests).values({
    stateSha256: await sha256Hex(state),
    browserSha256: await sha256Hex(browser),
    issuer: config.issuer,
    verifier,
    nonce,
    createdAt: now,
    expiresAt: now + TEN_MINUTES_MS,
  })
  const redirectUri = `${config.apiOrigin}/auth/oidc/callback`
  const authUrl = new URL(provider.authorization)
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('client_id', config.clientId)
  authUrl.searchParams.set('redirect_uri', redirectUri)
  authUrl.searchParams.set('scope', 'openid')
  authUrl.searchParams.set('state', state)
  authUrl.searchParams.set('nonce', nonce)
  authUrl.searchParams.set('code_challenge', await pkceChallenge(verifier))
  authUrl.searchParams.set('code_challenge_method', 'S256')
  const secure = config.apiOrigin.startsWith('https:')
  return {
    url: authUrl.href,
    browserCookie: buildCookie(oidcBrowserCookieName(config.apiOrigin), browser, TEN_MINUTES_S, secure),
  }
}

export async function completeOidcCallback(
  config: OidcConfig,
  db: DB,
  params: { state: string | null; code: string | null; error: string | null; browserCookie: string | null },
): Promise<{ ok: true; sessionCookie: string; session: MithqalSession } | { ok: false; outcome: 'expired' | 'cancelled' | 'failed' | 'no_account' }> {
  if (!params.state || !TOKEN_RE.test(params.state)) return { ok: false, outcome: 'expired' }
  const now = Date.now()
  // Atomic single-use consumption in strongly consistent D1.
  const [reqRow] = await db
    .delete(oidcRequests)
    .where(and(eq(oidcRequests.stateSha256, await sha256Hex(params.state)), gt(oidcRequests.expiresAt, now)))
    .returning()
  if (!reqRow) return { ok: false, outcome: 'expired' }
  if (
    !params.browserCookie ||
    !TOKEN_RE.test(params.browserCookie) ||
    !equalInConstantTime(await sha256Hex(params.browserCookie), reqRow.browserSha256) ||
    reqRow.issuer !== config.issuer
  ) {
    return { ok: false, outcome: 'expired' }
  }
  if (params.error) return { ok: false, outcome: params.error === 'access_denied' ? 'cancelled' : 'failed' }
  if (!params.code || params.code.length > 4096 || !/^[\x21-\x7e]+$/.test(params.code)) {
    return { ok: false, outcome: 'failed' }
  }

  let sub: string
  try {
    const provider = await discoverProvider(config)
    sub = await exchangeCodeForSubject(config, provider, {
      code: params.code,
      redirectUri: `${config.apiOrigin}/auth/oidc/callback`,
      verifier: reqRow.verifier,
      nonce: reqRow.nonce,
    })
  } catch {
    return { ok: false, outcome: 'failed' }
  }

  // Fail-closed allowlist: only explicitly allowed Hamza Labs Auth account IDs get in.
  if (config.allowedSubs.size === 0 || !config.allowedSubs.has(sub)) {
    return { ok: false, outcome: 'no_account' }
  }
  if (!config.defaultOrgId) {
    return { ok: false, outcome: 'failed' }
  }

  const sessionToken = randomToken()
  const session: MithqalSession = {
    sub,
    issuer: config.issuer,
    orgId: config.defaultOrgId,
    createdAt: now,
  }
  // Reap expired sessions on new sign-in.
  await db.delete(oidcSessions).where(lt(oidcSessions.expiresAt, now))
  await db.insert(oidcSessions).values({
    tokenSha256: await sha256Hex(sessionToken),
    sub: session.sub,
    issuer: session.issuer,
    orgId: session.orgId,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
  })
  const secure = config.apiOrigin.startsWith('https:')
  return {
    ok: true,
    session,
    sessionCookie: buildCookie(sessionCookieName(config.apiOrigin), sessionToken, SESSION_TTL_S, secure),
  }
}

export async function readSessionFromRequest(
  cookieHeader: string | undefined,
  env: OidcEnv,
  db: DB,
): Promise<MithqalSession | null> {
  const expectedIssuer = env.OIDC_ISSUER?.trim()
  const apiOrigin = env.API_ORIGIN?.trim()
  if (!expectedIssuer || !apiOrigin) return null
  const token = readCookie(cookieHeader, sessionCookieName(apiOrigin))
  if (!token || !TOKEN_RE.test(token)) return null
  const [row] = await db
    .select()
    .from(oidcSessions)
    .where(and(eq(oidcSessions.tokenSha256, await sha256Hex(token)), gt(oidcSessions.expiresAt, Date.now())))
  if (!row) return null
  // Identity is strictly (iss, sub): reject sessions from any other issuer.
  if (row.issuer !== expectedIssuer) return null
  // Re-check allowlist on every request so removing a sub revokes access immediately.
  const allowed = new Set(
    (env.ALLOWED_OIDC_SUBS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  if (!allowed.has(row.sub)) return null
  return { sub: row.sub, issuer: row.issuer, orgId: row.orgId, createdAt: row.createdAt }
}

export async function revokeSessionFromRequest(
  cookieHeader: string | undefined,
  env: OidcEnv,
  db: DB,
): Promise<void> {
  const apiOrigin = env.API_ORIGIN?.trim()
  if (!apiOrigin) return
  const token = readCookie(cookieHeader, sessionCookieName(apiOrigin))
  if (token && TOKEN_RE.test(token)) {
    await db.delete(oidcSessions).where(eq(oidcSessions.tokenSha256, await sha256Hex(token)))
  }
}
