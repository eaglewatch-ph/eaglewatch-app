import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ user: { id: 'u1' } as { id: string } | null, cookie: false }))
vi.mock('next/headers', () => ({
  cookies: async () => ({ has: (n: string) => state.cookie && n === 'eaglewatch_imp_backup' }),
}))
import { guardOwnPrefWrite } from '../pref-write-guard'

const sb = { auth: { getUser: async () => ({ data: { user: state.user } }) } }
beforeEach(() => { state.user = { id: 'u1' }; state.cookie = false })

describe('guardOwnPrefWrite', () => {
  it('admits the signed-in owner', async () => {
    expect(await guardOwnPrefWrite(sb, 'u1')).toEqual({ userId: 'u1' })
  })
  it('refuses when signed out', async () => {
    state.user = null
    expect(await guardOwnPrefWrite(sb, 'u1')).toEqual({ error: 'Not authenticated' })
  })
  it('refuses a request meant for a different person (late write across an identity change)', async () => {
    expect(await guardOwnPrefWrite(sb, 'u2')).toEqual({ error: 'Signed-in user changed' })
  })
  it('refuses while the impersonation backup cookie is present, even when ownerId matches (fail-closed on the cookie alone)', async () => {
    state.cookie = true
    expect(await guardOwnPrefWrite(sb, 'u1')).toEqual({ error: 'Not saved while viewing as someone else' })
  })
})
