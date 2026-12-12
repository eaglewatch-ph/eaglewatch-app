import { describe, it, expect, vi, beforeEach } from 'vitest'
import { getSaScopeForEmployee, isOperationalDetachmentStatus, loadDetachmentStatuses } from '../scope'

type Det = { id: string; status: string | null; clientName: string }

/** Minimal PostgREST fake: the SA's assignment rows + the detachments table (read by id chunk, paged). */
function fakeSb(opts: {
  stores: Array<{ id: string; name: string; detachment_id: string | null }>
  supervised: string[]
  detachments: Det[]
  detachmentsError?: boolean
}) {
  return {
    from: (table: string) => {
      if (table === 'sa_store_assignments') {
        return { select: () => ({ eq: () => Promise.resolve({ data: opts.stores.map((s) => ({ store_id: s.id, stores: { ...s, clients: { id: 'c', name: opts.detachments.find((d) => d.id === s.detachment_id)?.clientName ?? 'X' }, detachments: null } })), error: null }) }) }
      }
      if (table === 'detachment_supervisors') {
        return { select: () => ({ eq: () => ({ eq: () => Promise.resolve({ data: opts.supervised.map((d) => ({ detachment_id: d })), error: null }) }) }) }
      }
      if (table === 'detachments') {
        return {
          select: (cols: string) => ({
            in: (_col: string, ids: string[]) => {
              const rows = opts.detachments.filter((d) => ids.includes(d.id)).map((d) => (
                cols.includes('status') ? { id: d.id, status: d.status } : { id: d.id, clients: { name: d.clientName } }))
              const builder = {
                order: () => builder,
                range: (from: number, to: number) => Promise.resolve(opts.detachmentsError
                  ? { data: null, error: { message: 'boom' } }
                  : { data: rows.slice(from, to + 1), error: null }),
              }
              return builder
            },
          }),
        }
      }
      throw new Error(`unexpected table ${table}`)
    },
  }
}

const dets = (statusOfClosed: string): Det[] => [
  { id: 'd-live', status: 'operational', clientName: 'McDonalds' },
  { id: 'd-closed', status: statusOfClosed, clientName: 'Planet Sports' },
]
const base = {
  stores: [
    { id: 's-live', name: 'Live Store', detachment_id: 'd-live' },
    { id: 's-closed', name: 'Closed Store', detachment_id: 'd-closed' },
  ],
  supervised: ['d-live', 'd-closed'],
}

describe('isOperationalDetachmentStatus', () => {
  it('operational and single_post stay; terminated goes; unknown stays', () => {
    expect(isOperationalDetachmentStatus('operational')).toBe(true)
    expect(isOperationalDetachmentStatus('single_post')).toBe(true)
    expect(isOperationalDetachmentStatus('terminated')).toBe(false)
    expect(isOperationalDetachmentStatus(null)).toBe(true)
    expect(isOperationalDetachmentStatus(undefined)).toBe(true)
  })
})

describe('getSaScopeForEmployee: terminated stores', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}) })

  it('hides a store (and its detachment, client tile) whose detachment is terminated', async () => {
    const scope = await getSaScopeForEmployee(fakeSb({ ...base, detachments: dets('terminated') }), 'sa-1')
    expect(scope.storeIds).toEqual(['s-live'])
    expect(scope.stores.map((s) => s.id)).toEqual(['s-live'])
    expect(scope.detachmentIds).toEqual(['d-live'])
    expect(Object.keys(scope.detachmentClients)).toEqual(['d-live'])
    expect(scope.clients).toEqual(['McDonalds'])
  })

  it('shows it again once the store is back to operational (assignment rows were kept)', async () => {
    const scope = await getSaScopeForEmployee(fakeSb({ ...base, detachments: dets('operational') }), 'sa-1')
    expect(scope.storeIds).toEqual(['s-closed', 's-live'])
    expect(scope.detachmentIds.sort()).toEqual(['d-closed', 'd-live'])
    expect(scope.clients).toEqual(['McDonalds', 'Planet Sports'])
  })

  it('a detachment-only assignment to a terminated store is hidden too', async () => {
    const scope = await getSaScopeForEmployee(
      fakeSb({ stores: [], supervised: ['d-live', 'd-closed'], detachments: dets('terminated') }), 'sa-1')
    expect(scope.detachmentIds).toEqual(['d-live'])
  })

  it('keeps a store with no detachment_id (nothing to judge it by)', async () => {
    const scope = await getSaScopeForEmployee(
      fakeSb({ stores: [{ id: 's-ps', name: 'PS', detachment_id: null }], supervised: [], detachments: [] }), 'sa-1')
    expect(scope.storeIds).toEqual(['s-ps'])
  })

  it('a failing status read degrades to the full scope (warn), never an empty one', async () => {
    const scope = await getSaScopeForEmployee(fakeSb({ ...base, detachments: dets('terminated'), detachmentsError: true }), 'sa-1')
    expect(scope.storeIds.sort()).toEqual(['s-closed', 's-live'])
    expect(console.warn).toHaveBeenCalled()
  })
})

describe('loadDetachmentStatuses', () => {
  it('chunks past 50 ids and returns id -> status', async () => {
    const all: Det[] = Array.from({ length: 120 }, (_, i) => ({ id: `d${i}`, status: i === 7 ? 'terminated' : 'operational', clientName: 'X' }))
    const map = await loadDetachmentStatuses(fakeSb({ stores: [], supervised: [], detachments: all }), all.map((d) => d.id))
    expect(Object.keys(map)).toHaveLength(120)
    expect(map.d7).toBe('terminated')
  })
  it('no ids → {} without a query', async () => {
    expect(await loadDetachmentStatuses({ from: () => { throw new Error('no query') } }, [])).toEqual({})
  })
})
