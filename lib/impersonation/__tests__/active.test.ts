import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

// React's cache() only memoizes inside a server request, so under Vitest we
// capture what gets wrapped instead of asserting call counts.
const m = vi.hoisted(() => ({
  cacheWrapped: undefined as unknown,
  getActiveImpersonation: vi.fn(async () => ({ targetName: 'Juan' })),
}))

vi.mock('react', async (orig) => ({
  ...(await orig<typeof import('react')>()),
  cache: (fn: unknown) => {
    m.cacheWrapped = fn
    return fn
  },
}))

vi.mock('@/app/dashboard/admin/settings/impersonation-actions', () => ({
  getActiveImpersonation: m.getActiveImpersonation,
}))

import { getActiveImpersonationCached } from '../active'

describe('getActiveImpersonationCached', () => {
  it('is a function that wraps getActiveImpersonation in React cache()', async () => {
    expect(typeof getActiveImpersonationCached).toBe('function')
    expect(m.cacheWrapped).toBe(m.getActiveImpersonation)
    await expect(getActiveImpersonationCached()).resolves.toEqual({ targetName: 'Juan' })
    expect(m.getActiveImpersonation).toHaveBeenCalledTimes(1)
  })

  it('lives outside a use-server file', () => {
    const src = readFileSync(path.resolve(__dirname, '../active.ts'), 'utf8')
    expect(src).not.toMatch(/^\s*['"]use server['"]/m)
  })
})

describe('ImpersonationBanner', () => {
  it('reads through the cached helper, not the raw action', () => {
    const src = readFileSync(path.resolve(__dirname, '../../../components/ImpersonationBanner.tsx'), 'utf8')
    expect(src).toMatch(/import\s*\{[^}]*getActiveImpersonationCached[^}]*\}\s*from\s*'@\/lib\/impersonation\/active'/)
    expect(src).toMatch(/await getActiveImpersonationCached\(\)/)
    expect(src).not.toMatch(/\bgetActiveImpersonation\b(?!Cached)/)
    expect(src).toMatch(/stopImpersonation/)
  })
})
