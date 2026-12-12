// The Addresses to confirm page hands the database the detachment the user picked and nothing when they picked none.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const loadList = vi.fn()
vi.mock('@/lib/accessibility/address-check/supervisor-loader', () => ({ loadSupervisorAddressList: (...a: unknown[]) => loadList(...a) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/components/supervisors-portal/EmptyState', () => ({ default: () => null }))
const client = vi.fn((_p: unknown) => null)
vi.mock('../AddressesToConfirmClient', () => ({ default: (p: unknown) => client(p) }))
const access = {
  isAdmin: false, isSupervisor: true, userId: 'u1', detachmentIds: ['dA', 'dB'], supervisors: [],
  detachments: [
    { id: 'dA', name: 'A', status: 'active', clientId: null, clientName: null },
    { id: 'dB', name: 'B', status: 'active', clientId: null, clientName: null },
  ],
}
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdminPage: async () => access }))

import Page from '../page'

beforeEach(() => { client.mockReset(); loadList.mockReset(); loadList.mockResolvedValue({ ok: true, rows: [], liveSince: null, waitingCount: 0 }) })
const scopeArg = () => loadList.mock.calls[0][4]

describe('Addresses to confirm page: the portal pick reaches the list', () => {
  it('no pick: detachmentIds is null (the whole supervisor)', async () => {
    await Page({ searchParams: Promise.resolve({}) })
    expect(scopeArg()).toEqual({ detachmentIds: null })
  })

  it('?det= narrows to that detachment (supervisor of A and B picks A)', async () => {
    await Page({ searchParams: Promise.resolve({ det: 'dA' }) })
    expect(scopeArg()).toEqual({ detachmentIds: ['dA'] })
  })

  it('?dets= narrows to the picked ones, and a detachment outside the caller\'s access is dropped, not trusted', async () => {
    await Page({ searchParams: Promise.resolve({ dets: 'dB,dX' }) })
    expect(scopeArg()).toEqual({ detachmentIds: ['dB'] })
  })

  it('a ?det= the caller does not own reads nothing (access denied page), never the whole list', async () => {
    await Page({ searchParams: Promise.resolve({ det: 'dX' }) })
    expect(loadList).not.toHaveBeenCalled()
  })

  it('the recent tab carries the same pick', async () => {
    await Page({ searchParams: Promise.resolve({ det: 'dB', tab: 'recent' }) })
    expect(loadList.mock.calls[0].slice(2, 5)).toEqual(['recent', null, { detachmentIds: ['dB'] }])
  })

  it('a pick that is a strict subset of the supervisor\'s detachments passes the ids and says the list is narrowed', async () => {
    const el = await Page({ searchParams: Promise.resolve({ det: 'dA' }) })
    expect(scopeArg()).toEqual({ detachmentIds: ['dA'] })
    expect((el as { props: { narrowed: boolean } }).props.narrowed).toBe(true)
  })

  it('a pick that covers the whole set (a stale ?dets= falls back to everything) passes null and is not labelled narrowed', async () => {
    const el = await Page({ searchParams: Promise.resolve({ dets: 'dX' }) })
    expect(scopeArg()).toEqual({ detachmentIds: null })
    expect((el as { props: { narrowed: boolean } }).props.narrowed).toBe(false)
  })
})
