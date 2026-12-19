/**
 * Crypto utilities using Web Crypto API (Cloudflare Workers compatible)
 */

export const PBKDF2_SCHEME = 'pbkdf2'
export const PBKDF2_DIGEST = 'sha256'
export const PBKDF2_ITERATIONS = 100_000 // Cloudflare Workers Web Crypto runtime limit
export const PBKDF2_SALT_BYTES = 16
export const PBKDF2_HASH_BYTES = 32

const LEGACY_SHA256_REGEX = /^[0-9a-f]{64}$/i
const BASE64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/

interface ParsedPbkdf2Hash {
  iterations: number
  salt: Uint8Array<ArrayBuffer>
  hash: Uint8Array<ArrayBuffer>
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary)
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> | null {
  if (!value || value.length % 4 !== 0 || !BASE64_REGEX.test(value)) {
    return null
  }
  try {
    const binary = atob(value)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i)
    }
    return bytes
  } catch {
    return null
  }
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (!LEGACY_SHA256_REGEX.test(hex)) {
    return null
  }
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return bytes
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false
  }
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i]
  }
  return diff === 0
}

async function derivePbkdf2(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
  hashBytes: number
): Promise<Uint8Array<ArrayBuffer>> {
  const encoder = new TextEncoder()
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  )
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    hashBytes * 8
  )
  return new Uint8Array(derivedBits)
}

function parsePbkdf2Hash(storedHash: string): ParsedPbkdf2Hash | null {
  const parts = storedHash.split('$')
  if (parts.length !== 5) {
    return null
  }
  const [scheme, digest, iterationsStr, saltB64, hashB64] = parts
  if (scheme !== PBKDF2_SCHEME || digest !== PBKDF2_DIGEST) {
    return null
  }
  if (!/^[1-9]\d*$/.test(iterationsStr)) {
    return null
  }
  const iterations = Number(iterationsStr)
  if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > PBKDF2_ITERATIONS) {
    return null
  }
  const salt = fromBase64(saltB64)
  const hash = fromBase64(hashB64)
  if (!salt || salt.length === 0 || !hash || hash.length !== PBKDF2_HASH_BYTES) {
    return null
  }
  return { iterations, salt, hash }
}

/**
 * Hash a password using PBKDF2-HMAC-SHA-256 with a random 16-byte salt.
 * Output format: `pbkdf2$sha256$100000$<salt b64>$<hash b64>`
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(PBKDF2_SALT_BYTES)
  crypto.getRandomValues(salt)
  const derived = await derivePbkdf2(password, salt, PBKDF2_ITERATIONS, PBKDF2_HASH_BYTES)
  return `${PBKDF2_SCHEME}$${PBKDF2_DIGEST}$${PBKDF2_ITERATIONS}$${toBase64(salt)}$${toBase64(derived)}`
}

/**
 * Check whether a stored password hash should be upgraded to the current
 * PBKDF2 format (e.g. legacy unsalted SHA-256 hex hashes or weaker PBKDF2 params).
 */
export function needsPasswordRehash(hash: string): boolean {
  if (typeof hash !== 'string' || !hash) {
    return false
  }
  const parsed = parsePbkdf2Hash(hash)
  if (!parsed) {
    return LEGACY_SHA256_REGEX.test(hash)
  }
  return parsed.iterations < PBKDF2_ITERATIONS || parsed.salt.length < PBKDF2_SALT_BYTES
}

/**
 * Verify a password against a stored hash using constant-time comparison.
 * Supports both current PBKDF2 hashes and legacy bare SHA-256 hex hashes.
 * Returns false safely on malformed hashes instead of throwing.
 */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (typeof password !== 'string' || typeof hash !== 'string' || !hash) {
    return false
  }

  try {
    const parsed = parsePbkdf2Hash(hash)
    if (parsed) {
      const derived = await derivePbkdf2(
        password,
        parsed.salt,
        parsed.iterations,
        parsed.hash.length
      )
      return constantTimeEqual(derived, parsed.hash)
    }

    const legacyBytes = hexToBytes(hash)
    if (legacyBytes) {
      const data = new TextEncoder().encode(password)
      const hashBuffer = await crypto.subtle.digest('SHA-256', data)
      return constantTimeEqual(new Uint8Array(hashBuffer), legacyBytes)
    }

    return false
  } catch {
    return false
  }
}

/**
 * Hash an API key for storage: SHA-256, hex.
 * API keys are 192 random bits, so a slow, salted hash adds nothing and would cost
 * CPU time on every API request. Passwords use hashPassword instead.
 */
export async function hashApiKey(key: string): Promise<string> {
  const hashBuffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))
  return Array.from(new Uint8Array(hashBuffer), b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Check an API key against its stored SHA-256 hash, in constant time.
 */
export async function verifyApiKey(key: string, storedHash: string): Promise<boolean> {
  if (typeof key !== 'string' || typeof storedHash !== 'string') {
    return false
  }
  const stored = hexToBytes(storedHash)
  if (!stored) {
    return false
  }
  const hashBuffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))
  return constantTimeEqual(new Uint8Array(hashBuffer), stored)
}

/**
 * Generate a random token
 */
export function generateToken(length: number = 32): string {
  const array = new Uint8Array(length)
  crypto.getRandomValues(array)
  return Array.from(array, byte => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Generate a random UUID
 */
export function generateId(): string {
  return crypto.randomUUID()
}

/**
 * Generate API key with prefix
 * Returns the key and prefix (hash it separately with hashApiKey)
 */
export function generateAPIKey(prefix: string = 'ak'): { key: string; prefix: string } {
  const randomPart = generateToken(24)
  const key = prefix + '_' + randomPart
  const keyPrefix = prefix + '_' + randomPart.slice(0, 8)

  return {
    key,
    prefix: keyPrefix
  }
}
