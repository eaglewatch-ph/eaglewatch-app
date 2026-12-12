import { describe, expect, it } from 'vitest'
import {
  IMPERSONATION_BACKUP_COOKIE as BASE,
  backupCookieChunks,
  backupCookieNames,
  readBackupCookie,
} from '../cookies'

const LIMIT = 4096
const b64 = (n: number) => 'eyJhbGciOiJIUzI1NiJ9'.repeat(Math.ceil(n / 20)).slice(0, n)

// What startImpersonation stores for an admin whose own auth cookie is already
// chunked by @supabase/ssr (3,180 + 1,185 chars).
function realisticBackup(): string {
  return JSON.stringify({
    cookies: [
      { name: 'sb-abcdefghij-auth-token.0', value: 'base64-' + b64(3180) },
      { name: 'sb-abcdefghij-auth-token.1', value: b64(1185) },
    ],
    impersonatorId: '3f1c2a9e-7b4d-4c1e-9a55-0d2f6b8e1a77',
  })
}

describe('backupCookieChunks', () => {
  it('splits a realistic backup into chunks that each fit under the 4096-byte cookie limit', () => {
    const value = realisticBackup()
    const chunks = backupCookieChunks(value)
    expect(chunks.length).toBeGreaterThanOrEqual(2)
    for (const c of chunks) {
      expect(c.name.length + encodeURIComponent(c.value).length).toBeLessThan(LIMIT)
    }
    expect(readBackupCookie(chunks)).toBe(value)
  })

  it('keeps a small value as one cookie named exactly eaglewatch_imp_backup', () => {
    const value = JSON.stringify({ cookies: [], impersonatorId: 'u1' })
    const chunks = backupCookieChunks(value)
    expect(chunks).toEqual([{ name: 'eaglewatch_imp_backup', value }])
    expect(readBackupCookie(chunks)).toBe(value)
  })
})

describe('readBackupCookie', () => {
  it('reads the legacy single cookie', () => {
    expect(readBackupCookie([{ name: BASE, value: 'legacy' }])).toBe('legacy')
  })
  it('returns null when no backup cookie exists', () => {
    expect(readBackupCookie([])).toBeNull()
    expect(readBackupCookie([{ name: 'sb-x-auth-token.0', value: 'a' }])).toBeNull()
  })
  it('joins chunks in numeric order regardless of input order', () => {
    const all = [
      { name: `${BASE}.1`, value: 'B' },
      { name: `${BASE}.0`, value: 'A' },
      { name: `${BASE}.2`, value: 'C' },
    ]
    expect(readBackupCookie(all)).toBe('ABC')
  })
  it('stops at the first gap', () => {
    const all = [
      { name: `${BASE}.0`, value: 'A' },
      { name: `${BASE}.1`, value: 'B' },
      { name: `${BASE}.3`, value: 'D' },
    ]
    expect(readBackupCookie(all)).toBe('AB')
  })
  it('returns null when chunk 0 is missing', () => {
    expect(readBackupCookie([{ name: `${BASE}.1`, value: 'B' }])).toBeNull()
  })
})

describe('backupCookieNames', () => {
  it('lists the base and every numbered chunk, ignoring look-alikes', () => {
    const all = [
      { name: BASE, value: 'x' },
      { name: `${BASE}.0`, value: 'x' },
      { name: `${BASE}.1`, value: 'x' },
      { name: 'sb-x-auth-token.0', value: 'x' },
      { name: `${BASE}_other`, value: 'x' },
    ]
    expect(backupCookieNames(all).sort()).toEqual([BASE, `${BASE}.0`, `${BASE}.1`].sort())
  })
})
