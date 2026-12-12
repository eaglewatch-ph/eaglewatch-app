import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ names: [] as string[] }))
vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    has: (n: string) => state.names.includes(n),
    getAll: () => state.names.map((name) => ({ name, value: 'x' })),
  }),
}))
import { isImpersonatingStrict } from '../is-impersonating'

beforeEach(() => { state.names = [] })

describe('isImpersonatingStrict', () => {
  it('is true when only the single (legacy / small) backup cookie is present', async () => {
    state.names = ['eaglewatch_imp_backup']
    expect(await isImpersonatingStrict()).toBe(true)
  })
  it('is true when only a chunked backup cookie is present', async () => {
    state.names = ['eaglewatch_imp_backup.0']
    expect(await isImpersonatingStrict()).toBe(true)
  })
  it('is false with no backup cookie, ignoring auth cookies and look-alikes', async () => {
    state.names = ['sb-x-auth-token.0', 'eaglewatch_imp_backup_other']
    expect(await isImpersonatingStrict()).toBe(false)
  })
})
