import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const DASHBOARD = readFileSync(join(process.cwd(), 'app/dashboard/layout.tsx'), 'utf8')

// `<Name key={`prefix:${profile?.id ?? 'anonymous'}`} />` -> the literal prefix, or null if the mount is absent / keyed otherwise.
function identityKeyPrefix(component: string): string | null {
  const m = DASHBOARD.match(
    new RegExp(`<${component}\\s+key=\\{\`([a-z-]+):\\$\\{profile\\?\\.id \\?\\? 'anonymous'\\}\`\\}\\s*/>`),
  )
  return m ? m[1] : null
}

// Source-shape checks (the layout is an async server component). Impersonation start/stop swaps
// the profile inside a still-mounted layout, so every offline mount that holds per-user state is
// keyed by identity like CmdKProvider (Fable F7). The three helpers are siblings in one child
// list, so each key needs its own prefix: the same bare id on all of them is a React
// duplicate-key warning on every dashboard page (#2024).
describe('app/dashboard/layout.tsx offline mounts', () => {
  it('mounts OfflineDataOwner for every role, unconditionally and keyed by identity', () => {
    expect(DASHBOARD.match(/<OfflineDataOwner\b/g)).toHaveLength(1)
    expect(identityKeyPrefix('OfflineDataOwner')).toBe('offline-owner')
    expect(DASHBOARD).not.toMatch(/seedsOfflineCache\s*&&\s*<OfflineDataOwner/)
  })

  it('keys QueueRunner and PickerCacheSeeder by identity', () => {
    expect(identityKeyPrefix('QueueRunner')).toBe('queue-runner')
    expect(identityKeyPrefix('PickerCacheSeeder')).toBe('picker-seed')
  })

  it('gives the sibling helpers pairwise distinct keys (no duplicate-key warning)', () => {
    const prefixes = ['OfflineDataOwner', 'QueueRunner', 'PickerCacheSeeder'].map(identityKeyPrefix)
    expect(prefixes.every((p) => p !== null)).toBe(true)
    expect(new Set(prefixes).size).toBe(prefixes.length)
    // No bare identity key may remain on any of the three.
    expect(DASHBOARD).not.toMatch(/<(OfflineDataOwner|QueueRunner|PickerCacheSeeder)\s+key=\{profile\?\.id \?\? 'anonymous'\}/)
  })

  it('mounts the automatic account work inside PausedOnMovedCheck, off the moved-phone question (#397)', () => {
    const paused = DASHBOARD.match(/<PausedOnMovedCheck>([\s\S]*?)<\/PausedOnMovedCheck>/)?.[1] ?? ''
    for (const name of ['HeartbeatTracker', 'EnrollmentSync', 'OfflineDataOwner', 'QueueRunner', 'PickerCacheSeeder', 'GuideOfflineSeeder']) {
      expect(DASHBOARD.match(new RegExp(`<${name}\\b`, 'g')), name).toHaveLength(1)
      expect(paused, name).toMatch(new RegExp(`<${name}\\b`))
    }
  })
})
