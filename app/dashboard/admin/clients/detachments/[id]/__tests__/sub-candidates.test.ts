import { describe, expect, it, vi } from 'vitest'

import { loadSubCandidates } from '../sub-candidates'
import { explainSubSite, type MainFacts, type SiteFacts } from '../sub-site-reasons'

type Call = { op: string; args: unknown[] }
function fakeSupabase(candidates: unknown[], parents: unknown[], fail = false) {
  const calls: Call[] = []
  let table = 0
  return {
    calls,
    client: {
      from() {
        const which = table++
        const q: Record<string, unknown> = {}
        for (const m of ['select', 'eq', 'is', 'in', 'neq', 'not', 'or', 'order', 'range']) {
          q[m] = (...args: unknown[]) => { calls.push({ op: `${which}:${m}`, args }); return q }
        }
        q.then = (resolve: (v: unknown) => unknown) =>
          resolve(fail ? { data: null, error: { message: 'boom' } } : { data: which === 0 ? candidates : parents, error: null })
        return q
      },
    },
  }
}

const TODAY = '2026-10-14'

describe('loadSubCandidates', () => {
  it('offers same company AND area, top-level, live, not the main office, not itself; drops detachments that already have subs', async () => {
    const f = fakeSupabase(
      [
        { id: 'a', name: 'Annex', city: 'Pasig', status: 'operational' },
        { id: 'b', name: 'Big Main', city: 'Pasig', status: 'operational' },
      ],
      [{ parent_detachment_id: 'b' }],
    )
    const res = await loadSubCandidates(f.client as never, { mainId: 'm', clientId: 'c', area: 'NCR', today: TODAY })
    expect(res).toEqual({ rows: [{ id: 'a', name: 'Annex', city: 'Pasig', status: 'operational' }], failed: false })
    const ops = f.calls.filter((c) => c.op.startsWith('0:')).map((c) => [c.op, ...c.args])
    expect(ops).toEqual(expect.arrayContaining([
      ['0:eq', 'client_id', 'c'], ['0:eq', 'area', 'NCR'], ['0:is', 'parent_detachment_id', null],
      ['0:eq', 'is_main_office', false], ['0:in', 'status', ['operational', 'single_post']], ['0:neq', 'id', 'm'],
    ]))
  })

  it('excludes expired detachments: end_date null or on/after today', async () => {
    const f = fakeSupabase([], [])
    await loadSubCandidates(f.client as never, { mainId: 'm', clientId: 'c', area: 'NCR', today: TODAY })
    expect(f.calls.filter((c) => c.op === '0:or').map((c) => c.args)).toEqual([['end_date.is.null,end_date.gte.2026-10-14']])
  })

  it('no company or no area: nothing to offer, no query', async () => {
    const f = fakeSupabase([], [])
    expect(await loadSubCandidates(f.client as never, { mainId: 'm', clientId: 'c', area: null, today: TODAY })).toEqual({ rows: [], failed: false })
    expect(await loadSubCandidates(f.client as never, { mainId: 'm', clientId: null, area: 'NCR', today: TODAY })).toEqual({ rows: [], failed: false })
    expect(f.calls).toHaveLength(0)
  })

  it('a failed read says so instead of looking like "nothing to add"', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const f = fakeSupabase([], [], true)
    expect(await loadSubCandidates(f.client as never, { mainId: 'm', clientId: 'c', area: 'NCR', today: TODAY })).toEqual({ rows: [], failed: true })
    spy.mockRestore()
  })
})

