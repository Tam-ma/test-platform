/**
 * Authentication routes — Hamza Labs Auth (OpenID Connect) only.
 *
 * Local email/password login, registration, password reset, and email verification
 * are intentionally removed. Only Hamza Labs Auth subjects listed in ALLOWED_OIDC_SUBS
 * receive a Mithqal session.
 */

import { Hono } from 'hono'
import type { HonoContext } from '../index'
import {
  buildAuthorizationRedirect,
  buildCookie,
  completeOidcCallback,
  loadOidcConfig,
  oidcBrowserCookieName,
  readCookie,
  readSessionFromRequest,
  revokeSessionFromRequest,
  sessionCookieName,
} from '../services/oidc.service'

const authRoutes = new Hono<HonoContext>()

/**
 * GET /auth/oidc/start
 * Starts an OIDC Authorization Code + PKCE sign-in with Hamza Labs Auth.
 */
authRoutes.get('/oidc/start', async (c) => {
  if (!c.env.KV) return c.json({ error: 'Session storage unavailable' }, 503)
  let config
  try {
    config = loadOidcConfig(c.env)
  } catch {
    return c.json({ error: 'Sign-in is not configured' }, 503)
  }
  try {
    const existingBrowser = readCookie(c.req.header('Cookie'), oidcBrowserCookieName(config.apiOrigin))
    const { url, browserCookie } = await buildAuthorizationRedirect(config, c.env.KV, existingBrowser)
    c.header('Set-Cookie', browserCookie)
    c.header('Cache-Control', 'no-store')
    return c.redirect(url, 303)
  } catch {
    return c.redirect(`${config.appOrigin}/login?signin=failed`, 303)
  }
})

/**
 * GET /auth/oidc/callback
 * Handles the top-level redirect back from Hamza Labs Auth.
 */
authRoutes.get('/oidc/callback', async (c) => {
  if (!c.env.KV) return c.json({ error: 'Session storage unavailable' }, 503)
  let config
  try {
    config = loadOidcConfig(c.env)
  } catch {
    return c.json({ error: 'Sign-in is not configured' }, 503)
  }
  const secure = config.apiOrigin.startsWith('https:')
  const clearBrowser = buildCookie(oidcBrowserCookieName(config.apiOrigin), '', 0, secure)
  const browserCookie = readCookie(c.req.header('Cookie'), oidcBrowserCookieName(config.apiOrigin))
  const res = await completeOidcCallback(config, c.env.KV, {
    state: c.req.query('state') ?? null,
    code: c.req.query('code') ?? null,
    error: c.req.query('error') ?? null,
    browserCookie,
  })
  const headers = new Headers({ 'Cache-Control': 'no-store' })
  headers.append('Set-Cookie', clearBrowser)
  if (!res.ok) {
    headers.set('Location', `${config.appOrigin}/login?signin=${res.outcome}`)
    return new Response(null, { status: 303, headers })
  }
  headers.append('Set-Cookie', res.sessionCookie)
  headers.set('Location', `${config.appOrigin}/dashboard/benchmarks`)
  return new Response(null, { status: 303, headers })
})

/**
 * GET /auth/me
 * Returns the active Hamza Labs Auth session, or 401 when signed out.
 */
authRoutes.get('/me', async (c) => {
  const session = await readSessionFromRequest(c.req.header('Cookie'), c.env)
  if (!session) return c.json({ error: 'Authentication required' }, 401)
  c.header('Cache-Control', 'private, no-store')
  return c.json({
    authenticated: true,
    user: {
      id: session.sub,
      issuer: session.issuer,
      organizationId: session.orgId,
    },
  })
})

/**
 * POST /auth/logout
 * Revokes the active session cookie in KV. Requires matching Origin for CSRF protection.
 */
authRoutes.post('/logout', async (c) => {
  const origin = c.req.header('Origin')
  const appOrigin = c.env.APP_ORIGIN?.trim()
  if (appOrigin && origin && origin !== appOrigin) {
    return c.json({ error: 'Cross-origin logout rejected' }, 403)
  }
  await revokeSessionFromRequest(c.req.header('Cookie'), c.env)
  const apiOrigin = c.env.API_ORIGIN?.trim() || 'http://localhost:3187'
  const secure = apiOrigin.startsWith('https:')
  c.header('Set-Cookie', buildCookie(sessionCookieName(apiOrigin), '', 0, secure))
  return c.json({ ok: true })
})

export { authRoutes }
