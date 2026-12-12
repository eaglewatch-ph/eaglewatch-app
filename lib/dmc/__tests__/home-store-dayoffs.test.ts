import { describe, it, expect } from 'vitest'
import { loadSiteAndHomeStoreEntries, splitSiteAndHomeStoreEntries, groupPlacedByDetachment, withHomeStoreDayOffs } from '../home-store-dayoffs'
import { buildDmcDayCell } from '../build-day-cell'
import { loadDtrRawEntries } from '@/lib/dtr/raw-export'

type Row = Record<string, unknown>
type RpcCall = { name: string; args: Record<string, unknown> }
/** Stand-in for supabase.rpc: records each call and answers with the given rows (the SQL function itself is proved by supabase/tests/dtr_entries_with_home_store_dayoffs.test.sql). */
function fakeRpc(data: Row[] | null, error: { message: string } | null = null) {
  const calls: RpcCall[] = []
  return { calls, supabase: { rpc: async (name: string, args: Record<string, unknown>) => { calls.push({ name, args }); return { data, error } } } }
}

const dayOff = (over: Row = {}): Row => ({
  id: 'e1', guard_id: 'g1', detachment_id: null, store_id: 's1', work_date: '2026-06-02', status: 'day_off', home_detachment_id: 'siteA', ...over,
})
const worked = (over: Row = {}): Row => ({
  id: 'w1', guard_id: 'g1', detachment_id: 'siteA', store_id: 's1', work_date: '2026-06-02', status: 'present', home_detachment_id: null, ...over,
})
const input = { periodStart: '2026-06-01', periodEnd: '2026-06-15' }

describe('loadSiteAndHomeStoreEntries (#2950)', () => {
  // Failure caught: a no-post Day-Off (detachment_id NULL, store = home store) is read by neither supervisor grid because
  // both filter `.in('detachment_id', ...)`; the home-store SA never sees the guard's Day-Off in their site's DTR.
  it('returns own-site entries and places a NULL-detachment Day-Off under its home site, read-only, without the helper field', async () => {
    const { supabase } = fakeRpc([dayOff(), worked({ id: 'w1', work_date: '2026-06-03' })])
    const { own, placed } = await loadSiteAndHomeStoreEntries(supabase, { ...input, visibleIds: ['siteA'] })
    expect(own.map((e) => e.id)).toEqual(['w1'])
    expect('home_detachment_id' in own[0]).toBe(false)
    expect(placed).toHaveLength(1)
    expect(placed[0].detachmentId).toBe('siteA')
    expect(placed[0].entry).toMatchObject({ id: 'e1', guard_id: 'g1', detachment_id: null, homeStoreReadOnly: true })
    expect('home_detachment_id' in placed[0].entry).toBe(false)
  })

  // Failure caught (R2/R3): chunked, paged requests are separate snapshots, so an entry could be dropped or doubled between them.
  // The whole visible list must go to the database function in ONE call (more than the old 50-id chunk), never split.
  it('sends the full site list, window and nothing else in a single rpc call', async () => {
    const visibleIds = Array.from({ length: 120 }, (_, i) => `site${i}`)
    const { supabase, calls } = fakeRpc([])
    await loadSiteAndHomeStoreEntries(supabase, { ...input, visibleIds })
    expect(calls).toEqual([{ name: 'dtr_entries_with_home_store_dayoffs', args: { p_detachment_ids: visibleIds, p_from: '2026-06-01', p_to: '2026-06-15' } }])
  })

  // Failure caught: a failed read turning into an empty grid / a short CSV that looks complete.
  it('throws on an rpc error or a missing payload and makes no call for an empty site list', async () => {
    const failing = fakeRpc(null, { message: 'boom' })
    await expect(loadSiteAndHomeStoreEntries(failing.supabase, { ...input, visibleIds: ['siteA'] })).rejects.toMatchObject({ message: 'boom' })
    // An empty-body reply (client gives { data: null, error: null }) is a failed read, not an empty client: the raw export must not write a header-only CSV.
    const emptyBody = fakeRpc(null)
    await expect(loadSiteAndHomeStoreEntries(emptyBody.supabase, { ...input, visibleIds: ['siteA'] })).rejects.toThrow()
    const none = fakeRpc([])
    expect(await loadSiteAndHomeStoreEntries(none.supabase, { ...input, visibleIds: [] })).toEqual({ own: [], placed: [] })
    expect(none.calls).toEqual([])
  })
})

