import { describe, it, expect, vi } from 'vitest'
vi.mock('next/navigation', () => ({ redirect: vi.fn((to: string) => { throw new Error(`REDIRECT:${to}`) }) }))
vi.mock('next/headers', () => ({ headers: async () => new Map([['host', 'localhost:4000']]) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => { throw new Error('not admin') }) }))
import Page from '../page'

describe('/dashboard/admin/health/datetime gate', () => {
  it('a non-admin is redirected like health/tenure', async () => {
    await expect(Page()).rejects.toThrow('REDIRECT:/dashboard/overview')
  })
})
