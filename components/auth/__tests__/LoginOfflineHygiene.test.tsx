/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import type { LocalSession } from '@/lib/offline/local-session'

const m = vi.hoisted(() => ({ session: { kind: 'signed-out' } as LocalSession, clear: vi.fn(async () => {}) }))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => m.session }))
vi.mock('@/lib/offline/clear-user-data', () => ({ clearOfflineUserData: m.clear }))

import LoginOfflineHygiene from '../LoginOfflineHygiene'

afterEach(() => { cleanup(); m.clear.mockClear() })

describe('LoginOfflineHygiene', () => {
  it('login page signed-out -> clear runs', () => {
    m.session = { kind: 'signed-out' }
    render(<LoginOfflineHygiene />)
    expect(m.clear).toHaveBeenCalledTimes(1)
  })
  it('signed-in -> not', () => {
    m.session = { kind: 'user', id: 'A' }
    render(<LoginOfflineHygiene />)
    expect(m.clear).not.toHaveBeenCalled()
  })
  it('unknown (torn or odd cookie) -> not', () => {
    m.session = { kind: 'unknown' }
    render(<LoginOfflineHygiene />)
    expect(m.clear).not.toHaveBeenCalled()
  })
})
