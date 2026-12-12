// The raw DTR entries export, end to end through the real handler with an
// in-memory PostgREST: scope (SA / admin / supervisor), foreign `sa=` intersected
// away, the window gate, the page's status/q filters, and the CSV shape.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type FakeRpcs, type InjectedError } from '@/lib/export/__tests__/fake-supabase'

const { createClient, getAuthUser, loadDarContext, logAuditEvent } = vi.hoisted(() => ({ createClient: vi.fn(), getAuthUser: vi.fn(), loadDarContext: vi.fn(), logAuditEvent: vi.fn() }))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/auth', () => ({ getAuthUser }))
vi.mock('@/lib/dmc/dar-context', () => ({ loadDarContext }))
const loadWindows = vi.hoisted(() => vi.fn())
vi.mock('@/lib/coverage-windows', () => ({ loadViewerCoverageWindows: loadWindows }))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`NEXT_REDIRECT:${to}`) },
}))

import { dtrRawExportResponse } from './raw-export-handler'

const OPTS = { clientName: 'McDonalds', clientSlug: 'mcdonalds' }
const entry = (id: string, det: string, guard: string, name: string, date: string, extra: Record<string, unknown> = {}) => ({
  id, guard_id: guard, detachment_id: det, work_date: date,
  time_in: `${date}T00:00:00Z`, time_out: `${date}T10:00:00Z`,
  hours_worked: 10, hours_rendered: 10, is_extension: false, status: 'present', shift: 'DS',
  confirmed_at: null, confirmed_by: null, manually_edited_at: null,
  edit_reason_code: null, edit_reason_detail: null, flag_type: null, source: null, updated_at: null,
  employees: { full_name: name, guard_code: `G-${guard}` },
  ...extra,
})
const sa = (det: string, emp: string, name: string) => ({
  detachment_id: det, employee_id: emp, employees: { id: emp, full_name: name, employee_type: 'sa' },
})

function world() {
  return {
    profiles: [
      { id: 'uA', roles: ['sa', 'supervisor'], status: 'active' }, { id: 'uB', roles: ['sa', 'supervisor'], status: 'active' },
      { id: 'uAdmin', roles: ['admin'], status: 'active' }, { id: 'uSup', roles: ['supervisor'], status: 'active' },
      { id: 'uGuard', roles: ['guard'], status: 'active' }, { id: 'uOrphanSa', roles: ['sa'], status: 'active' }, { id: 'uNoAsg', roles: ['sa', 'supervisor'], status: 'active' },
    ],
    clients: [{ id: 'c1', name: 'McDonalds' }, { id: 'c2', name: 'Planet Sports' }],
    detachments: [
      { id: 'd1', client_id: 'c1', name: 'Alpha One', status: 'operational', store_group: 1, batch_id: null },
      { id: 'd2', client_id: 'c1', name: 'Alpha Two', status: 'operational', store_group: 1, batch_id: null },
      { id: 'd3', client_id: 'c1', name: 'Bravo Three', status: 'operational', store_group: 2, batch_id: null },
      { id: 'd4', client_id: 'c1', name: 'Terminated Four', status: 'terminated', store_group: 2, batch_id: null },
      { id: 'd9', client_id: 'c2', name: 'Other Client', status: 'operational', store_group: 1, batch_id: null },
    ],
    detachment_supervisors: [sa('d1', 'eA', 'SA Alpha'), sa('d2', 'eA', 'SA Alpha'), sa('d3', 'eB', 'SA Bravo'), sa('d9', 'eB', 'SA Bravo')],
    employees: [
      { id: 'eA', user_id: 'uA', linked_user_ids: [], employee_type: 'sa', full_name: 'SA Alpha' },
      { id: 'eB', user_id: 'uB', linked_user_ids: [], employee_type: 'sa', full_name: 'SA Bravo' },
      { id: 'eC', user_id: 'uC', linked_user_ids: [], employee_type: 'guard', full_name: 'Confirmer Cee' },
      { id: 'eN', user_id: 'uNoAsg', linked_user_ids: [], employee_type: 'sa', full_name: 'SA Nobody' },
      { id: 'eS', user_id: 'uSup', linked_user_ids: [], employee_type: 'supervisor', full_name: 'Sup Alpha' },
    ],
    dtr_entries: [
      entry('e1', 'd1', 'g1', 'Ana Reyes', '2026-10-01', { confirmed_at: '2026-10-02T01:00:00Z', confirmed_by: 'uC', source: 'dar' }),
      entry('e2', 'd2', 'g2', 'Ben Cruz', '2026-10-02', { is_extension: true, flag_type: 'extension' }),
      entry('e3', 'd3', 'g3', 'Cara Dizon', '2026-10-03', { source: 'dar' }),
      entry('e4', 'd4', 'g4', 'Dino Terminated', '2026-10-03'),
      entry('e5', 'd9', 'g5', 'Evan OtherClient', '2026-10-03'),
      entry('e6', 'd1', 'g1', 'Ana Reyes', '2026-09-01'), // outside the window
      entry('e7', 'd1', 'g6', 'Fe Day-Off', '2026-10-04', { status: 'day_off', hours_worked: 8, hours_rendered: null }),
      entry('e8', 'd1', 'g1', 'Ana Reyes', '2026-10-05', { manually_edited_at: '2026-10-06T02:00:00Z', edit_reason_code: 'typo', edit_reason_detail: 'wrong out' }),
    ],
  }
}