describe('splitSiteAndHomeStoreEntries', () => {
  const visible = new Set(['siteA', 'siteD'])
  const rows = (...r: Row[]) => r as unknown as Parameters<typeof splitSiteAndHomeStoreEntries<{ id: string; guard_id: string; store_id: string | null; work_date: string; detachment_id: string | null; status?: string }>>[0]

  // Failure caught: showing a Day-Off in a grid whose site the viewer's scope does not include (a leak across sites), a Day-Off with no
  // known home site, or a null-detachment row that is not a Day-Off.
  it('drops a Day-Off whose home site is not visible or unknown, and a null-detachment row that is not a Day-Off', () => {
    const { own, placed } = splitSiteAndHomeStoreEntries(rows(
      dayOff({ id: 'ok', home_detachment_id: 'siteD' }),
      dayOff({ id: 'hidden-site', home_detachment_id: 'siteZ' }),
      dayOff({ id: 'no-store', store_id: null, home_detachment_id: null }),
      dayOff({ id: 'not-day-off', status: 'present' }),
      worked({ id: 'hidden-worked', detachment_id: 'siteZ' }),
    ), visible)
    expect(own).toEqual([])
    expect(placed.map((p) => [p.entry.id, p.detachmentId])).toEqual([['ok', 'siteD']])
  })
})

describe('loadDtrRawEntries (raw CSV export)', () => {
  // Failure caught: the export read only `.in('detachment_id')` rows, so the placed Day-Off the grid shows was missing from the file.
  it('returns own-site rows and the placed Day-Off as a raw row under its home store\'s site, marked read-only', async () => {
    const { supabase, calls } = fakeRpc([dayOff(), worked()])
    const { entries, homeStoreDayOffs } = await loadDtrRawEntries(supabase, ['siteA'], { from: '2026-06-01', to: '2026-06-15' })
    expect(calls).toHaveLength(1)
    expect(entries.map((e) => e.id)).toEqual(['w1'])
    expect(homeStoreDayOffs).toHaveLength(1)
    expect(homeStoreDayOffs[0]).toMatchObject({ id: 'e1', detachment_id: 'siteA', homeStoreReadOnly: true })
  })
})

describe('withHomeStoreDayOffs + buildDmcDayCell', () => {
  // Failure caught: the placed Day-Off looking like the site's own cell, so the grid opens the edit / confirm card for a row
  // with no post (the server would refuse or, worse, write against the wrong detachment). The cell must carry readOnly.
  it('merges the placed row into the site map, marked read-only; the site\'s own cell wins a clash', () => {
    const own = new Map([['g1', new Map([['2026-06-03', { id: 'own' }]])]])
    const placed = groupPlacedByDetachment(
      [
        { guard_id: 'g1', store_id: 's1', work_date: '2026-06-02', id: 'p1' },
        { guard_id: 'g1', store_id: 's1', work_date: '2026-06-03', id: 'p2' },
        { guard_id: 'g2', store_id: 's1', work_date: '2026-06-02', id: 'p3' },
      ].map((entry) => ({ detachmentId: 'siteA', entry: { ...entry, homeStoreReadOnly: true as const } })),
    )
    const merged = withHomeStoreDayOffs(own as Map<string, Map<string, { id: string }>>, placed.get('siteA'))
    expect([...merged.keys()].sort()).toEqual(['g1', 'g2'])
    expect(merged.get('g1')!.get('2026-06-03')).toEqual({ id: 'own' })
    expect(own.get('g1')!.has('2026-06-02')).toBe(false) // inputs untouched
    const placedRow = merged.get('g1')!.get('2026-06-02') as unknown as Parameters<typeof buildDmcDayCell>[0]
    const cell = buildDmcDayCell(
      { ...placedRow, status: 'day_off', is_extension: false } as Parameters<typeof buildDmcDayCell>[0],
      { start: null, end: null, dayOff: null }, new Map(),
    )
    expect(cell.readOnly).toBe(true)
    // An ordinary cell carries no readOnly key at all (grid payload unchanged).
    expect('readOnly' in buildDmcDayCell({ ...placedRow, homeStoreReadOnly: undefined } as Parameters<typeof buildDmcDayCell>[0], { start: null, end: null, dayOff: null }, new Map())).toBe(false)
  })
})