describe('loadSubCandidates — Suggested tag', () => {
  const cand = (id: string, name: string) => ({ id, name, city: 'Pasig', status: 'operational', client_id: 'c', area: 'NCR', end_date: null, parent_detachment_id: null, is_main_office: false })
  const MAIN = { id: 'm', name: 'Accenture Cyber Park', client_id: 'c', area: 'NCR', status: 'operational', end_date: null, parent_detachment_id: null, is_main_office: false }

  function db(rows: unknown[], dismissals: unknown[], failDismissals = false) {
    let n = 0
    return {
      get fromCalls() { return n },
      from() {
        const which = n++
        const q: Record<string, unknown> = {}
        for (const k of ['select', 'eq', 'is', 'in', 'neq', 'not', 'or', 'order', 'range']) q[k] = () => q
        q.then = (resolve: (v: unknown) => unknown) =>
          resolve(which === 2 && failDismissals ? { data: null, error: { message: 'x' } }
            : { data: which === 0 ? rows : which === 1 ? [] : dismissals, error: null })
        return q
      },
    }
  }
  it("tags and sorts the matcher's suggestions first; the rest stay untagged", async () => {
    const res = await loadSubCandidates(db([cand('z', 'Zeta Site'), cand('a', 'Accenture Cyber Park ADHOC')], []) as never,
      { mainId: 'm', clientId: 'c', area: 'NCR', main: MAIN, today: TODAY })
    expect(res.rows.map((r) => [r.id, r.suggested ?? false])).toEqual([['a', true], ['z', false]])
  })

  it('a dismissed pair is not tagged', async () => {
    const d = { main_id: 'm', sub_id: 'a', main_name: 'Accenture Cyber Park', sub_name: 'Accenture Cyber Park ADHOC', note: null, dismissed_at: 'x' }
    const res = await loadSubCandidates(db([cand('a', 'Accenture Cyber Park ADHOC')], [d]) as never,
      { mainId: 'm', clientId: 'c', area: 'NCR', main: MAIN, today: TODAY })
    expect(res.rows[0].suggested).toBeUndefined()
  })

  it('a failed dismissals read drops the tags only - the list itself still loads', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await loadSubCandidates(db([cand('a', 'Accenture Cyber Park ADHOC')], [], true) as never,
      { mainId: 'm', clientId: 'c', area: 'NCR', main: MAIN, today: TODAY })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith('[sub-candidates] suggestion tags skipped', expect.objectContaining({ mainId: 'm', error: expect.anything() }))
    spy.mockRestore()
    expect(res.failed).toBe(false)
    expect(res.rows).toHaveLength(1)
    expect(res.rows[0].suggested).toBeUndefined()
  })

  it('without a main nothing is tagged and no dismissals read happens (A5 behaviour)', async () => {
    const d = db([cand('a', 'Accenture Cyber Park ADHOC')], [])
    const res = await loadSubCandidates(d as never, { mainId: 'm', clientId: 'c', area: 'NCR', today: TODAY })
    // Only the candidates read (from #0) and the existing-mains read (#1) - never a third from() for dismissals.
    expect(d.fromCalls).toBe(2)
    expect(res.rows[0]).not.toHaveProperty('suggested')
  })
})

