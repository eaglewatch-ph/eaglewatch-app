import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadPoolScope } from '@/lib/allowance/pool-scope-loader'
import { dcByDetachment, rosterClusterKey } from '@/lib/allowance/roster-clusters'
import { fakeSupabase } from './fake-supabase'

const TODAY = '2026-10-14'
const det = (id: string, over: Record<string, unknown> = {}) => ({ id, name: id.toUpperCase(), parent_detachment_id: null, status: 'operational', end_date: null, reliever_ratio: null, ...over })
const sup = (id: string, d: string, emp: string, position: string) => ({
  id, detachment_id: d, employee_id: emp, position, shift: null, employees: { full_name: `Name ${emp}`, guard_code: `G-${emp}`, status: 'active' },
})
const PLACE = { area: 'NCR', city: 'Pasig' }
// ids sort: 'a-main-dc' < 'a0000'..'a1099' < 'z-sub-dc'. Row 1 is the MAIN's DC; the SUB's DC is row 1,102 — beyond the 1,000-row response cap.
const tables = () => ({
  detachments: [det('main'), det('sub', { parent_detachment_id: 'main' }), det('filler')],
  detachment_supervisors: [
    sup('a-main-dc', 'main', 'dc1', 'Detachment Commander'),
    ...Array.from({ length: 1100 }, (_, i) => sup(`a${String(i).padStart(4, '0')}`, 'filler', `fe${i}`, 'Supervisor')),
    sup('z-sub-dc', 'sub', 'dc1', 'Detachment Commander'),
  ],
  idof_entries: [], detachment_supervisor_allowance: [],
})

describe('HR roster cluster grouping comes from the complete loader result (E2 recheck P2#2)', () => {
  it('a sub\'s DC row beyond row 1,000 still groups the main and the sub into ONE cluster', async () => {
    const loaded = await loadPoolScope(fakeSupabase(tables(), [], { cap: 1000 }), ['main', 'sub', 'filler'], TODAY, { stored: 'all', topologyDate: TODAY })
    const dc = dcByDetachment(loaded.supervisorRows)
    expect(dc.get('main')).toBe('dc1')
    expect(dc.get('sub')).toBe('dc1')                                                        // would be undefined with an unpaged, capped read
    const keyOf = (id: string) => rosterClusterKey({ id, ...PLACE }, dc.get(id))
    expect(keyOf('sub')).toBe(keyOf('main'))                                                  // one cluster -> one roster row, not two pooled-actual duplicates
    expect(keyOf('main')).toBe('dc:dc1|NCR|Pasig')
    expect(keyOf('filler')).toBe('det:filler')                                               // no DC -> its own cluster, as today
  })
  it('a failed supervisors read fails the page loudly: it never degrades to fragmented clusters', async () => {
    await expect(loadPoolScope(fakeSupabase(tables(), [], { fail: 'detachment_supervisors' }), ['main', 'sub', 'filler'], TODAY, { stored: 'all', topologyDate: TODAY })).rejects.toThrow()
  })
  it('the page no longer reads DCs on its own (structural)', () => {
    const src = readFileSync(join(process.cwd(), 'app/dashboard/admin/human-resources/supervisors/page.tsx'), 'utf8')
    expect(src).not.toMatch(/dcRows/)
    expect(src).toMatch(/dcByDetachment\(/)
    expect(src).toMatch(/rosterClusterKey\(/)
  })
})