let fake: ReturnType<typeof fakeSupabase>
// load_store_groups: d1/d2 are Group 1 (named Iloilo), d3 is Group 2 (no name).
const snapshotRpc = () => ({
  data: {
    branches: [
      { id: 'd1', store_group: 1, status: 'operational', sa_key: 'k', sa_name_raw: null },
      { id: 'd2', store_group: 1, status: 'operational', sa_key: 'k', sa_name_raw: null },
      { id: 'd3', store_group: 2, status: 'operational', sa_key: 'k', sa_name_raw: null },
    ],
    names: [{ store_group: 1, name: 'Iloilo' }],
  },
})
let dtrRpcCalls: Array<{ p_detachment_ids: string[]; p_from: string; p_to: string }> = []
function as(
  userId: string | null, errors?: Record<string, InjectedError>, rpcs: FakeRpcs = { load_store_groups: snapshotRpc },
  extra?: { [T in 'detachments' | 'dtr_entries' | 'detachment_supervisors' | 'detachment_closures']?: Array<Record<string, unknown>> },
) {
  const w = world() as Record<string, Array<Record<string, unknown>>>
  for (const [t, more] of Object.entries(extra ?? {})) w[t] = [...(w[t] ?? []), ...(more ?? [])]
  dtrRpcCalls = []
  // dtr_entries_with_home_store_dayoffs, for the sites asked for and the window (the SQL function itself is proved by supabase/tests/dtr_entries_with_home_store_dayoffs.test.sql).
  const dtrRpc = (args: unknown) => {
    const a = args as { p_detachment_ids: string[]; p_from: string; p_to: string }
    dtrRpcCalls.push(a)
    return { data: (w.dtr_entries ?? []).filter((e) => a.p_detachment_ids.includes(e.detachment_id as string) && (e.work_date as string) >= a.p_from && (e.work_date as string) <= a.p_to) }
  }
  fake = fakeSupabase(w, { userId: userId ?? undefined, errors, rpcs: { dtr_entries_with_home_store_dayoffs: dtrRpc, ...rpcs } })
  createClient.mockResolvedValue(fake.client)
  getAuthUser.mockResolvedValue(userId ? { id: userId, email: null } : null)
}
const url = (q: Record<string, string> = {}) =>
  new Request('http://x/export?' + new URLSearchParams({ periodStart: '2026-10-01', periodEnd: '2026-10-15', ...q }))
async function rows(res: Response) {
  const text = await res.text()
  const lines = text.split('\r\n')
  return { header: lines[0], body: lines.slice(1).filter(Boolean), text }
}
/** Minimal RFC-4180 line split (the file quotes any cell holding a comma). */
function cells(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let q = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++ } else if (c === '"') q = false
      else cur += c
    } else if (c === '"') q = true
    else if (c === ',') { out.push(cur); cur = '' } else cur += c
  }
  out.push(cur)
  return out
}
// The detachment ids every DTR read carried (the one dtr_entries_with_home_store_dayoffs call).
const dtrIns = () => dtrRpcCalls.flatMap((c) => c.p_detachment_ids)

