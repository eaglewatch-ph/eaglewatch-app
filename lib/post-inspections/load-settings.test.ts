import { describe, it, expect, vi, beforeEach } from 'vitest'

// The settings editor's concurrency token is inspection_configs.updated_at (the round-windows rev), read by the
// SAME loader that reads the windows in a separate request. If the windows were read first and a save landed
// before the config read, the editor would hold OLD windows with a CURRENT token, and its next save would pass the
// revision check and silently overwrite the other admin's edit. So the config is read strictly BEFORE the windows:
// the token can only be older than the windows (a later save then gets EWT01, a safe refusal).
const h = vi.hoisted(() => ({
  log: [] as string[],
  release: null as null | (() => void),
  noDetachment: false,
}))

function table(name: string) {
  const q: Record<string, unknown> = {}
  const result = (): Promise<unknown> => {
    h.log.push(`${name}:issued`)
    if (name === 'inspection_configs') {
      // the config read stays pending until the test releases it
      return new Promise((res) => { h.release = () => { h.log.push('inspection_configs:resolved'); res({ data: { rev: 7 }, error: null }) } })
    }
    const data = name === 'detachments' ? (h.noDetachment ? null : { id: 'd1', name: 'Det' })
      : name === 'inspection_round_windows' ? [{ round_no: 1 }] : []
    return Promise.resolve({ data, error: null })
  }
  for (const m of ['select', 'eq', 'order', 'in']) q[m] = () => q
  q.maybeSingle = () => result()
  q.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => result().then(res, rej)
  return q
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: (t: string) => table(t) }) }))

import { loadInspectionSettings } from './load-settings'

beforeEach(() => { h.log = []; h.release = null; h.noDetachment = false })
const tick = () => new Promise((r) => setTimeout(r, 0))

describe('loadInspectionSettings — the config (rev) is read strictly before the windows', () => {
  it('the windows query is not even issued until the config query has resolved', async () => {
    const p = loadInspectionSettings('d1')
    await tick(); await tick()
    expect(h.log).toContain('inspection_configs:issued')
    expect(h.log).not.toContain('inspection_round_windows:issued')
    h.release!()
    const out = await p
    expect(h.log.indexOf('inspection_configs:resolved')).toBeLessThan(h.log.indexOf('inspection_round_windows:issued'))
    expect(out?.roundWindows).toEqual([{ round_no: 1 }])
    expect(out?.config).toEqual({ rev: 7 })
  })
  it('the other reads are not serialised behind the config (they are issued while it is pending)', async () => {
    const p = loadInspectionSettings('d1')
    await tick(); await tick()
    for (const t of ['detachments', 'inspection_quadrants', 'inspection_assignments', 'detachment_posts']) {
      expect(h.log).toContain(`${t}:issued`)
    }
    h.release!()
    await p
  })
  it('a missing detachment still returns null', async () => {
    h.noDetachment = true
    const p = loadInspectionSettings('d1')
    await tick(); await tick()
    h.release!()
    expect(await p).toBeNull()
  })
})
