// The raw guard sound-off export, end to end through the real handler with an
// in-memory PostgREST: same gate + scope as the History page, the page's filters,
// the bounded window, soft-deleted rows excluded, and EVERY row (past the page's
// 1,500 display cap and PostgREST's 1,000-row ceiling).
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type InjectedError } from '@/lib/export/__tests__/fake-supabase'
import { servedOrFilter } from '@/lib/detachments/served-on'

const { createClient, getAuthUser } = vi.hoisted(() => ({ createClient: vi.fn(), getAuthUser: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/auth', async (orig) => ({ ...(await orig<typeof import('@/lib/auth')>()), getAuthUser }))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`NEXT_REDIRECT:${to}`) },
}))

import { soundoffHistoryExportResponse } from './history-export-handler'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const C1 = id(901), C2 = id(902)
const D1 = id(1), D2 = id(2), D3 = id(3), D4 = id(4), D5 = id(5), D6 = id(6), D7 = id(7)
const EA = id(101), EB = id(102), ES = id(103)

const so = (n: number, det: string, at: string, o: Record<string, unknown> = {}) => ({
  id: id(5000 + n), type: 'start', shift: 'DS', hours_rendered: null, photo_url: `https://x.supabase.co/storage/v1/object/public/photos/${n}.jpg`,
  photo_source: 'camera', latitude: 14.5, longitude: 121.0, submitted_at: at, detachment_id: det, guard_id: id(200 + n),
  edit_reason_code: null, edit_reason_detail: null, deleted_at: null,
  employees: { full_name: `Guard ${n}`, guard_code: `GC${n}` },
  detachments: { name: `Det of ${det.slice(-2)}`, client_id: [D4].includes(det) ? C2 : C1 },
  ...o,
})
const asg = (det: string, emp: string) => ({ detachment_id: det, employee_id: emp })

function world(extraSoundoffs: Array<Record<string, unknown>> = []) {
  return {
    profiles: [
      { id: 'uA', roles: ['sa', 'supervisor'], status: 'active' }, { id: 'uSup', roles: ['supervisor'], status: 'active' },
      { id: 'uAdmin', roles: ['admin'], status: 'active' }, { id: 'uGuard', roles: ['guard'], status: 'active' },
      { id: 'uNoAsg', roles: ['sa', 'supervisor'], status: 'active' }, { id: 'uNoEmp', roles: ['sa'], status: 'active' },
    ],
    clients: [{ id: C1, name: 'McDonalds' }, { id: C2, name: 'Planet Sports' }],
    detachments: [
      { id: D1, client_id: C1, status: 'operational' }, { id: D2, client_id: C1, status: 'operational' },
      { id: D3, client_id: C1, status: 'operational' }, { id: D4, client_id: C2, status: 'operational' },
      { id: D5, client_id: C1, status: 'terminated' }, // legacy: closed with no last day, never placed in time
      { id: D6, client_id: C1, status: 'terminated', end_date: '2026-10-03' }, // auto-closed after Oct 3
      { id: D7, client_id: C1, status: 'terminated', end_date: '2026-10-10' }, // reopened store: closed Oct 1-5
    ],
    detachment_closures: [{ id: id(701), detachment_id: D7, closed_from: '2026-10-01', closed_to: '2026-10-05' }],
    employees: [
      { id: EA, user_id: 'uA', linked_user_ids: [] }, { id: ES, user_id: 'uSup', linked_user_ids: [] },
      { id: EB, user_id: 'uB', linked_user_ids: [] }, { id: id(104), user_id: 'uNoAsg', linked_user_ids: [] },
    ],
    detachment_supervisors: [asg(D1, EA), asg(D2, EA), asg(D3, EB), asg(D4, EB), asg(D3, ES)],
    guard_soundoffs: [
      so(1, D1, '2026-10-02T01:00:00.000Z'),
      so(2, D2, '2026-10-02T02:00:00.000Z', { type: 'end', shift: 'NS', hours_rendered: 12, edit_reason_code: 'typo', edit_reason_detail: 'wrong hour' }),
      so(3, D3, '2026-10-02T03:00:00.000Z'),
      so(4, D4, '2026-10-02T04:00:00.000Z'),
      so(5, D5, '2026-10-02T05:00:00.000Z'),
      so(6, D1, '2026-10-02T06:00:00.000Z', { deleted_at: '2026-10-03T00:00:00Z' }), // trashed
      so(7, D1, '2026-10-01T15:59:00.000Z'), // 23:59 PHT on Oct 1 — before a from of Oct 2
      so(8, D1, '2026-10-01T16:00:00.000Z'), // 00:00 PHT on Oct 2 — first instant inside
      so(9, D1, '2026-10-03T16:00:00.000Z'), // 00:00 PHT on Oct 4 — after a to of Oct 3
      ...extraSoundoffs,
    ],
  }
}

