import { createHash } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import type { FrozenTaskBundle } from './index'

/**
 * Declared successor tasks that intentionally start from an earlier task's reference solution.
 * Map: earlier task -> tasks allowed to contain its reference files in their starter archive.
 */
export const DECLARED_SUCCESSORS: Readonly<Record<string, readonly string[]>> = {
  'expense-split': ['tabby-currency'],
  'sheet-ops': ['gridcalc-sort', 'gridcalc-workbook'],
  'gridcalc-sort': ['gridcalc-workbook'],
  'room-recurring': ['roombook-move', 'roombook-platform'],
  'roombook-move': ['roombook-platform'],
}

/** Decompress all regular file entries from a ZIP buffer (stored or deflated). */
export function unzipEntries(zipBytes: Buffer): Map<string, Buffer> {
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the tail.
  let eocd = -1
  for (let i = zipBytes.length - 22; i >= Math.max(0, zipBytes.length - 65557); i--) {
    if (zipBytes.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd === -1) throw new Error('Invalid ZIP: missing EOCD record')

  const totalEntries = zipBytes.readUInt16LE(eocd + 10)
  const cdOffset = zipBytes.readUInt32LE(eocd + 16)
  const files = new Map<string, Buffer>()

  let pos = cdOffset
  for (let i = 0; i < totalEntries; i++) {
    if (zipBytes.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory header at ${pos}`)
    }
    const method = zipBytes.readUInt16LE(pos + 10)
    const compressedSize = zipBytes.readUInt32LE(pos + 20)
    const nameLen = zipBytes.readUInt16LE(pos + 28)
    const extraLen = zipBytes.readUInt16LE(pos + 30)
    const commentLen = zipBytes.readUInt16LE(pos + 32)
    const localHeaderOffset = zipBytes.readUInt32LE(pos + 42)
    const name = zipBytes.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen

    if (name.endsWith('/')) continue
    if (zipBytes.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local header for ${name}`)
    }
    const lhNameLen = zipBytes.readUInt16LE(localHeaderOffset + 26)
    const lhExtraLen = zipBytes.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen
    const raw = zipBytes.subarray(dataStart, dataStart + compressedSize)
    const content = method === 0 ? Buffer.from(raw) : method === 8 ? inflateRawSync(raw) : (() => {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`)
    })()
    files.set(name, content)
  }
  return files
}

export interface CrossTaskLeak {
  starterTask: string
  referenceTask: string
  files: string[]
}

const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex')

/**
 * Checks whether any task's decompressed starter archive contains another task's reference-only
 * files, unless `starterTask` is a declared successor of `referenceTask`.
 *
 * `referencesByTask`: task -> Map<relativePath, Buffer> of that task's reference solution files.
 */
export function findCrossTaskReferenceLeaks(
  bundles: readonly FrozenTaskBundle[],
  referencesByTask: ReadonlyMap<string, ReadonlyMap<string, Buffer>>,
  declaredSuccessors: Readonly<Record<string, readonly string[]>> = DECLARED_SUCCESSORS,
): CrossTaskLeak[] {
  const startersByTask = new Map<string, Map<string, string>>()
  for (const bundle of bundles) {
    const entries = unzipEntries(Buffer.from(bundle.archive, 'base64'))
    const hashes = new Map<string, string>()
    for (const [rel, content] of entries) hashes.set(rel, sha(content))
    startersByTask.set(bundle.task, hashes)
  }

  const leaks: CrossTaskLeak[] = []
  for (const [starterTask, starterHashes] of startersByTask) {
    for (const [refTask, refFiles] of referencesByTask) {
      if (starterTask === refTask) continue
      const allowed = declaredSuccessors[refTask] ?? []
      if (allowed.includes(starterTask)) continue
      const refStarterHashes = startersByTask.get(refTask)
      const matched: string[] = []
      for (const [rel, refBuf] of refFiles) {
        const refHash = sha(refBuf)
        // Skip files unchanged between refTask's own starter and its reference solution.
        if (refStarterHashes?.get(rel) === refHash) continue
        if (starterHashes.get(rel) === refHash) matched.push(rel)
      }
      if (matched.length > 0) {
        leaks.push({ starterTask, referenceTask: refTask, files: matched.sort() })
      }
    }
  }
  return leaks
}
