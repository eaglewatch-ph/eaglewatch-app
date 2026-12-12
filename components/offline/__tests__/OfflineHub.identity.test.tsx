/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import { _resetOfflineDBForTests, idbClear, openOfflineDB } from '@/lib/offline/idb'
import { putCachedIdentity, type CachedIdentity } from '@/lib/offline/identity'
import { writeDataOwner } from '@/lib/offline/data-owner'
import { sendNotice } from '@/lib/offline/notices'
import { mockLocalUser } from '@/lib/offline/__tests__/helpers/local-user'

vi.mock('@/lib/offline/local-session', async () => (await import('@/lib/offline/__tests__/helpers/local-user')).localSessionModule())
const spy = vi.hoisted(() => ({ admitted: vi.fn() }))
vi.mock('@/lib/offline/identity', async (orig) => {
  const actual = await orig<typeof import('@/lib/offline/identity')>()
  return {
    ...actual,
    getAdmittedIdentity: (...a: Parameters<typeof actual.getAdmittedIdentity>) => {
      spy.admitted()
      return actual.getAdmittedIdentity(...a)
    },
  }
})
vi.mock('@/components/SiteDataBlockedBanner', () => ({ default: () => null }))

import OfflinePage from '@/app/offline/page'

const guardOf = (userId: string): CachedIdentity => ({
  userId, employeeId: 'e1', employeeType: 'guard', fullName: 'Juan', guardCode: 'G-1',
  detachmentId: 'd1', detachmentName: 'SYNTHETIC-DET', shift: 'DS', roles: ['guard'],
  prescribedHours: null, assignedDetachments: null, seededAt: 1,
  whereToReport: { address: '1 Test St', mapHref: null, supervisorName: null, supervisorPhone: null, detachmentPhone: null },
})

const cacheHas = (has: boolean) => {
  const match = vi.fn(async () => (has ? new Response('<html></html>') : undefined))
  vi.stubGlobal('caches', { open: vi.fn(async () => ({ match, keys: async () => [] })) })
}

function setOnline(online: boolean) {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(online)
}

beforeEach(async () => {
  spy.admitted.mockClear()
  _resetOfflineDBForTests()
  await openOfflineDB()
  await idbClear('meta')
  setOnline(false)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('offline hub identity parts (A8.4, A8.5)', () => {
  it("hint: wrong owner -> Needs signal on every plain form row, and no account A cards", async () => {
    await putCachedIdentity(guardOf('A'))
    await writeDataOwner('A')
    cacheHas(true) // a shell is cached, and it could be A's
    mockLocalUser('B')
    render(<OfflinePage />)
    const rows = await screen.findAllByText('Needs signal')
    expect(rows.length).toBeGreaterThanOrEqual(2) // guard set: UIR + sound-off (+ beyond 12 hours)
    expect(screen.queryByText('Where to report')).toBeNull()
    expect(screen.queryByText('SYNTHETIC-DET')).toBeNull()
  })

  it('a form row whose shell is cached for the signed-in owner shows no hint', async () => {
    await putCachedIdentity(guardOf('A'))
    await writeDataOwner('A')
    cacheHas(true)
    mockLocalUser('A')
    render(<OfflinePage />)
    expect(await screen.findByText('Where to report')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryAllByText('Needs signal')).toHaveLength(0))
  })

  it('no hint while online (forms open normally)', async () => {
    setOnline(true)
    cacheHas(false)
    mockLocalUser('A')
    render(<OfflinePage />)
    await act(async () => {})
    expect(screen.queryAllByText('Needs signal')).toHaveLength(0)
  })

  it("hub cards hidden on unknown even with A's identity and dataOwner saying A", async () => {
    await putCachedIdentity(guardOf('A'))
    await writeDataOwner('A')
    cacheHas(true)
    mockLocalUser({ kind: 'unknown' })
    render(<OfflinePage />)
    await waitFor(() => expect(spy.admitted).toHaveBeenCalled())
    await act(async () => {})
    expect(screen.queryByText('Where to report')).toBeNull()
    expect(screen.queryByText('SYNTHETIC-DET')).toBeNull()
    // and the shell is not a ready one: dataOwner alone never admits
    expect((await screen.findAllByText('Needs signal')).length).toBeGreaterThan(0)
  })

  it('shows the cards for the matching cookie (control)', async () => {
    await putCachedIdentity(guardOf('A'))
    mockLocalUser('A')
    render(<OfflinePage />)
    expect(await screen.findByText('SYNTHETIC-DET')).toBeInTheDocument()
  })

  it('cards hide at once when the cookie moves to another account, before any re-read finishes', async () => {
    await putCachedIdentity(guardOf('A'))
    mockLocalUser('A')
    render(<OfflinePage />)
    await screen.findByText('SYNTHETIC-DET')
    mockLocalUser('B')
    // bare-act-ok: asserts the state BEFORE the async identity re-read settles; an awaited act would let it finish
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(screen.queryByText('SYNTHETIC-DET')).toBeNull()
  })

  it('deny/revision notices for another resource do not re-render the hub cards', async () => {
    await putCachedIdentity(guardOf('A'))
    mockLocalUser('A')
    render(<OfflinePage />)
    await screen.findByText('SYNTHETIC-DET')
    const calls = spy.admitted.mock.calls.length
    await act(async () => {
      sendNotice({ kind: 'deny', resource: 'employees', etag: 'e1' })
      sendNotice({ kind: 'revision', resource: 'employees', n: 3 })
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(spy.admitted.mock.calls.length).toBe(calls)
    // a notice about the identity resource itself does re-read it
    await act(async () => {
      sendNotice({ kind: 'revision', resource: 'identity', n: 4 })
    })
    await waitFor(() => expect(spy.admitted.mock.calls.length).toBeGreaterThan(calls))
  })

  describe('online-only Confirm arrival row', () => {
    const ROW = 'Confirm arrival on post'
    const withArrival = (v: unknown): CachedIdentity => ({ ...guardOf('A'), arrivalAvailable: v } as unknown as CachedIdentity)

    it('shows for the admitted identity when arrivalAvailable is true', async () => {
      await putCachedIdentity(withArrival(true))
      mockLocalUser('A')
      render(<OfflinePage />)
      expect(await screen.findByText(ROW)).toBeInTheDocument()
    })

    it.each([['false', false], ['missing', undefined], ['non-boolean', 'true']])('is hidden (and so is its heading note) when arrivalAvailable is %s', async (_n, v) => {
      await putCachedIdentity(withArrival(v))
      mockLocalUser('A')
      render(<OfflinePage />)
      await screen.findByText('SYNTHETIC-DET')
      expect(screen.queryByText(ROW)).toBeNull()
      expect(screen.queryByText(/These open when you/)).toBeNull()
    })

    it('is hidden with no cached identity', async () => {
      mockLocalUser('A')
      render(<OfflinePage />)
      await act(async () => {})
      expect(screen.queryByText(ROW)).toBeNull()
      expect(screen.queryByText(/These open when you/)).toBeNull()
    })

    it("is hidden for another account's identity and for an unknown session", async () => {
      await putCachedIdentity(withArrival(true))
      mockLocalUser('B')
      const { unmount } = render(<OfflinePage />)
      await act(async () => {})
      expect(screen.queryByText(ROW)).toBeNull()
      unmount()
      mockLocalUser({ kind: 'unknown' })
      render(<OfflinePage />)
      await act(async () => {})
      expect(screen.queryByText(ROW)).toBeNull()
    })
  })
})