let fake: ReturnType<typeof fakeSupabase>
// viewer_coverage_detachment_ids(): the stores a user covers (the real RPC answers for auth.uid()); default none.
let coverage: Record<string, string[]> = {}
let coverageError = false
// viewer_scope_detachment_ids(): the viewer's own-site set (the real RPC answers for auth.uid(); here: own detachment_supervisors rows).
let scopeError: 'error' | 'status0' | 'non-array' | null = null
// sa_store_assignments-only access (the arm the old TS scope omitted): user → detachments.
let storeAssigned: Record<string, string[]> = {}
function ownSiteOf(userId: string | null): string[] {
  const w = world()
  const emps = w.employees.filter((e) => e.user_id === userId).map((e) => e.id)
  return [...new Set([
    ...w.detachment_supervisors.filter((a) => emps.includes(a.employee_id)).map((a) => a.detachment_id),
    ...((userId && storeAssigned[userId]) || []),
  ])]
}
function as(userId: string | null, extra: Array<Record<string, unknown>> = [], errors?: Record<string, InjectedError>) {
  fake = fakeSupabase(world(extra), {
    userId: userId ?? undefined,
    errors,
    rpcs: {
      viewer_scope_detachment_ids: () => (scopeError === 'error' ? { error: { message: 'boom' } }
        : scopeError === 'status0' ? { error: { message: 'no response' }, status: 0 }
        : scopeError === 'non-array' ? { data: null }
        : { data: ownSiteOf(userId) }),
      viewer_coverage_detachment_ids: () => (coverageError
        ? { error: { message: 'boom' } }
        : { data: (userId && coverage[userId]) || [] }),
    },
  })
  createClient.mockResolvedValue(fake.client)
  getAuthUser.mockResolvedValue(userId ? { id: userId, email: null } : null)
}
const url = (q: Record<string, string> = {}) =>
  new Request('http://x/export?' + new URLSearchParams({ from: '2026-10-02', to: '2026-10-03', ...q }))
async function out(res: Response) {
  const text = await res.text()
  const lines = text.split('\r\n')
  return { header: lines[0], body: lines.slice(1).filter(Boolean), text }
}
const guardsOf = (body: string[]) => body.map((l) => /Guard (\d+)/.exec(l)![1]).sort((a, b) => Number(a) - Number(b))
const soundoffIns = () => fake.calls.filter((c) => c.table === 'guard_soundoffs').flatMap((c) => c.ins.flatMap((i) => i.ids as string[]))

beforeEach(() => { vi.clearAllMocks(); coverage = {}; coverageError = false; scopeError = null; storeAssigned = {} })

describe('soundoff export — access', () => {
  it('redirects the signed-out to /login', async () => {
    as(null)
    await expect(soundoffHistoryExportResponse(url())).rejects.toThrow('NEXT_REDIRECT:/login')
  })
  it('403s a guard (the page shows them only their own history; the export is the staff view)', async () => {
    as('uGuard')
    expect((await soundoffHistoryExportResponse(url())).status).toBe(403)
    expect(fake.calls.filter((c) => c.table === 'guard_soundoffs')).toEqual([])
  })
})

