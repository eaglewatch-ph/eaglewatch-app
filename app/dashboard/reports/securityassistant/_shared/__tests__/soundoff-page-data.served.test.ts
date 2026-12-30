import { describe, it, expect, vi } from 'vitest'
import { buildSoundoffPageData } from '../soundoff-page-data'

// A reader that would hand back a number for any guard: if the loader ever asks for guard PII again, it shows up in the payload.
const { loadEmployeePii } = vi.hoisted(() => ({
  loadEmployeePii: vi.fn(async (ids: string[]) => new Map(ids.map((id) => [id, { contact_number: '+639170000000' }]))),
}))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii }))
const admin = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => admin.client }))

// A dated sound-off grid draws the stores SERVED on that date: an auto-closed store is still on the grid for dates up to
// its last day (and outside any closed period of a reopened store), and gone after.

const IDOF = (detachment_id: string) => ({
  id: `idof-${detachment_id}`, detachment_id, post_type: 'permanent', request_type: 'increase',
  start_date: '2026-01-01', end_date: null,
  sun_ds_count: 1, mon_ds_count: 1, tue_ds_count: 1, wed_ds_count: 1, thu_ds_count: 1, fri_ds_count: 1, sat_ds_count: 1,
  sun_ns_count: 0, mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0, thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0,
  hours_per_day: 8, shift: 'day',
})
const DET = (id: string, name: string, status: string, end_date: string | null) => ({
  id, name, city: 'Iloilo', area: null, store_group: 1, status, end_date, ds_count: 0, ns_count: 0,
  duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: null,
})
const SOUNDOFF = (id: string, detachment_id: string, date = '2026-10-02') => ({
  id, guard_id: 'g1', detachment_id, type: 'start', shift: 'DS', hours_rendered: null, photo_url: null, photo_source: null,
  latitude: null, longitude: null, submitted_at: `${date}T09:00:00+08:00`, updated_at: null, submitted_by: '',
  last_edited_by: null, edit_reason_code: null, edit_reason_detail: null, employees: { full_name: 'Guard', contact_number: null },
})

function fake(dets: ReturnType<typeof DET>[], closures: Array<{ detachment_id: string; closed_from: string; closed_to: string }> = [], filedOn?: string) {
  const rows: Record<string, unknown[]> = {
    detachments: dets,
    idof_entries: dets.map((d) => IDOF(d.id)),
    guard_soundoffs: dets.map((d, i) => SOUNDOFF(`so-${i}`, d.id, filedOn)),
    detachment_closures: closures,
  }
  const chain = (table: string): unknown => {
    const proxy: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') return (res: (v: unknown) => unknown) => res({ data: rows[table] ?? [], error: null })
        if (prop === 'single' && table === 'clients') return () => Promise.resolve({ data: { id: 'c1' }, error: null })
        return () => proxy
      },
      apply() { return proxy },
    })
    return proxy
  }
  const client = {
    from: (table: string) => chain(table),
    rpc: vi.fn(async (name: string) => name === 'load_store_groups'
      ? { data: { branches: [], names: [], relievers: [] }, error: null }
      : { data: [], error: null }),
  }
  admin.client = client
  return client
}

const run = (sb: unknown, dateStr: string) => buildSoundoffPageData({
  supabase: sb as never, clientName: 'Planet Sports', userId: 'u1', isAdmin: true, isSA: false, dateStr,
})
const gridIds = (data: Awaited<ReturnType<typeof run>>) =>
  data.saSections.flatMap((s) => s.groups.flatMap((g) => g.detachments.map((d) => d.id))).sort()

describe('buildSoundoffPageData — stores served on the viewed date', () => {
  const dets = [DET('open', 'Open Store', 'operational', null), DET('closed', 'Closed Store', 'terminated', '2026-10-02')]

  it('draws a closed store on its last day, and on earlier dates', async () => {
    expect(gridIds(await run(fake(dets), '2026-10-02'))).toEqual(['closed', 'open'])
    expect(gridIds(await run(fake(dets), '2026-09-15'))).toEqual(['closed', 'open'])
  })

  it('drops it the day after its last day, and its sound-offs surface as unmatched', async () => {
    const data = await run(fake(dets, [], '2026-10-03'), '2026-10-03')
    expect(gridIds(data)).toEqual(['open'])
    expect(data.unmatchedSoundoffs.map((u) => [u.detachmentName, u.reason])).toEqual([['Closed Store', 'terminated']])
  })

  it('a terminated store with no end_date is never drawn', async () => {
    expect(gridIds(await run(fake([DET('open', 'Open Store', 'operational', null), DET('legacy', 'Legacy', 'terminated', null)]), '2026-09-15'))).toEqual(['open'])
  })

  it('drops a closed store on a day inside a closed period of a reopened store', async () => {
    const sb = () => fake(dets, [{ detachment_id: 'closed', closed_from: '2026-09-10', closed_to: '2026-09-20' }])
    expect(gridIds(await run(sb(), '2026-09-15'))).toEqual(['open'])
    expect(gridIds(await run(sb(), '2026-09-21'))).toEqual(['closed', 'open'])
  })
})

describe('buildSoundoffPageData — guard phone numbers', () => {
  it('never reads or sends a guard phone: the on-duty list carries no phone field', async () => {
    loadEmployeePii.mockClear()
    const data = await run(fake([DET('open', 'Open Store', 'operational', null)]), '2026-10-02')
    const onDuty = data.saSections.flatMap((s) => s.groups.flatMap((g) => g.detachments.flatMap((d) => d.onDutyGuards)))
    expect(onDuty).toHaveLength(1)   // a guard really is on duty, so the field would be there if it were sent
    expect(loadEmployeePii).not.toHaveBeenCalled()
    const { reusedPhotoIds: _streamed, ...payload } = data
    expect(JSON.stringify(payload)).not.toMatch(/phone|\+639170000000/)
  })
})