// "Can't find a site?" search: one plain reason per site, in the order the picker's own filter and the DB trigger apply.
describe('explainSubSite', () => {
  const MAIN: MainFacts = { id: 'm', name: 'HTI Panel', client_id: 'c-panel', client_name: 'HTI Panel', area: 'NCR', status: 'operational', end_date: null }
  const site = (over: Partial<SiteFacts> = {}): SiteFacts => ({
    id: 's', name: 'HTI IUB', status: 'operational', end_date: null, is_main_office: false,
    client_id: 'c-panel', client_name: 'HTI Panel', area: 'NCR', parent_detachment_id: null, parent_name: null, has_subs: false, ...over,
  })
  const explain = (over: Partial<SiteFacts> = {}) => explainSubSite(site(over), MAIN, TODAY)
  const href = (id: string) => `/dashboard/admin/clients/detachments/${id}`

  it("different client names both clients and links to the site's own page (the HTI IUB case: left out silently before)", () => {
    expect(explain({ client_id: 'c-iub', client_name: 'HTI IUB' })).toEqual({
      kind: 'blocked', text: 'HTI IUB is under client HTI IUB, not HTI Panel — change its client first.', href: href('s'), linkLabel: 'Open HTI IUB',
    })
  })

  it("different area names both areas and links to the site's page", () => {
    expect(explain({ area: 'Region IV' })).toEqual({
      kind: 'blocked', text: 'HTI IUB is in area Region IV, not NCR — change its area first.', href: href('s'), linkLabel: 'Open HTI IUB',
    })
  })

  it("a site with sub-detachments of its own says it is a main, linking to its page", () => {
    const v = explain({ has_subs: true })
    expect(v).toMatchObject({ kind: 'blocked', href: href('s') })
    expect(v.text).toMatch(/already has sub-detachments of its own/)
  })

  it("a sub elsewhere names the other main and links to the OTHER main's page, not the site's", () => {
    expect(explain({ parent_detachment_id: 'other', parent_name: 'Eton Tower' })).toEqual({
      kind: 'blocked', text: 'HTI IUB is already a sub-detachment of Eton Tower — unlink it there first.', href: href('other'), linkLabel: 'Open Eton Tower',
    })
  })

  it.each([
    ['terminated', { status: 'terminated' }],
    ['end date before today', { end_date: '2026-10-13' }],
  ])('closed (%s) is reported as closed even when client, area and parent also differ (order: closed first)', (_n, over) => {
    const v = explain({ ...over, client_id: 'c-iub', area: 'Region IV', parent_detachment_id: 'other', has_subs: true, is_main_office: true })
    expect(v.kind).toBe('blocked')
    expect(v.text).toBe("HTI IUB is closed or has ended, so it can't be added.")
  })

  it("an end date of today is still live (the trigger's live test is end_date >= today)", () => {
    expect(explain({ end_date: TODAY }).kind).toBe('listed')
  })

  it('the main office beats a client mismatch; this main itself beats the client/area checks', () => {
    expect(explain({ is_main_office: true, client_id: 'x' }).text).toMatch(/main office/)
    expect(explain({ id: 'm', client_id: 'x', area: 'y' }).text).toMatch(/can't be its own sub-detachment/)
  })

  it('client mismatch beats area mismatch, which beats has-subs, which beats already-a-sub', () => {
    const all = { client_id: 'x', area: 'y', has_subs: true, parent_detachment_id: 'o', parent_name: 'O' }
    expect(explain(all).text).toMatch(/under client/)
    expect(explain({ ...all, client_id: 'c-panel' }).text).toMatch(/is in area y/)
    expect(explain({ ...all, client_id: 'c-panel', area: 'NCR' }).text).toMatch(/sub-detachments of its own/)
  })

  it('a site the picker offers says it is already in the list above', () => {
    expect(explain()).toEqual({ kind: 'listed', text: "It's in the list above.", href: null, linkLabel: null })
  })

  it('a current sub of THIS main says it is already linked here and offers no unlink (it was told to leave its own main)', () => {
    expect(explain({ parent_detachment_id: 'm', parent_name: 'HTI Panel' })).toEqual({
      kind: 'blocked', text: 'HTI IUB is already a sub-detachment of this detachment (HTI Panel).', href: null, linkLabel: null,
    })
  })

  it.each([
    ['terminated', { status: 'terminated' }],
    ['end date before today', { end_date: '2026-10-13' }],
  ])('a closed main (%s) is named as the blocker: the trigger refuses a live sub under it', (_n, over) => {
    const v = explainSubSite(site(), { ...MAIN, ...over }, TODAY)
    expect(v).toMatchObject({ kind: 'blocked', href: href('m'), linkLabel: 'Open HTI Panel' })
    expect(v.text).toMatch(/HTI Panel is closed or has ended/)
  })

  it("a client/area mismatch on a pooled site says to unlink first and links the pool's page (the trigger refuses the change otherwise)", () => {
    const sub = explain({ client_id: 'c-iub', client_name: 'HTI IUB', parent_detachment_id: 'other', parent_name: 'Eton Tower' })
    expect(sub).toMatchObject({ kind: 'blocked', href: href('other'), linkLabel: 'Open Eton Tower' })
    expect(sub.text).toMatch(/sub-detachment of Eton Tower, so unlink it there first, then change its client/)
    const main = explain({ area: 'Region IV', has_subs: true })
    expect(main).toMatchObject({ kind: 'blocked', href: href('s'), linkLabel: 'Open HTI IUB' })
    expect(main.text).toMatch(/unlink those first, then change its area/)
  })

  it('a main with no client blames the main, not the searched site', () => {
    const v = explainSubSite(site({ client_id: 'c-iub' }), { ...MAIN, client_id: null, client_name: null }, TODAY)
    expect(v).toMatchObject({ kind: 'blocked', href: href('m'), linkLabel: 'Open HTI Panel' })
    expect(v.text).toBe('HTI Panel has no client yet — set its client first.')
  })
})
