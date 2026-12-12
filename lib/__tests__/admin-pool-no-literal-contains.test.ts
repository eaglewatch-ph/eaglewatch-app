import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

// Every "who counts as an admin" profiles lookup overlaps the admin TIER
// (`.overlaps('roles', [...ADMIN_TIER_ROLES])`). A `.contains('roles', ['admin'])`
// only finds profiles carrying the 'admin' role mergeAdminRoles injects
// (CLAUDE.md invariant #18), so it silently drops a super_admin /
// department_manager the day that injection stops. The per-site behaviour
// tests cover the sites that existed on 2026-10-08; this keeps a new one from
// landing on the old shape.

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..')
const DIRS = ['app', 'lib', 'components']
const LITERAL_ADMIN_CONTAINS = /\.contains\(\s*['"]roles['"]\s*,\s*\[\s*['"]admin['"]\s*\]\s*\)/

function sourceFiles(): string[] {
  return DIRS.flatMap((dir) =>
    (readdirSync(join(ROOT, dir), { recursive: true }) as string[])
      .filter((f) => /\.tsx?$/.test(f) && !/(__tests__|\.test\.)/.test(f))
      .map((f) => join(dir, f)),
  )
}

describe('admin-pool lookups', () => {
  it('scans a realistic number of source files', () => {
    expect(sourceFiles().length).toBeGreaterThan(500)
  })

  // A synchronous read of all of app/, components/ and lib/: ~0.27s alone, 14.5s in the load-55
  // full run of 2026-10-08 — disk + CPU contention, not this test's own work. Same reasoning
  // and limit as SCAN_TIMEOUT_MS in __tests__/rate-limit-enforcement.test.ts: only a hang
  // should fail it.
  it('no source file filters profiles by the literal admin role', { timeout: 60_000 }, () => {
    const offenders = sourceFiles().filter((f) => LITERAL_ADMIN_CONTAINS.test(readFileSync(join(ROOT, f), 'utf8')))
    expect(offenders).toEqual([])
  })

  it('the pattern recognises the old shape', () => {
    expect(LITERAL_ADMIN_CONTAINS.test(".select('id').contains('roles', ['admin'])")).toBe(true)
    expect(LITERAL_ADMIN_CONTAINS.test(".select('id').contains('roles', ['super_admin'])")).toBe(false)
  })
})
