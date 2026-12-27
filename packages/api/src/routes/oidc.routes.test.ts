import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { nanoid } from 'nanoid'
import { createTestDb, type TestDbHandle } from '../test-utils/db'
import { oidcRequests, oidcSessions, organizations, users } from '../db/schema'
import { eq } from 'drizzle-orm'
import { authRoutes } from './auth.routes'
import { v1Routes } from './v1.routes'
import { base64url, resetOidcCachesForTests } from '../services/oidc.service'

class MemoryKV {
  private map = new Map<string, string>()
  async get(k: string) {
    return this.map.get(k) ?? null
  }
  async put(k: string, v: string) {
    this.map.set(k, v)
  }
  async delete(k: string) {
    this.map.delete(k)
  }
}

async function signEs256Jwt(privateKey: CryptoKey, header: Record<string, unknown>, payload: Record<string, unknown>) {
  const enc = (obj: Record<string, unknown>) =>
    base64url(new TextEncoder().encode(JSON.stringify(obj)))
  const body = `${enc(header)}.${enc(payload)}`
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(body)),
  )
  return `${body}.${base64url(sig)}`
}

describe('Mithqal Hamza Labs Auth OIDC & fail-closed access control', () => {
  let h: TestDbHandle
  let kv: MemoryKV
  let orgId: string
  let env: Record<string, unknown>
  let keyPair: CryptoKeyPair
  let publicJwk: JsonWebKey & { kid?: string }

  const app = () => {
    const a = new Hono<{ Bindings: Record<string, unknown>; Variables: Record<string, unknown> }>()
    a.use('*', async (c, next) => {
      c.set('db', h.db)
      await next()
    })
    a.route('/auth', authRoutes)
    a.route('/v1', v1Routes)
    return a
  }

  beforeEach(async () => {
    resetOidcCachesForTests()
    h = createTestDb()
    kv = new MemoryKV()
    const userId = nanoid()
    orgId = nanoid()
    await h.db.insert(users).values({ id: userId, email: `${userId}@e.com`, passwordHash: 'x' })
    await h.db.insert(organizations).values({ id: orgId, name: 'Mithqal', slug: `mithqal-${orgId}` })

    keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const rawJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey)
    publicJwk = { ...rawJwk, kid: 'k1', use: 'sig', alg: 'ES256' }

    env = {
      KV: kv,
      OIDC_ISSUER: 'https://auth.qa.hamzalabs.dev',
      OIDC_CLIENT_ID: 'e5f6a7b8-9c0d-4e1f-a2b3-c4d5e6f7a809',
      OIDC_CLIENT_SECRET: 'test-secret-only',
      APP_ORIGIN: 'https://qa.mithqal.dev',
      API_ORIGIN: 'https://api.qa.mithqal.dev',
      ALLOWED_OIDC_SUBS: 'owner-sub-123',
      DEFAULT_ORG_ID: orgId,
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    h.close()
  })

  function mockOidcProvider(subToReturn: string) {
    let lastNonce = ''
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url === 'https://auth.qa.hamzalabs.dev/.well-known/openid-configuration') {
          return new Response(
            JSON.stringify({
              issuer: 'https://auth.qa.hamzalabs.dev',
              authorization_endpoint: 'https://auth.qa.hamzalabs.dev/oauth/authorize',
              token_endpoint: 'https://auth.qa.hamzalabs.dev/oauth/token',
              jwks_uri: 'https://auth.qa.hamzalabs.dev/.well-known/jwks.json',
              token_endpoint_auth_methods_supported: ['client_secret_basic'],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (url === 'https://auth.qa.hamzalabs.dev/.well-known/jwks.json') {
          return new Response(JSON.stringify({ keys: [publicJwk] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (url === 'https://auth.qa.hamzalabs.dev/oauth/token') {
          const nowSec = Math.floor(Date.now() / 1000)
          const idToken = await signEs256Jwt(
            keyPair.privateKey,
            { alg: 'ES256', typ: 'JWT', kid: 'k1' },
            {
              iss: 'https://auth.qa.hamzalabs.dev',
              sub: subToReturn,
              aud: 'e5f6a7b8-9c0d-4e1f-a2b3-c4d5e6f7a809',
              iat: nowSec,
              exp: nowSec + 300,
              nonce: lastNonce,
            },
          )
          return new Response(JSON.stringify({ id_token: idToken }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        throw new Error(`Unexpected fetch: ${url} (${init?.method ?? 'GET'})`)
      }),
    )
    return { setNonce: (n: string) => (lastNonce = n) }
  }

  it('removes local login/register/reset routes and blocks all unauthenticated reads', async () => {
    for (const path of ['/auth/login', '/auth/register', '/auth/forgot-password', '/auth/reset-password', '/auth/verify-email']) {
      const res = await app().request(path, { method: 'POST', body: '{}' }, env)
      expect(res.status).toBe(404)
    }
    expect((await app().request('/auth/me', {}, env)).status).toBe(401)
    expect((await app().request('/v1/bench/batches', {}, env)).status).toBe(401)
  })

  it('signs in an allowlisted owner via Hamza Labs Auth OIDC, grants read-only bench access, and blocks ingest', async () => {
    const mock = mockOidcProvider('owner-sub-123')

    const startRes = await app().request('/auth/oidc/start', {}, env)
    expect(startRes.status).toBe(303)
    const loc = new URL(startRes.headers.get('Location')!)
    expect(loc.origin).toBe('https://auth.qa.hamzalabs.dev')
    const state = loc.searchParams.get('state')!
    const nonce = loc.searchParams.get('nonce')!
    expect(loc.searchParams.get('code_challenge_method')).toBe('S256')
    mock.setNonce(nonce)

    const browserCookie = startRes.headers.get('Set-Cookie')!.split(';')[0]
    const cbRes = await app().request(
      `/auth/oidc/callback?state=${encodeURIComponent(state)}&code=good-code`,
      { headers: { Cookie: browserCookie } },
      env,
    )
    expect(cbRes.status).toBe(303)
    expect(cbRes.headers.get('Location')).toBe('https://qa.mithqal.dev/dashboard/benchmarks')
    const setCookies = cbRes.headers.getSetCookie()
    const sessionCookie = setCookies.find((c) => c.startsWith('__Host-mithqal-session='))!.split(';')[0]

    // Authenticated /auth/me and /v1/bench/batches succeed
    const meRes = await app().request('/auth/me', { headers: { Cookie: sessionCookie } }, env)
    expect(meRes.status).toBe(200)
    expect(((await meRes.json()) as { user: { id: string } }).user.id).toBe('owner-sub-123')

    const batchesRes = await app().request('/v1/bench/batches', { headers: { Cookie: sessionCookie } }, env)
    expect(batchesRes.status).toBe(200)

    // Browser OIDC session cannot ingest (only ingest API key can)
    const ingestRes = await app().request(
      '/v1/bench/batches',
      { method: 'POST', headers: { Cookie: sessionCookie, 'Content-Type': 'application/json' }, body: '{"label":"x"}' },
      env,
    )
    expect(ingestRes.status).toBe(403)

    // Missing Origin header on POST /auth/logout is rejected (CSRF protection)
    const missingOriginOut = await app().request('/auth/logout', { method: 'POST', headers: { Cookie: sessionCookie } }, env)
    expect(missingOriginOut.status).toBe(403)

    // Replaying the same OIDC callback state is rejected (strongly consistent single-use D1)
    const replayRes = await app().request(
      `/auth/oidc/callback?state=${encodeURIComponent(state)}&code=good-code`,
      { headers: { Cookie: browserCookie } },
      env,
    )
    expect(replayRes.status).toBe(303)
    expect(replayRes.headers.get('Location')).toBe('https://qa.mithqal.dev/login?signin=expired')

    // Logout with matching Origin revokes session immediately in D1
    const outRes = await app().request(
      '/auth/logout',
      { method: 'POST', headers: { Cookie: sessionCookie, Origin: 'https://qa.mithqal.dev' } },
      env,
    )
    expect(outRes.status).toBe(200)
    expect((await app().request('/auth/me', { headers: { Cookie: sessionCookie } }, env)).status).toBe(401)
  })

  it('refuses non-allowlisted Hamza Labs Auth accounts (new accounts get no access)', async () => {
    const mock = mockOidcProvider('stranger-sub-999')
    const startRes = await app().request('/auth/oidc/start', {}, env)
    const loc = new URL(startRes.headers.get('Location')!)
    mock.setNonce(loc.searchParams.get('nonce')!)
    const browserCookie = startRes.headers.get('Set-Cookie')!.split(';')[0]

    const cbRes = await app().request(
      `/auth/oidc/callback?state=${encodeURIComponent(loc.searchParams.get('state')!)}&code=good-code`,
      { headers: { Cookie: browserCookie } },
      env,
    )
    expect(cbRes.status).toBe(303)
    expect(cbRes.headers.get('Location')).toBe('https://qa.mithqal.dev/login?signin=no_account')
    expect(cbRes.headers.getSetCookie().some((c) => c.startsWith('__Host-mithqal-session='))).toBe(false)
  })

  it('enforces issuer match, strict __Host- cookie name on HTTPS, expired request cleanup, and fail-closed logout', async () => {
    // 1. Expired oidc_requests rows are reaped on /auth/oidc/start
    await h.db.insert(oidcRequests).values({
      stateSha256: 'stale-state',
      browserSha256: 'stale-browser',
      issuer: 'https://auth.qa.hamzalabs.dev',
      verifier: 'v',
      nonce: 'n',
      createdAt: Date.now() - 1_000_000,
      expiresAt: Date.now() - 10_000,
    })
    const mock = mockOidcProvider('owner-sub-123')
    const startRes = await app().request('/auth/oidc/start', {}, env)
    expect(startRes.status).toBe(303)
    const stale = await h.db.select().from(oidcRequests).where(eq(oidcRequests.stateSha256, 'stale-state'))
    expect(stale).toHaveLength(0)

    // Complete sign-in to get a real session token
    const loc = new URL(startRes.headers.get('Location')!)
    mock.setNonce(loc.searchParams.get('nonce')!)
    const browserCookie = startRes.headers.get('Set-Cookie')!.split(';')[0]
    const cbRes = await app().request(
      `/auth/oidc/callback?state=${encodeURIComponent(loc.searchParams.get('state')!)}&code=good-code`,
      { headers: { Cookie: browserCookie } },
      env,
    )
    const sessionCookie = cbRes.headers.getSetCookie().find((c) => c.startsWith('__Host-mithqal-session='))!.split(';')[0]
    const rawToken = sessionCookie.split('=')[1]

    // 2. HTTPS API must reject mithqal-session-local cookie name (must use __Host-mithqal-session)
    const wrongCookieRes = await app().request('/auth/me', { headers: { Cookie: `mithqal-session-local=${rawToken}` } }, env)
    expect(wrongCookieRes.status).toBe(401)

    // 3. Session with a different issuer in D1 must be rejected
    await h.db.update(oidcSessions).set({ issuer: 'https://other.issuer.example' })
    const wrongIssRes = await app().request('/auth/me', { headers: { Cookie: sessionCookie } }, env)
    expect(wrongIssRes.status).toBe(401)

    // 4. Logout fails closed (403) when APP_ORIGIN is unset
    const unsetOriginEnv = { ...env, APP_ORIGIN: undefined }
    const noAppOriginOut = await app().request('/auth/logout', { method: 'POST', headers: { Cookie: sessionCookie, Origin: 'https://qa.mithqal.dev' } }, unsetOriginEnv)
    expect(noAppOriginOut.status).toBe(403)
  })
})