describe('soundoff export — scope', () => {
  it('limits a scoped SA to their detachments and never requests a foreign id', async () => {
    as('uA')
    const { body } = await out(await soundoffHistoryExportResponse(url()))
    expect(guardsOf(body)).toEqual(['1', '2', '8'])
    expect(soundoffIns().every((x) => [D1, D2].includes(x))).toBe(true)
  })

  it.each([
    ['det of another SA', { det: D3 }],
    ['sa of another SA', { sa: EB }],
    ['a client they have no stores in', { client: C2 }],
    ['client + foreign det', { client: C1, det: D3 }],
  ])('intersects away %s (empty file, no foreign rows)', async (_n, q) => {
    as('uA')
    const res = await soundoffHistoryExportResponse(url(q))
    expect(res.status).toBe(200)
    const { body } = await out(res)
    expect(body).toEqual([])
    expect(soundoffIns().filter((x) => [D3, D4, D5].includes(x))).toEqual([])
  })

  it('lets a scoped SA narrow inside their own scope', async () => {
    as('uA')
    expect(guardsOf((await out(await soundoffHistoryExportResponse(url({ det: D2 })))).body)).toEqual(['2'])
    as('uA')
    expect(guardsOf((await out(await soundoffHistoryExportResponse(url({ sa: EA })))).body)).toEqual(['1', '2', '8'])
  })

  it('adds the stores a coverer covers (RLS keeps those rows date-limited); a coverer with no assignment sees only those', async () => {
    coverage = { uNoAsg: [D3], uA: [D3] }
    as('uNoAsg')
    expect(guardsOf((await out(await soundoffHistoryExportResponse(url()))).body)).toEqual(['3'])
    as('uA')
    expect(guardsOf((await out(await soundoffHistoryExportResponse(url()))).body)).toEqual(['1', '2', '3', '8'])
  })

  it('an SA whose only access is a store assignment exports that store\u2019s rows (same set as the INSERT policy)', async () => {
    storeAssigned = { uNoAsg: [D3] }
    as('uNoAsg')
    const res = await soundoffHistoryExportResponse(url())
    expect(res.status).toBe(200)
    expect(guardsOf((await out(res)).body)).toEqual(['3'])
    expect(soundoffIns().every((x) => x === D3)).toBe(true)
  })

  it('a failed coverage read is a 500, never a silent narrower file', async () => {
    coverageError = true
    as('uA')
    const res = await soundoffHistoryExportResponse(url())
    expect(res.status).toBe(500)
    expect(fake.calls.filter((c) => c.table === 'guard_soundoffs')).toEqual([])
  })

  it('scopes a supervisor (not admin) to their assignments too', async () => {
    as('uSup')
    expect(guardsOf((await out(await soundoffHistoryExportResponse(url()))).body)).toEqual(['3'])
  })

  it('admin, unfiltered: every detachment incl. terminated; trashed rows never appear', async () => {
    as('uAdmin')
    const { body } = await out(await soundoffHistoryExportResponse(url()))
    expect(guardsOf(body)).toEqual(['1', '2', '3', '4', '5', '8'])
    expect(fake.calls.filter((c) => c.table === 'guard_soundoffs').every((c) => c.deletedAtFiltered)).toBe(true)
  })

  it("admin + client filter = the page's rule: that client's NON-terminated detachments", async () => {
    as('uAdmin')
    expect(guardsOf((await out(await soundoffHistoryExportResponse(url({ client: C1 })))).body)).toEqual(['1', '2', '3', '8'])
    as('uAdmin')
    expect(guardsOf((await out(await soundoffHistoryExportResponse(url({ client: C2 })))).body)).toEqual(['4'])
  })

  it('admin + sa / det filters', async () => {
    as('uAdmin')
    expect(guardsOf((await out(await soundoffHistoryExportResponse(url({ sa: EB })))).body)).toEqual(['3', '4'])
    as('uAdmin')
    expect(guardsOf((await out(await soundoffHistoryExportResponse(url({ det: D4 })))).body)).toEqual(['4'])
  })
})

