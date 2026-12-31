import { describe, it, expect, vi } from 'vitest'
import { buildSoundoffPageData } from '../soundoff-page-data'

// No guard PII is needed here, and the real helper would build a service-role client.
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: async () => new Map() }))
const admin = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => admin.client }))

// The Day-off panel must put a store under the SAME SA the grid beside it does (D6: one canonical sa_key from SQL),
// not under whichever 'Security Assistant' junction row happened to come last.

const SA_REAL = '11111111-1111-4111-8111-111111111111'    // employee_type 'sa': the canonical key for store d1
const SA_OTHER = '22222222-2222-4222-8222-222222222222'   // someone else also listed as 'Security Assistant' on d1

const IDOF = (detachment_id: string) => ({
  id: `idof-${detachment_id}`, detachment_id, post_type: 'permanent', request_type: 'increase',
  start_date: '2026-01-01', end_date: null,
  sun_ds_count: 1, mon_ds_count: 1, tue_ds_count: 1, wed_ds_count: 1, thu_ds_count: 1, fri_ds_count: 1, sat_ds_count: 1,
  sun_ns_count: 0, mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0, thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0,
  hours_per_day: 8, shift: 'day',
})
const DET = (id: string, name: string, store_group: number) => ({
  id, name, city: 'Iloilo', area: null, store_group, status: 'operational', ds_count: 0, ns_count: 0,
  duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: null,
})
const DAY_OFF = (id: string, guard_id: string, detachment_id: string, guard: string) => ({
  id, guard_id, detachment_id, type: 'day_off', shift: 'DS', hours_rendered: null, photo_url: null, photo_source: null,
  latitude: null, longitude: null, submitted_at: '2026-10-02T09:00:00+08:00', updated_at: null, submitted_by: '',
  last_edited_by: null, edit_reason_code: null, edit_reason_detail: null, employees: { full_name: guard, contact_number: null },
})

type Branch = { id: string; name: string; store_group: number; status: string; sa_key: string; sa_name_raw: string | null }

function fake(opts: { branches: Branch[]; junction: { detachment_id: string; employee_id: string }[] }) {
  const detIds = opts.branches.map((b) => b.id)
  const rows: Record<string, unknown[]> = {
    detachments: opts.branches.map((b) => DET(b.id, b.name, b.store_group)),
    idof_entries: detIds.map(IDOF),
    guard_soundoffs: detIds.map((id, i) => DAY_OFF(`so-${i}`, `guard-${i}`, id, `Guard ${i}`)),
    detachment_supervisors: opts.junction,
    employees: [{ id: SA_REAL, full_name: 'Real Sa' }, { id: SA_OTHER, full_name: 'Other Person' }],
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
      ? { data: { branches: opts.branches, names: [], relievers: [] }, error: null }
      : { data: [], error: null }),
  }
  admin.client = client
  return client
}

const run = (sb: unknown, extra: Record<string, unknown> = {}) => buildSoundoffPageData({
  supabase: sb as never, clientName: 'Planet Sports', userId: 'u1', isAdmin: true, isSA: false, dateStr: '2026-10-02', ...extra,
})

describe('buildSoundoffPageData — Day-off panel uses the canonical SA key', () => {
  it('a store with two Security Assistant rows sits under the same SA in the grid and in the panel', async () => {
    const sb = fake({
      branches: [{ id: 'd1', name: 'Store One', store_group: 1, status: 'operational', sa_key: SA_REAL, sa_name_raw: null }],
      // Last row wins in the old map: SA_OTHER. The canonical key (what SQL computed, and the grid uses) is SA_REAL.
      junction: [{ detachment_id: 'd1', employee_id: SA_REAL }, { detachment_id: 'd1', employee_id: SA_OTHER }],
    })
    const data = await run(sb)

    const gridSa = data.saSections.find((s) => s.groups.some((g) => g.detachments.some((d) => d.id === 'd1')))
    expect(gridSa?.saKey).toBe(SA_REAL)
    expect(gridSa?.saName).toBe('Real Sa')

    expect(data.saGroups).toHaveLength(1)
    expect(data.saGroups[0].saKey).toBe(gridSa?.saKey)
    expect(data.saGroups[0].saName).toBe(gridSa?.saName)
    expect(data.saGroups[0].guards.map((g) => g.detachmentName)).toEqual(['Store One'])
  })

  it('a raw-keyed SA (no employee row) shows its raw label in the panel, not "No SA Assigned"', async () => {
    const sb = fake({
      branches: [{ id: 'd2', name: 'Store Two', store_group: 2, status: 'operational', sa_key: 'raw:dee lim', sa_name_raw: 'Dee Lim' }],
      junction: [],
    })
    const data = await run(sb)

    expect(data.saSections.map((s) => s.saName)).toEqual(['Dee Lim'])
    expect(data.saGroups.map((g) => g.saName)).toEqual(['Dee Lim'])
    expect(data.saGroups[0].saKey).toBe('raw:dee lim')
  })

  it('two different raw SAs stay two panel groups with distinct keys (a raw SA has no employee id, so only the key tells them apart)', async () => {
    const sb = fake({
      branches: [
        { id: 'd2', name: 'Store Two', store_group: 2, status: 'operational', sa_key: 'raw:dee lim', sa_name_raw: 'Dee Lim' },
        { id: 'd3', name: 'Store Three', store_group: 3, status: 'operational', sa_key: 'raw:ann cruz', sa_name_raw: 'Ann Cruz' },
      ],
      junction: [],
    })
    const data = await run(sb)
    expect(data.saGroups.map((g) => g.saKey).sort()).toEqual(['raw:ann cruz', 'raw:dee lim'])
    expect(data.saGroups.map((g) => g.saName)).toEqual(['Ann Cruz', 'Dee Lim'])
  })

  it('an unassigned store still reads "No SA Assigned"', async () => {
    const sb = fake({
      branches: [{ id: 'd4', name: 'Store Four', store_group: 4, status: 'operational', sa_key: 'unassigned', sa_name_raw: null }],
      junction: [],
    })
    const data = await run(sb)
    expect(data.saGroups.map((g) => g.saName)).toEqual(['No SA Assigned'])
    expect(data.saGroups[0].saKey).toBe('unassigned')
  })

  it('includeGroups:false has no snapshot: the panel falls back to the junction map (last row wins), keyed by that SA', async () => {
    const sb = fake({
      branches: [{ id: 'd1', name: 'Store One', store_group: 1, status: 'operational', sa_key: SA_REAL, sa_name_raw: null }],
      junction: [{ detachment_id: 'd1', employee_id: SA_REAL }, { detachment_id: 'd1', employee_id: SA_OTHER }],
    })
    const data = await run(sb, { includeGroups: false })
    expect(sb.rpc.mock.calls.filter(([n]) => n === 'load_store_groups')).toHaveLength(0)
    expect(data.saGroups.map((g) => g.saName)).toEqual(['Other Person'])
    expect(data.saGroups[0].saKey).toBe(SA_OTHER)
  })
})
