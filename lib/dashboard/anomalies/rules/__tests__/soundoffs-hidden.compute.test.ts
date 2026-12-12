// soundoffs-hidden compute(): same verdicts as before, with narrow reads — sound-offs select only detachment_id (paged),
// and the IDOF ledger is fetched only for ACTIVE detachments (a terminated store is 'terminated' whatever its ledger says).
import { describe, it, expect } from 'vitest'
import { soundoffsHiddenRule } from '../soundoffs-hidden'
import type { AnomalyCtx } from '../../types'

type Row = Record<string, unknown>

const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const idofRow = (det: string, ds: number): Row => {
  const r: Row = { id: `i-${det}`, detachment_id: det, post_type: 'permanent', request_type: 'increase', start_date: '2020-01-01', end_date: null }
  for (const d of DOW) { r[`${d}_ds_count`] = ds; r[`${d}_ns_count`] = 0 }
  return r
}

function makeSupabase(tables: Record<string, Row[]>) {
  const log: { table: string; select?: string; inIds?: string[] }[] = []
  const from = (table: string) => {
    let rows = tables[table] ?? []
    let a = 0
    let z = Infinity
    const rec: { table: string; select?: string; inIds?: string[] } = { table }
    log.push(rec)
    const b: Record<string, unknown> = {}
    b.select = (c: string) => { rec.select = c; return b }
    for (const m of ['gte', 'lte', 'is', 'order']) b[m] = () => b
    b.in = (c: string, vs: string[]) => { rec.inIds = vs; rows = rows.filter((r) => vs.includes(r[c] as string)); return b }
    b.range = (x: number, y: number) => { a = x; z = y; return b }
    b.then = (res: (v: unknown) => unknown) => res({ data: rows.slice(a, z === Infinity ? undefined : z + 1), error: null, status: 200 })
    return b
  }
  return { supabase: { from }, log }
}

describe('soundoffsHiddenRule.compute', () => {
  it('flags terminated / no-idof / zero-idof stores, reading the ledger only for active ones', async () => {
    const { supabase, log } = makeSupabase({
      guard_soundoffs: [
        { id: 's1', detachment_id: 'dT' }, { id: 's2', detachment_id: 'dT' },
        { id: 's3', detachment_id: 'dN' }, { id: 's4', detachment_id: 'dOk' },
      ],
      detachments: [
        { id: 'dT', name: 'Terminated Store', status: 'terminated' },
        { id: 'dN', name: 'No Idof Store', status: 'operational' },
        { id: 'dOk', name: 'Fine Store', status: 'operational' },
      ],
      idof_entries: [idofRow('dOk', 2), idofRow('dT', 3)],
    })
    const res = await soundoffsHiddenRule.compute({ supabase, today: '2026-11-17' } as unknown as AnomalyCtx)

    expect(res.items.map((i) => [i.name, i.severity, i.subText])).toEqual([
      ['No Idof Store', 'warn', '1 sound-off today · no IDOF on file'],
      ['Terminated Store', 'danger', '2 sound-offs today · terminated store'],
    ])
    const idofReads = log.filter((l) => l.table === 'idof_entries')
    expect(idofReads.flatMap((l) => l.inIds ?? []).sort()).toEqual(['dN', 'dOk'])
    expect(idofReads.every((l) => l.select !== '*' && !!l.select?.includes('detachment_id'))).toBe(true)
    // the shared today's-sound-offs read (also used by understaffed / silent) projects both columns
    expect(log.find((l) => l.table === 'guard_soundoffs')?.select).toBe('detachment_id, guard_id')
  })

  // Catches: the alert flagging a store the grid now shows (an active store with a saved count and no IDOF rows).
  it('a saved-count store with no IDOF rows counts as live', async () => {
    const { supabase } = makeSupabase({
      guard_soundoffs: [{ id: 's1', detachment_id: 'dS' }, { id: 's2', detachment_id: 'dN' }],
      detachments: [
        { id: 'dS', name: 'Saved Count Store', status: 'operational', ds_count: 2, ns_count: 0 },
        { id: 'dN', name: 'Empty Store', status: 'operational', ds_count: 0, ns_count: 0 },
      ],
      idof_entries: [],
    })
    const res = await soundoffsHiddenRule.compute({ supabase, today: '2026-11-17' } as unknown as AnomalyCtx)
    expect(res.items.map((i) => i.name)).toEqual(['Empty Store'])
  })

  it('pages the sound-off read past the 1,000-row response cap', async () => {
    const many = Array.from({ length: 2300 }, (_, i) => ({ id: `s${String(i).padStart(5, '0')}`, detachment_id: 'dN' }))
    const { supabase } = makeSupabase({
      guard_soundoffs: many,
      detachments: [{ id: 'dN', name: 'No Idof Store', status: 'operational' }],
      idof_entries: [],
    })
    // The fake honours .range; the loop in fetchAllRows must keep asking until a short page.
    const res = await soundoffsHiddenRule.compute({ supabase, today: '2026-11-17' } as unknown as AnomalyCtx)
    expect(res.items[0].subText).toBe('2300 sound-offs today · no IDOF on file')
  })
})
