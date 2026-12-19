import { describe, it, expect } from 'vitest'
import {
  hashPassword,
  hashApiKey,
  verifyApiKey,
  verifyPassword,
  needsPasswordRehash,
  PBKDF2_SCHEME,
  PBKDF2_DIGEST,
  PBKDF2_ITERATIONS,
  PBKDF2_SALT_BYTES,
  PBKDF2_HASH_BYTES,
} from './crypto'

async function legacySha256Hex(password: string): Promise<string> {
  const data = new TextEncoder().encode(password)
  const buf = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

describe('password hashing (PBKDF2-HMAC-SHA-256)', () => {
  it('hashes passwords in pbkdf2$sha256$100000$<salt>$<hash> format with 16-byte salt and 32-byte digest', async () => {
    const hash = await hashPassword('CorrectHorseBatteryStaple1!')
    const parts = hash.split('$')

    expect(parts).toHaveLength(5)
    expect(parts[0]).toBe(PBKDF2_SCHEME)
    expect(parts[1]).toBe(PBKDF2_DIGEST)
    expect(parts[2]).toBe(String(PBKDF2_ITERATIONS))
    expect(atob(parts[3]).length).toBe(PBKDF2_SALT_BYTES)
    expect(atob(parts[4]).length).toBe(PBKDF2_HASH_BYTES)
    expect(needsPasswordRehash(hash)).toBe(false)
  })

  it('uses a fresh random salt for each hash of the same password', async () => {
    const first = await hashPassword('SamePassword123!')
    const second = await hashPassword('SamePassword123!')

    expect(first).not.toBe(second)
    expect(first.split('$')[3]).not.toBe(second.split('$')[3])
    expect(first.split('$')[4]).not.toBe(second.split('$')[4])
    expect(await verifyPassword('SamePassword123!', first)).toBe(true)
    expect(await verifyPassword('SamePassword123!', second)).toBe(true)
  })

  it('verifies correct passwords and rejects wrong passwords', async () => {
    const hash = await hashPassword('MyStr0ng!Passw0rd')

    expect(await verifyPassword('MyStr0ng!Passw0rd', hash)).toBe(true)
    expect(await verifyPassword('MyStr0ng!Passw0rd ', hash)).toBe(false)
    expect(await verifyPassword('mystr0ng!passw0rd', hash)).toBe(false)
    expect(await verifyPassword('WrongPassword123!', hash)).toBe(false)
    expect(await verifyPassword('', hash)).toBe(false)
  })

  it('still verifies legacy bare SHA-256 hex hashes and flags them for rehash', async () => {
    const legacyHash = await legacySha256Hex('LegacyUserPass1!')

    expect(legacyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(needsPasswordRehash(legacyHash)).toBe(true)
    expect(await verifyPassword('LegacyUserPass1!', legacyHash)).toBe(true)
    expect(await verifyPassword('LegacyUserPass1!', legacyHash.toUpperCase())).toBe(true)
    expect(await verifyPassword('WrongPassword1!', legacyHash)).toBe(false)
  })

  it('flags PBKDF2 hashes with fewer than 100,000 iterations for rehash', async () => {
    const salt = btoa('0123456789abcdef')
    const fakeDigest = btoa('0123456789abcdef0123456789abcdef')
    const weaker = `pbkdf2$sha256$10000$${salt}$${fakeDigest}`
    expect(needsPasswordRehash(weaker)).toBe(true)
  })

  it('fails safely without throwing on malformed stored hashes', async () => {
    const validSalt = btoa('0123456789abcdef')
    const validHash = btoa('0123456789abcdef0123456789abcdef')
    const malformedHashes = [
      '',
      'x',
      'not-a-hash',
      '$2b$10$abcdefghijklmnopqrstuv',
      'pbkdf2$sha256$100000$onlyfour',
      `pbkdf2$sha256$100000$${validSalt}$${validHash}$extra`,
      `pbkdf2$sha512$100000$${validSalt}$${validHash}`,
      `scrypt$sha256$100000$${validSalt}$${validHash}`,
      `pbkdf2$sha256$0$${validSalt}$${validHash}`,
      `pbkdf2$sha256$-100$${validSalt}$${validHash}`,
      `pbkdf2$sha256$abc$${validSalt}$${validHash}`,
      `pbkdf2$sha256$100001$${validSalt}$${validHash}`,
      `pbkdf2$sha256$999999999$${validSalt}$${validHash}`,
      `pbkdf2$sha256$100000$not!base64!$${validHash}`,
      `pbkdf2$sha256$100000$${validSalt}$not!base64!`,
      `pbkdf2$sha256$100000$$${validHash}`,
      `pbkdf2$sha256$100000$${validSalt}$AAAA`,
      `pbkdf2$sha256$100000$====$====`,
      'a'.repeat(63),
      'a'.repeat(65),
      'g'.repeat(64),
      null as unknown as string,
      undefined as unknown as string,
    ]

    for (const malformed of malformedHashes) {
      await expect(verifyPassword('AnyPassword123!', malformed)).resolves.toBe(false)
    }
  })
})

describe('API key hashing', () => {
  it('stores a plain SHA-256 hex digest, the same format existing keys use', async () => {
    const hash = await hashApiKey('ak_test')
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(await hashApiKey('ak_test')).toBe(hash)
  })

  it('verifies the right key and rejects others and malformed hashes', async () => {
    const hash = await hashApiKey('ak_right')
    expect(await verifyApiKey('ak_right', hash)).toBe(true)
    expect(await verifyApiKey('ak_wrong', hash)).toBe(false)
    expect(await verifyApiKey('ak_right', 'not-a-hash')).toBe(false)
    expect(await verifyApiKey('ak_right', await hashPassword('ak_right'))).toBe(false)
  })
})
