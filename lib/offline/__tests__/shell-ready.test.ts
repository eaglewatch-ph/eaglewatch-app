import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mockLocalUser } from './helpers/local-user'
import { SHELL_CACHE_NAME } from '../cold-open-forms'

vi.mock('@/lib/offline/local-session', async () => (await import('./helpers/local-user')).localSessionModule())
const owner = vi.hoisted(() => ({ current: null as string | null }))
vi.mock('@/lib/offline/data-owner', () => ({ readDataOwner: async () => owner.current }))

import { isShellReady } from '../shell-ready'

const PATH = '/dashboard/reports/guard/uir/new'
const match = vi.fn()
const open = vi.fn()

beforeEach(() => {
  match.mockReset()
  open.mockReset()
  match.mockResolvedValue(new Response('<html></html>'))
  open.mockResolvedValue({ match })
  vi.stubGlobal('caches', { open })
  mockLocalUser('A')
  owner.current = 'A'
})
afterEach(() => vi.unstubAllGlobals())

describe('isShellReady', () => {
  it('hint: ready only when user, owner and cached shell all agree', async () => {
    expect(await isShellReady(PATH)).toBe(true)
    expect(open).toHaveBeenCalledWith(SHELL_CACHE_NAME)
    expect(match).toHaveBeenCalledWith(PATH)

    match.mockResolvedValue(undefined)
    expect(await isShellReady(PATH)).toBe(false) // no cached shell

    match.mockResolvedValue(new Response('x'))
    owner.current = null
    expect(await isShellReady(PATH)).toBe(false) // no dataOwner stamp

    owner.current = 'A'
    mockLocalUser({ kind: 'unknown' })
    expect(await isShellReady(PATH)).toBe(false)
    mockLocalUser({ kind: 'signed-out' })
    expect(await isShellReady(PATH)).toBe(false)
  })

  it('hint: wrong owner -> Needs signal, never another account\'s form', async () => {
    mockLocalUser('B')
    owner.current = 'A' // the phone last tidied for A; a shell may be A's
    expect(await isShellReady(PATH)).toBe(false)
    owner.current = 'B'
    expect(await isShellReady(PATH)).toBe(true)
  })

  it('never admits from dataOwner alone', async () => {
    mockLocalUser({ kind: 'signed-out' })
    owner.current = 'A'
    expect(await isShellReady(PATH)).toBe(false)
  })

  it('is false, not a throw, when the Cache API throws or is absent', async () => {
    open.mockRejectedValue(new Error('denied'))
    expect(await isShellReady(PATH)).toBe(false)
    vi.stubGlobal('caches', undefined)
    expect(await isShellReady(PATH)).toBe(false)
  })

  it('re-reads the cookie after the async reads (a swap during them closes the hint)', async () => {
    match.mockImplementation(async () => {
      mockLocalUser('B') // cookie changes while the cache is read
      return new Response('x')
    })
    expect(await isShellReady(PATH)).toBe(false)
  })
})
