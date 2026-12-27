import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { drizzle } from 'drizzle-orm/d1'
import * as schema from './db/schema'
import type { Role } from './auth/permissions'

/**
 * Cloudflare Workers environment bindings
 */
export interface Env {
  DB: D1Database
  KV: KVNamespace
  JWT_SECRET: string
  RESEND_API_KEY?: string
  ENVIRONMENT: string
  /** Private bucket for redacted benchmark results files. Optional: without it only the rows are kept. */
  BENCH_RAW?: R2Bucket
  /** Set to '1' only when official Tamma (setup != 0) benchmark runs are explicitly released for import. */
  BENCH_ALLOW_OFFICIAL_TAMMA?: string
  /** Hamza Labs Auth OIDC settings (values set per environment / Worker secret, never in public code). */
  OIDC_ISSUER?: string
  OIDC_CLIENT_ID?: string
  OIDC_CLIENT_SECRET?: string
  APP_ORIGIN?: string
  API_ORIGIN?: string
  ALLOWED_OIDC_SUBS?: string
  DEFAULT_ORG_ID?: string
}

/**
 * Extended Hono context with database instance
 */
export interface HonoContext {
  Bindings: Env
  Variables: {
    db: ReturnType<typeof drizzle<typeof schema>>
    userId?: string
    activeOrgId?: string
    orgRole?: Role | null
    systemRole?: Role | null
  }
}

const app = new Hono<HonoContext>()

// CORS configuration for frontend
app.use('/*', cors({
  origin: (origin, c) => {
    const allowedOrigins = [
      'https://mithqal.dev',
      'https://qa.mithqal.dev',
      'http://localhost:3100',
      'http://localhost:3000',
      'http://localhost:5173',
      'http://localhost:5174',
    ]
    const configured = c.env?.APP_ORIGIN?.trim()
    if (configured && !allowedOrigins.includes(configured)) allowedOrigins.push(configured)
    return origin && allowedOrigins.includes(origin) ? origin : ''
  },
  credentials: true, // Enable cookies for OIDC session
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'X-API-Key'],
  exposeHeaders: ['Set-Cookie'],
}))

// Initialize database middleware
app.use('*', async (c, next) => {
  const db = drizzle(c.env.DB, { schema })
  c.set('db', db)
  await next()
})

// Health check endpoint
app.get('/', (c) => {
  return c.json({
    message: 'Mithqal API',
    version: '1.0.0',
    environment: c.env.ENVIRONMENT || 'development',
    status: 'healthy',
  })
})

// Import and mount routes
import { authRoutes } from './routes/auth.routes'
import { apiKeyRoutes } from './routes/api-key.routes'
import modelsRoutes from './routes/models.routes'
import { orgRoutes } from './routes/organizations.routes'
import { v1Routes } from './routes/v1.routes'
import { testBankRoutes } from './routes/test-bank.routes'

app.route('/auth', authRoutes)
app.route('/api-keys', apiKeyRoutes)
app.route('/models', modelsRoutes)
app.route('/organizations', orgRoutes)
app.route('/v1', v1Routes)
app.route('/test-bank', testBankRoutes)

export default app