describe('soundoff export — client filter reaches stores that have since closed', () => {
  const closedRows = [
    so(20, D6, '2026-10-02T02:00:00.000Z'), // within D6's service
    so(21, D6, '2026-10-05T02:00:00.000Z'), // after D6's last day (a stray row; the window below decides)
    so(22, D7, '2026-10-02T02:00:00.000Z'), // inside D7's closed period
    so(23, D7, '2026-10-07T02:00:00.000Z'), // D7 served again
  ]
  const guards = async (q: Record<string, string>) => guardsOf((await out(await soundoffHistoryExportResponse(url(q)))).body)

  it("includes a closed store's rows for a window containing its last day, with the coarse served filter on the read", async () => {
    as('uAdmin', closedRows)
    expect(await guards({ client: C1, from: '2026-10-02', to: '2026-10-03' })).toEqual(['1', '2', '3', '8', '20'])
    expect(fake.calls.filter((c) => c.table === 'detachments').flatMap((c) => c.ors)).toEqual([servedOrFilter('2026-10-02')])
  })

  it('leaves it out for a window entirely after its last day', async () => {
    as('uAdmin', closedRows)
    const g = await guards({ client: C1, from: '2026-10-04', to: '2026-10-06' })
    expect(g).not.toContain('21')
    expect(g).not.toContain('20')
  })

  it('leaves out a reopened store for a window inside its closed period, and keeps it once it is served again', async () => {
    as('uAdmin', closedRows)
    expect(await guards({ client: C1, from: '2026-10-02', to: '2026-10-03' })).not.toContain('22')
    as('uAdmin', closedRows)
    expect(await guards({ client: C1, from: '2026-10-04', to: '2026-10-08' })).toContain('23')
  })

  it('still leaves out a closed store that has no last day', async () => {
    as('uAdmin')
    expect(await guards({ client: C1 })).toEqual(['1', '2', '3', '8'])
  })
})

describe('soundoff export — a failed scope read is a 500, never a silent empty file', () => {
  it.each<[string, string, Record<string, string>, Record<string, InjectedError>]>([
    ['the profile read errors', 'uA', {}, { profiles: {} }],
    ['the profile read has no response (status 0)', 'uAdmin', {}, { profiles: { status: 0 } }],
    ['the sa= detachments read errors', 'uAdmin', { sa: EB }, { detachment_supervisors: { whenEq: ['employee_id', EB] } }],
    ['the client= detachments read errors', 'uAdmin', { client: C1 }, { detachments: {} }],
  ])('500s when %s', async (_n, user, q, errors) => {
    as(user, [], errors)
    const res = await soundoffHistoryExportResponse(url(q))
    expect(res.status).toBe(500)
    expect(await res.text()).not.toMatch(/Guard \d/)
    expect(fake.calls.filter((c) => c.table === 'guard_soundoffs')).toEqual([])
  })

  it.each<['error' | 'status0' | 'non-array']>([['error'], ['status0'], ['non-array']])('500s when the viewer own-site scope rpc fails (%s)', async (mode) => {
    scopeError = mode
    as('uA')
    const res = await soundoffHistoryExportResponse(url())
    expect(res.status).toBe(500)
    expect(await res.text()).not.toMatch(/Guard \d/)
    expect(fake.calls.filter((c) => c.table === 'guard_soundoffs')).toEqual([])
  })

  it('but a genuine "no assignments" is still a 200 with headers only', async () => {
    as('uNoAsg')
    const a = await soundoffHistoryExportResponse(url())
    expect(a.status).toBe(200)
    expect((await out(a)).body).toEqual([])
    as('uNoEmp') // no employee row at all
    const b = await soundoffHistoryExportResponse(url())
    expect(b.status).toBe(200)
    expect((await out(b)).body).toEqual([])
  })
})

