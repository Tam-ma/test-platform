import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTestDb, type TestDbHandle } from '../test-utils/db'
import { users, passwordResetTokens } from '../db/schema'
import { AuthService } from './auth.service'
import { verifyPassword, needsPasswordRehash } from '../utils/crypto'

async function legacySha256Hex(password: string): Promise<string> {
  const data = new TextEncoder().encode(password)
  const buf = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

let h: TestDbHandle
let authService: AuthService

beforeEach(() => {
  h = createTestDb()
  authService = new AuthService({
    db: h.db,
    jwtSecret: 'test-jwt-secret',
  })
})

afterEach(() => {
  h.close()
})

describe('AuthService password hashing and legacy hash upgrade', () => {
  it('stores newly registered passwords as salted PBKDF2 hashes', async () => {
    const { user } = await authService.registerUser(
      'newuser@example.com',
      'StrongPass123!',
      'New User'
    )

    expect(user.passwordHash).toMatch(/^pbkdf2\$sha256\$100000\$/)
    expect(needsPasswordRehash(user.passwordHash)).toBe(false)
    expect(await verifyPassword('StrongPass123!', user.passwordHash)).toBe(true)
  })

  it('authenticates a legacy SHA-256 user and upgrades the stored hash on login', async () => {
    const password = 'LegacyPass123!'
    const legacyHash = await legacySha256Hex(password)

    await h.db.insert(users).values({
      id: 'legacy-user-1',
      email: 'legacy@example.com',
      passwordHash: legacyHash,
      fullName: 'Legacy User',
      emailVerified: true,
    })

    // First login succeeds with legacy hash and upgrades it in the DB
    const loginResult = await authService.login('legacy@example.com', password)
    expect(loginResult.accessToken).toBeTruthy()
    expect(loginResult.user.email).toBe('legacy@example.com')

    const upgradedUser = await h.db
      .select()
      .from(users)
      .where(eq(users.id, 'legacy-user-1'))
      .get()

    expect(upgradedUser).toBeTruthy()
    expect(upgradedUser!.passwordHash).not.toBe(legacyHash)
    expect(upgradedUser!.passwordHash).toMatch(/^pbkdf2\$sha256\$100000\$/)
    expect(needsPasswordRehash(upgradedUser!.passwordHash)).toBe(false)
    expect(await verifyPassword(password, upgradedUser!.passwordHash)).toBe(true)

    // Subsequent login succeeds and does not rehash an already-current PBKDF2 hash
    const hashAfterFirstLogin = upgradedUser!.passwordHash
    const secondLogin = await authService.login('legacy@example.com', password)
    expect(secondLogin.accessToken).toBeTruthy()

    const afterSecondLogin = await h.db
      .select()
      .from(users)
      .where(eq(users.id, 'legacy-user-1'))
      .get()
    expect(afterSecondLogin!.passwordHash).toBe(hashAfterFirstLogin)
  })

  it('does not upgrade a legacy hash when login fails with the wrong password', async () => {
    const legacyHash = await legacySha256Hex('LegacyPass123!')

    await h.db.insert(users).values({
      id: 'legacy-user-2',
      email: 'legacy2@example.com',
      passwordHash: legacyHash,
      emailVerified: true,
    })

    await expect(
      authService.login('legacy2@example.com', 'WrongPass123!')
    ).rejects.toThrow('Invalid email or password')

    const stored = await h.db
      .select()
      .from(users)
      .where(eq(users.id, 'legacy-user-2'))
      .get()
    expect(stored!.passwordHash).toBe(legacyHash)
  })

  it('fails login safely when the stored password hash is malformed', async () => {
    await h.db.insert(users).values({
      id: 'malformed-user',
      email: 'broken@example.com',
      passwordHash: 'pbkdf2$sha256$notanumber$bad!salt$bad!hash',
      emailVerified: true,
    })

    await expect(
      authService.login('broken@example.com', 'AnyPassword123!')
    ).rejects.toThrow('Invalid email or password')
  })

  it('accepts a legacy hash during changePassword and stores a PBKDF2 hash', async () => {
    const oldPassword = 'OldLegacyPass1!'
    const newPassword = 'NewStrongPass2!'

    await h.db.insert(users).values({
      id: 'legacy-change-user',
      email: 'change@example.com',
      passwordHash: await legacySha256Hex(oldPassword),
      emailVerified: true,
    })

    await authService.changePassword('legacy-change-user', oldPassword, newPassword)

    const updated = await h.db
      .select()
      .from(users)
      .where(eq(users.id, 'legacy-change-user'))
      .get()
    expect(updated!.passwordHash).toMatch(/^pbkdf2\$sha256\$100000\$/)
    expect(await verifyPassword(newPassword, updated!.passwordHash)).toBe(true)
    expect(await verifyPassword(oldPassword, updated!.passwordHash)).toBe(false)
  })

  it('stores a PBKDF2 hash during resetPassword', async () => {
    await h.db.insert(users).values({
      id: 'reset-user',
      email: 'reset@example.com',
      passwordHash: await legacySha256Hex('OldPassword123!'),
      emailVerified: true,
    })
    await h.db.insert(passwordResetTokens).values({
      id: 'reset-tok-id',
      userId: 'reset-user',
      token: 'valid-reset-token',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    })

    const newPassword = 'ResetStrongPass9!'
    await authService.resetPassword('valid-reset-token', newPassword)

    const updated = await h.db
      .select()
      .from(users)
      .where(eq(users.id, 'reset-user'))
      .get()
    expect(updated!.passwordHash).toMatch(/^pbkdf2\$sha256\$100000\$/)
    expect(await verifyPassword(newPassword, updated!.passwordHash)).toBe(true)

    const loginRes = await authService.login('reset@example.com', newPassword)
    expect(loginRes.accessToken).toBeTruthy()
  })
})