const emptyDarCtx = () => ({
  ownedByDet: new Map(), ownsFromByDet: new Map(), sessionsByDet: new Map(), resolutionsByKey: new Map(), error: null,
})
beforeEach(() => { vi.clearAllMocks(); loadDarContext.mockResolvedValue(emptyDarCtx()); loadWindows.mockResolvedValue({ ok: true, windows: [] }) })

describe('dtr raw export — access', () => {
  it('redirects the signed-out to /login', async () => {
    as(null)
    await expect(dtrRawExportResponse(url(), OPTS)).rejects.toThrow('NEXT_REDIRECT:/login')
  })
  it('403s a role the DTR page is not for (guard)', async () => {
    as('uGuard')
    expect((await dtrRawExportResponse(url(), OPTS)).status).toBe(403)
  })
})

describe('dtr raw export — audit', () => {
  it('writes one dtr.export.raw audit row per served file (counts and enums only, no search text)', async () => {
    as('uA')
    const res = await dtrRawExportResponse(url({ status: 'all', q: 'ana' }), OPTS)
    expect(res.status).toBe(200)
    const { body } = await rows(res)
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    const call = logAuditEvent.mock.calls[0][0]
    expect(call.action).toBe('dtr.export.raw')
    expect(call.resourceType).toBe('dtr_export')
    expect(call.metadata).toMatchObject({
      client: 'mcdonalds', period_start: '2026-10-01', period_end: '2026-10-15', rows: body.length, detachments: 2, searched: true,
    })
    expect(JSON.stringify(call.metadata)).not.toContain('ana')
  })
  it('writes nothing for a refused (403) or malformed (400) request', async () => {
    as('uGuard')
    expect((await dtrRawExportResponse(url(), OPTS)).status).toBe(403)
    as('uA')
    expect((await dtrRawExportResponse(url({ periodStart: 'nope' }), OPTS)).status).toBe(400)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})

describe('dtr raw export — coverage (read-only)', () => {
  it('a scoped SA covering d3 in the window gets its rows too; a window outside the period adds nothing', async () => {
    as('uA')
    loadWindows.mockResolvedValue({ ok: true, windows: [{ detachmentId: 'd3', from: '2026-10-01', until: '2026-10-15' }] })
    const { body } = await rows(await dtrRawExportResponse(url(), OPTS))
    expect(body.join('\n')).toContain('Cara Dizon')
    expect(new Set(dtrIns())).toEqual(new Set(['d1', 'd2', 'd3']))
    as('uA')
    loadWindows.mockResolvedValue({ ok: true, windows: [{ detachmentId: 'd3', from: '2026-08-01', until: '2026-08-15' }] })
    expect((await rows(await dtrRawExportResponse(url(), OPTS))).body.join('\n')).not.toContain('Cara Dizon')
  })
})

describe('dtr raw export — coverage read failure', () => {
  it.each(['uA', 'uSup'])('a failed coverage read is a 500, not a 200 file missing the covered store (%s)', async (user) => {
    as(user)
    loadWindows.mockResolvedValue({ ok: false })
    const res = await dtrRawExportResponse(url(), OPTS)
    expect(res.status).toBe(500)
    expect(await res.text()).not.toMatch(/Ana Reyes|Ben Cruz|Cara Dizon/)
    expect(dtrRpcCalls).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})

describe('dtr raw export — scope', () => {
  it("limits a scoped SA to their own detachments and never queries a foreign id", async () => {
    as('uA')
    const res = await dtrRawExportResponse(url(), OPTS)
    expect(res.status).toBe(200)
    const { body } = await rows(res)
    expect(body.map((l) => l.split(',')[2])).toEqual(['Ana Reyes', 'Ben Cruz', 'Fe Day-Off', 'Ana Reyes'])
    expect(body.join('\n')).not.toMatch(/Cara Dizon|Terminated|OtherClient/)
    expect(new Set(dtrIns())).toEqual(new Set(['d1', 'd2']))
  })

  it('intersects away a foreign `sa=` param for a scoped SA', async () => {
    as('uA')
    const { text } = await rows(await dtrRawExportResponse(url({ sa: 'eB' }), OPTS))
    expect(text).not.toContain('Cara Dizon')
    expect(text).toContain('Ben Cruz')
    expect(new Set(dtrIns())).toEqual(new Set(['d1', 'd2']))
  })

  it('gives an SA with no employee row an empty (header-only) file, not the whole client', async () => {
    as('uOrphanSa')
    const { body } = await rows(await dtrRawExportResponse(url(), OPTS))
    expect(body).toEqual([])
    expect(dtrIns()).toEqual([])
  })

  it('serves an admin the whole ACTIVE client (not terminated, not another client)', async () => {
    as('uAdmin')
    const { text } = await rows(await dtrRawExportResponse(url(), OPTS))
    for (const n of ['Ana Reyes', 'Ben Cruz', 'Cara Dizon']) expect(text).toContain(n)
    expect(text).not.toMatch(/Terminated|OtherClient/)
    expect(text).not.toContain('2026-09-01') // outside the window
  })

  it('lets an admin narrow with `sa=`', async () => {
    as('uAdmin')
    const { body } = await rows(await dtrRawExportResponse(url({ sa: 'eB' }), OPTS))
    expect(body).toHaveLength(1)
    expect(body[0]).toContain('Cara Dizon')
  })

  // Row-scoped RLS: a supervisor reads only their own stores, so the file covers only those (never the whole client),
  // whatever `sa=` says. Here the supervisor's own assignment is d2 only.
  it('a pure supervisor exports only their own stores; `sa=` cannot widen it', async () => {
    const own = { detachment_supervisors: [{ detachment_id: 'd2', employee_id: 'eS', employees: { id: 'eS', full_name: 'Sup Alpha', employee_type: 'supervisor' } }] }
    const queries: Record<string, string>[] = [{}, { sa: 'eA' }, { sa: 'eB' }]
    for (const q of queries) {
      as('uSup', undefined, undefined, own)
      const sup = await rows(await dtrRawExportResponse(url(q), OPTS))
      expect(sup.text).toContain('Ben Cruz') // d2
      expect(sup.text).not.toMatch(/Ana Reyes|Cara Dizon|Evan OtherClient/)
    }
  })

  it('a supervisor with no assignment exports nothing, not the whole client', async () => {
    as('uSup')
    const sup = await rows(await dtrRawExportResponse(url(), OPTS))
    expect(sup.text).not.toMatch(/Ana Reyes|Ben Cruz|Cara Dizon/)
  })

  it('names the file after the client and window', async () => {
    as('uAdmin')
    const res = await dtrRawExportResponse(url(), OPTS)
    expect(res.headers.get('Content-Disposition')).toContain('dtr-raw-mcdonalds-2026-10-01_2026-10-15.csv')
    expect(res.headers.get('Content-Type')).toContain('text/csv')
  })
})

describe('dtr raw export — fails closed when a scope read fails', () => {
  const leaked = (text: string) => /Ana Reyes|Ben Cruz|Cara Dizon/.test(text)

  it.each<[string, string, Record<string, InjectedError>]>([
    ['profile read errors', 'uA', { profiles: { message: 'boom' } }],
    ['profile read has no response (status 0)', 'uA', { profiles: { status: 0 } }],
    ['client read errors', 'uA', { clients: {} }],
    ['SA assignments read errors', 'uA', { detachment_supervisors: {} }],
    ['SA employee lookup errors', 'uA', { employees: {} }],
    ['detachments read errors', 'uA', { detachments: {} }],
    ['SA assignments read errors, for an admin', 'uAdmin', { detachment_supervisors: {} }],
    ['client read has no response (status 0), for a supervisor', 'uSup', { clients: { status: 0 } }],
  ])('500s and leaks nothing when the %s', async (_n, user, errors) => {
    as(user, errors)
    const res = await dtrRawExportResponse(url(), OPTS)
    expect(res.status).toBe(500)
    expect(leaked(await res.text())).toBe(false)
    expect(dtrRpcCalls).toEqual([])
  })

  it("never looks up an admin's employee row (scope needs it only for a scoped SA)", async () => {
    as('uAdmin', { employees: {} })
    // window with no confirmed_by, so the Confirmed-By name lookup is not issued either
    const res = await dtrRawExportResponse(url({ periodStart: '2026-10-02', periodEnd: '2026-10-03' }), OPTS)
    expect(res.status).toBe(200)
    expect(fake.calls.filter((c) => c.table === 'employees')).toEqual([])
  })

  it('a failing Confirmed-By name read rejects (500 via Next) rather than shipping blank names', async () => {
    as('uAdmin', { employees: {} })
    await expect(dtrRawExportResponse(url(), OPTS)).rejects.toBeDefined()
  })

  it('a scoped SA whose assignment lookup SUCCEEDS with zero rows gets zero detachments, not the client', async () => {
    as('uNoAsg')
    const res = await dtrRawExportResponse(url(), OPTS)
    expect(res.status).toBe(200)
    expect((await rows(res)).body).toEqual([])
    expect(dtrIns()).toEqual([])
  })
})

describe('dtr raw export — group label (parity with the pivot search)', () => {
  it('q matches the group label: "iloilo" finds every store in Group 1, and the Group column carries it', async () => {
    as('uAdmin')
    const { body } = await rows(await dtrRawExportResponse(url({ q: 'ILOILO' }), OPTS))
    expect(body.map((l) => cells(l)[2]).sort()).toEqual(['Ana Reyes', 'Ana Reyes', 'Ben Cruz', 'Fe Day-Off'].sort())
    expect(body.every((l) => cells(l)[4] === 'Group 1 · Iloilo')).toBe(true)
  })
  it('"group 2" finds the unnamed Group 2 store only', async () => {
    as('uAdmin')
    const { body } = await rows(await dtrRawExportResponse(url({ q: 'group 2' }), OPTS))
    expect(body).toHaveLength(1)
    expect(cells(body[0])[2]).toBe('Cara Dizon')
    expect(cells(body[0])[4]).toBe('Group 2')
  })
  it('a FAILED snapshot is a label problem, not scope: still 200, number-only labels from the raw column', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    as('uAdmin', undefined, { load_store_groups: () => ({ error: { message: 'down' } }) })
    const res = await dtrRawExportResponse(url(), OPTS)
    expect(res.status).toBe(200)
    const { body } = await rows(res)
    expect(body.length).toBeGreaterThan(0)
    expect(body.filter((l) => cells(l)[3] === 'Alpha One').every((l) => cells(l)[4] === 'Group 1')).toBe(true)
    // the name is gone, so a name search finds nothing — exactly what the page's chip shows then
    as('uAdmin', undefined, { load_store_groups: () => ({ error: { message: 'down' } }) })
    expect((await rows(await dtrRawExportResponse(url({ q: 'iloilo' }), OPTS))).body).toEqual([])
    spy.mockRestore()
  })
  it('scope is unaffected by the snapshot: a scoped SA still sees only their stores when it fails', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    as('uA', undefined, { load_store_groups: () => ({ error: { message: 'down' } }) })
    const { text } = await rows(await dtrRawExportResponse(url(), OPTS))
    expect(text).not.toContain('Cara Dizon')
    spy.mockRestore()
  })
})

describe('dtr raw export — window', () => {
  it.each<[string, Record<string, string>]>([
    ['missing', { periodStart: '', periodEnd: '' }],
    ['> 93 days', { periodStart: '2026-01-01', periodEnd: '2026-10-15' }],
    ['reversed', { periodStart: '2026-10-15', periodEnd: '2026-10-01' }],
    ['not a date', { periodStart: '2026-13-45', periodEnd: '2026-10-01' }],
  ])('400s %s', async (_n, q) => {
    as('uAdmin')
    const res = await dtrRawExportResponse(url(q), OPTS)
    expect(res.status).toBe(400)
    expect(dtrRpcCalls).toEqual([])
  })

  it('allows exactly 93 days', async () => {
    as('uAdmin')
    const res = await dtrRawExportResponse(url({ periodStart: '2026-07-01', periodEnd: '2026-10-01' }), OPTS)
    expect(res.status).toBe(200)
    as('uAdmin')
    expect((await dtrRawExportResponse(url({ periodStart: '2026-07-01', periodEnd: '2026-10-02' }), OPTS)).status).toBe(400) // 94 days
  })
})

describe('dtr raw export — page filters', () => {
  it('status=edited keeps the whole row of a guard with an edited day', async () => {
    as('uAdmin')
    const { body } = await rows(await dtrRawExportResponse(url({ status: 'edited' }), OPTS))
    expect(body.every((l) => l.includes('Ana Reyes'))).toBe(true)
    expect(body).toHaveLength(2) // e1 + e8 (g1's two in-window entries), like the grid row
  })
  it('status=day_off and status=extension', async () => {
    as('uAdmin')
    expect((await rows(await dtrRawExportResponse(url({ status: 'day_off' }), OPTS))).body).toHaveLength(1)
    expect((await rows(await dtrRawExportResponse(url({ status: 'extension' }), OPTS))).text).toContain('Ben Cruz')
  })
  it('q matches guard OR branch name, case-insensitively', async () => {
    as('uAdmin')
    expect((await rows(await dtrRawExportResponse(url({ q: 'BRAVO' }), OPTS))).body).toHaveLength(1)
    expect((await rows(await dtrRawExportResponse(url({ q: 'ben c' }), OPTS))).body).toHaveLength(1)
  })
})

// Cara (d3, e3) has a DAR cell of 10h but sounded off for 4h: a DAR-vs-sound-off conflict, and that is
// her ONLY attention item. Ana (d1, e1) has the same kind of disagreement, but already resolved on these values.
describe('dtr raw export — flagged chip counts open DAR conflicts, like the grid', () => {
  const sess = (det: string, guard: string, date: string) => ({
    guardId: guard, guardName: 'x', workDate: date, detachmentId: det,
    startAt: `${date}T00:00:00Z`, endAt: `${date}T04:00:00Z`, hours: 4, isDayOff: false,
    darClaims: 1, darEntryId: 'dar-' + guard, darDetachmentId: det, darDrafts: 0,
  })
  const keepDar = {
    choice: 'keep_dar', resolvedAt: '2026-10-05T00:00:00Z', resolvedByName: 'SA', note: null,
    dar: { status: 'present', timeIn: '2026-10-01T00:00:00Z', timeOut: '2026-10-01T10:00:00Z', hours: 10 },
    soundoff: { startAt: '2026-10-01T00:00:00Z', endAt: '2026-10-01T04:00:00Z', isDayOff: false, hours: 4 },
  }
  const ctx = (over: Record<string, unknown> = {}) => ({
    ownedByDet: new Map([['d1', new Set(['2026-10-01'])], ['d3', new Set(['2026-10-03'])]]),
    ownsFromByDet: new Map([['d1', '2026-10-01'], ['d3', '2026-10-01']]),
    sessionsByDet: new Map([['d1', [sess('d1', 'g1', '2026-10-01')]], ['d3', [sess('d3', 'g3', '2026-10-03')]]]),
    resolutionsByKey: new Map([['d1|g1|2026-10-01', [keepDar]]]),
    error: null, ...over,
  })

  it('includes a guard whose ONLY attention item is an open conflict; excludes one whose conflict is resolved', async () => {
    as('uAdmin')
    loadDarContext.mockResolvedValue(ctx())
    const { text, body } = await rows(await dtrRawExportResponse(url({ status: 'flagged' }), OPTS))
    expect(text).toContain('Cara Dizon')
    expect(text).not.toContain('Ana Reyes')
    expect(body).toHaveLength(1)
  })
  it('a resolution at ANOTHER site does not hide the conflict from the export either', async () => {
    as('uAdmin')
    loadDarContext.mockResolvedValue(ctx({ resolutionsByKey: new Map([['dOther|g1|2026-10-01', [keepDar]]]) }))
    const { text } = await rows(await dtrRawExportResponse(url({ status: 'flagged' }), OPTS))
    expect(text).toContain('Ana Reyes')
  })
  it('loads the conflict facts for exactly the scoped detachments and the requested window', async () => {
    as('uAdmin')
    await dtrRawExportResponse(url({ status: 'flagged' }), OPTS)
    expect(loadDarContext).toHaveBeenCalledTimes(1)
    const arg = loadDarContext.mock.calls[0][0]
    expect([...arg.detachmentIds].sort()).toEqual(['d1', 'd2', 'd3'])
    expect(arg).toMatchObject({ periodStart: '2026-10-01', periodEnd: '2026-10-15' })
  })
  it('other chips and the unfiltered export never pay for the conflict read', async () => {
    as('uAdmin')
    await dtrRawExportResponse(url({ status: 'edited' }), OPTS)
    await dtrRawExportResponse(url(), OPTS)
    expect(loadDarContext).not.toHaveBeenCalled()
  })
  it('refuses a flagged export (503) when the conflict facts cannot be read, rather than ship a short file', async () => {
    as('uAdmin')
    loadDarContext.mockResolvedValue(ctx({ error: 'Could not load sound-off comparisons for DAR sites.' }))
    const res = await dtrRawExportResponse(url({ status: 'flagged' }), OPTS)
    expect(res.status).toBe(503)
  })
})

describe('dtr raw export — CSV shape', () => {
  it('has the agreed columns and PHT, status-aware values', async () => {
    as('uAdmin')
    const { header, body } = await rows(await dtrRawExportResponse(url(), OPTS))
    expect(header).toBe(
      'Work Date,Guard Code,Guard Name,Detachment,Group,Shift,Time In,Time Out,Hours,Status,Extension,Confirmed At,Confirmed By,Manually Edited At,Edit Reason,Flag',
    )
    const ana = body.find((l) => l.startsWith('2026-10-01'))!
    expect(ana).toContain('G-g1')
    expect(ana).toContain('"Oct 1, 2026, 8:00:00 AM"') // 00:00Z → 08:00 PHT
    expect(ana).toContain('Confirmer Cee')
    const dayOff = body.find((l) => l.startsWith('2026-10-04'))!
    expect(cells(dayOff)[8]).toBe('0') // stale hours_worked on a day-off never counts
    const edited = body.find((l) => l.startsWith('2026-10-05'))!
    expect(edited).toContain('typo: wrong out')
  })
})

describe('dtr raw export — closed stores', () => {
  // d5 closed inside the window, d6 closed before it, d7 closed inside it but closed (reopen gap) for every served day of it.
  const closedWorld = {
    detachments: [
      { id: 'd5', client_id: 'c1', name: 'Closed Five', status: 'terminated', end_date: '2026-10-10', store_group: 2, batch_id: null },
      { id: 'd6', client_id: 'c1', name: 'Closed Six', status: 'terminated', end_date: '2026-09-20', store_group: 2, batch_id: null },
      { id: 'd7', client_id: 'c1', name: 'Closed Seven', status: 'terminated', end_date: '2026-10-12', store_group: 2, batch_id: null },
    ],
    dtr_entries: [
      entry('e10', 'd5', 'g10', 'Gia Closedfive', '2026-10-09'),
      entry('e11', 'd6', 'g11', 'Hal Closedsix', '2026-10-03'),
      entry('e12', 'd7', 'g12', 'Ivy Closedseven', '2026-10-03'),
    ],
    detachment_supervisors: [sa('d5', 'eA', 'SA Alpha')],
    detachment_closures: [{ id: 'cl1', detachment_id: 'd7', closed_from: '2026-10-01', closed_to: '2026-10-12' }],
  }

  it('an admin file carries a store that closed inside the window, not one closed before it or closed for all of it', async () => {
    as('uAdmin', undefined, undefined, closedWorld)
    const { text } = await rows(await dtrRawExportResponse(url(), OPTS))
    expect(text).toContain('Gia Closedfive')
    expect(text).not.toMatch(/Hal Closedsix|Ivy Closedseven/)
    // the coarse filter asks from the window start
    expect(fake.calls.some((c) => c.table === 'detachments' && c.ors.some((o) => o.includes('end_date.gte.2026-10-01')))).toBe(true)
  })

  it('a window starting after its last day drops it', async () => {
    as('uAdmin', undefined, undefined, closedWorld)
    const { text } = await rows(await dtrRawExportResponse(url({ periodStart: '2026-10-11', periodEnd: '2026-10-25' }), OPTS))
    expect(text).not.toContain('Gia Closedfive')
  })

  it('a scoped SA assigned to the closed store gets its rows; one who is not does not', async () => {
    as('uA', undefined, undefined, closedWorld)
    expect((await rows(await dtrRawExportResponse(url(), OPTS))).text).toContain('Gia Closedfive')
    as('uB', undefined, undefined, closedWorld)
    expect((await rows(await dtrRawExportResponse(url(), OPTS))).text).not.toContain('Gia Closedfive')
  })
})