describe('soundoff export — window', () => {
  it('uses PHT day bounds on both ends', async () => {
    as('uAdmin')
    const { body } = await out(await soundoffHistoryExportResponse(url({ det: D1 })))
    const g = guardsOf(body)
    expect(g).toContain('8')
    expect(g).not.toContain('7')
    expect(g).not.toContain('9')
  })

  it.each<[string, Record<string, string>]>([
    ['missing from', { from: '' }],
    ['missing to', { to: '' }],
    ['over 93 days', { from: '2026-01-01', to: '2026-10-03' }],
    ['reversed', { from: '2026-10-03', to: '2026-10-02' }],
    ['not a date', { from: 'soon' }],
  ])('400s %s without touching sound-offs', async (_n, q) => {
    as('uAdmin')
    const res = await soundoffHistoryExportResponse(url(q))
    expect(res.status).toBe(400)
    expect(fake.calls.filter((c) => c.table === 'guard_soundoffs')).toEqual([])
  })

  it('serves exactly 93 days, refuses 94', async () => {
    as('uAdmin')
    expect((await soundoffHistoryExportResponse(url({ from: '2026-07-01', to: '2026-10-01' }))).status).toBe(200)
    as('uAdmin')
    const res = await soundoffHistoryExportResponse(url({ from: '2026-07-01', to: '2026-10-02' }))
    expect(res.status).toBe(400)
    expect(await res.text()).toMatch(/93 days/)
  })

  it('400s a malformed id filter instead of letting PostgREST 500', async () => {
    as('uAdmin')
    for (const q of [{ det: "abc" }, { client: "1' or '1'='1" }, { sa: "x" }] as Array<Record<string, string>>) {
      expect((await soundoffHistoryExportResponse(url(q))).status).toBe(400)
    }
  })
})

describe('soundoff export — completeness', () => {
  it('returns EVERY row, past the page’s 1,500 display cap and the 1,000-row page size', async () => {
    const many = Array.from({ length: 2600 }, (_, i) => so(10000 + i, D1, '2026-10-02T07:00:00.000Z'))
    as('uAdmin', many)
    const { body } = await out(await soundoffHistoryExportResponse(url({ det: D1 })))
    expect(body).toHaveLength(2600 + 2) // + guard 1 and guard 8 from the base world
  })
})

describe('soundoff export — CSV shape', () => {
  it('has the agreed columns, newest first, PHT stamps, public photo URL as-is', async () => {
    as('uAdmin')
    const res = await soundoffHistoryExportResponse(url({ det: D2 }))
    expect(res.headers.get('Content-Disposition')).toContain('guard-soundoffs-2026-10-02_2026-10-03.csv')
    const { header, body } = await out(res)
    expect(header).toBe('Submitted At,Guard Code,Guard Name,Client,Detachment,Type,Shift,Hours Rendered,Latitude,Longitude,Photo URL,Photo Source,Edited')
    expect(body).toHaveLength(1)
    const row = body[0]
    expect(row).toContain('"Oct 2, 2026, 10:00:00 AM"') // 02:00Z → 10:00 PHT
    expect(row).toContain('GC2,Guard 2,McDonalds,Det of 02,end,NS,12,14.5,121,')
    expect(row).toContain('https://x.supabase.co/storage/v1/object/public/photos/2.jpg,camera,typo: wrong hour')
  })

  it('orders newest first', async () => {
    as('uAdmin')
    const { body } = await out(await soundoffHistoryExportResponse(url({ client: C1 })))
    expect(guardsOf(body.slice(0, 1))).toEqual(['3']) // 03:00Z is the latest of the in-window C1 rows
  })
})

describe('soundoff export — photo links', () => {
  // Catches: a relative app link in a downloaded file (it opens nothing outside the app), or a public link rewritten.
  it('writes the app\u2019s own link absolute on the app origin and a public link unchanged', async () => {
    as('uAdmin', [so(10, D1, '2026-10-02T07:00:00.000Z', { photo_url: '/media/photos/uir/x/a.jpg' })])
    const { body } = await out(await soundoffHistoryExportResponse(url()))
    const lineOf = (guard: number) => body.find((l) => l.includes(`Guard ${guard},`))
    expect(lineOf(10)).toContain('http://x/media/photos/uir/x/a.jpg')
    expect(lineOf(1)).toContain('https://x.supabase.co/storage/v1/object/public/photos/1.jpg')
  })
})
