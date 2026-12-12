// The supervisor DAR page after "DAR is the source of truth":
//   - a site whose DAR was switched off still opens a date it OWNS (dar_owned_dates),
//     with a note, and the cards keep their period lock;
//   - a failed ownership read fails CLOSED;
//   - sound-off hints are read through the real paged fetchAllRows and keyed per site;
//   - ?guard= with no roster row gets a banner.
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

type Json = Record<string, any>

const state = vi.hoisted(() => ({
  access: { detachmentIds: ['det-1'], detachments: [] as Json[], employeeId: null as string | null, isAdmin: false },
  periodClosed: false,
  dets: [] as Json[],
  employees: [] as Json[],
  owned: { data: [] as Json[], error: null as unknown },
  sessions: [] as Json[],
  sessionsError: null as unknown,
  cards: [] as Json[],
  rpcCalls: [] as { name: string; args: Json; range?: [number, number]; order: string[] }[],
}))

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw new Error(`REDIRECT ${url}`) },
}))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdminPage: async () => state.access }))
vi.mock('@/lib/dar-scope', () => ({ requireSupervisorCoverageOrAdmin: async () => ({ role: 'supervisor' }) }))
vi.mock('@/lib/dtr-scope', () => ({ periodLockState: async () => (state.periodClosed ? 'closed' : 'open') }))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-10-08T04:00:00Z'),
  getRequestTodayPHT: () => '2026-10-08',
}))
vi.mock('@/components/dar/DARMobileCards', () => ({
  DARMobileCards: (props: Json) => { state.cards.push(props); return <div data-testid="cards" data-det={props.detachmentId} /> },
}))
vi.mock('@/components/dar/DeadlineCountdownBanner', () => ({ DeadlineCountdownBanner: () => null }))
vi.mock('@/components/dar/DcPortalDatePicker', () => ({ DcPortalDatePicker: () => null }))
vi.mock('@/components/dar/SupervisorHandoverPanel', () => ({ SupervisorHandoverPanel: () => null }))
vi.mock('@/components/dar/DarPageMetaStrip', () => ({ DarPageMetaStrip: () => null }))
vi.mock('@/components/dar/OpenSoloLink', () => ({ OpenSoloLink: () => null }))

const G1 = '11111111-1111-4111-8111-111111111111'
const G2 = '22222222-2222-4222-8222-222222222222'
const G9 = '99999999-9999-4999-8999-999999999999'

const POST = {
  id: 'p-1', post_code: 'P1', post_name: 'Main Lobby', display_order: 1, shift_filter: 'DS',
  command_role: null, is_active: true, post_type: 'permanent', area_id: null, area: null,
  days_active: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'],
  ds_start: null, ds_end: null, ns_start: null, ns_end: null,
}

function det(id: string, over: Json = {}): Json {
  return {
    id, name: `Site ${id}`, dar_submit_deadline_minutes: null, is_dar_enabled: true, ds_count: 1, ns_count: 0,
    batch_id: null, duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null,
    clients: { name: 'Client' }, ...over,
  }
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const eqs: Record<string, unknown> = {}
      const rows = (): Json[] => {
        if (table === 'detachments') return state.dets.filter((d) => d.id === eqs.id)
        if (table === 'detachment_posts') return [POST]
        if (table === 'employees') return state.employees
        return []
      }
      const b: Json = {}
      for (const m of ['select', 'in', 'lte', 'gte', 'or', 'not', 'order', 'is', 'limit']) b[m] = () => b
      b.eq = (col: string, val: unknown) => { eqs[col] = val; return b }
      b.maybeSingle = async () => ({ data: rows()[0] ?? null, error: null })
      b.then = (resolve: (v: unknown) => void) => resolve({ data: rows(), error: null })
      return b
    },
  }),
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: (name: string, args: Json) => {
      const call: (typeof state.rpcCalls)[number] = { name, args, order: [] }
      state.rpcCalls.push(call)
      const result = () => {
        if (name === 'dar_owned_dates') return { data: state.owned.data, error: state.owned.error }
        if (name === 'soundoff_sessions_for') {
          if (state.sessionsError) return { data: null, error: state.sessionsError }
          const [from, to] = call.range ?? [0, state.sessions.length - 1]
          return { data: state.sessions.slice(from, to + 1), error: null }
        }
        return { data: [], error: null }
      }
      const b: Json = {}
      b.order = (col: string) => { call.order.push(col); return b }
      b.range = (from: number, to: number) => { call.range = [from, to]; return b }
      b.then = (resolve: (v: unknown) => void) => resolve(result())
      return b
    },
  }),
}))

import DcPortalDarPage from '../page'

const DATE = '2026-10-08'
const IN = '2026-10-08T08:02:00+08:00'
const OUT = '2026-10-08T20:05:00+08:00'

async function render(search: Json = { det: 'det-1' }) {
  let el: any = await DcPortalDarPage({ params: Promise.resolve({ date: DATE }), searchParams: Promise.resolve(search) })
  // The no-?det= branch returns an async server component (MultiDetachmentView);
  // renderToStaticMarkup cannot suspend, so resolve it by calling it.
  if (typeof el?.type === 'function') el = await el.type(el.props)
  return renderToStaticMarkup(el)
}

const sessionRow = (guard: string, detachment: string, over: Json = {}): Json => ({
  guard_id: guard, guard_name: `Guard ${guard}`, work_date: DATE, detachment_id: detachment,
  start_at: IN, end_at: OUT, hours_rendered: 12, is_day_off: false,
  dar_claims: 0, dar_entry_id: null, dar_detachment_id: null, dar_drafts: 0, ...over,
})

let errorSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  state.access = { detachmentIds: ['det-1'], detachments: [], employeeId: null, isAdmin: false }
  state.periodClosed = false
  state.dets = [det('det-1')]
  state.employees = []
  state.owned = { data: [], error: null }
  state.sessions = []
  state.sessionsError = null
  state.cards = []
  state.rpcCalls = []
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { errorSpy.mockRestore() })

describe('supervisor DAR page — single site', () => {
  it('1. DAR on → the normal page: cards, no off-note, no ownership read', async () => {
    const html = await render()
    expect(state.cards).toHaveLength(1)
    expect(html).not.toContain('DAR not enabled')
    expect(html).not.toContain('switched off')
    expect(state.rpcCalls.some((c) => c.name === 'dar_owned_dates')).toBe(false)
  })

  it('2. DAR off, date NOT owned → "DAR not enabled", no cards', async () => {
    state.dets = [det('det-1', { is_dar_enabled: false })]
    const html = await render()
    expect(html).toContain('DAR not enabled')
    expect(state.cards).toHaveLength(0)
    expect(state.rpcCalls.find((c) => c.name === 'dar_owned_dates')?.args).toMatchObject({
      p_detachment_ids: ['det-1'], p_from: DATE, p_to: DATE,
    })
  })

  it('3. DAR off after a Stop, date historically owned → cards render with the note', async () => {
    state.dets = [det('det-1', { is_dar_enabled: false })]
    state.owned = { data: [{ detachment_id: 'det-1', work_date: DATE }], error: null }
    const html = await render()
    expect(html).not.toContain('DAR not enabled')
    expect(state.cards).toHaveLength(1)
    expect(html).toContain('role="status"')
    expect(html).toContain("DAR is switched off at Site det-1, but this day&#x27;s payroll hours still come from the DAR — correct them here.")
  })

  it('3b. …and a closed payroll period still hands the cards their read-only lock', async () => {
    state.dets = [det('det-1', { is_dar_enabled: false })]
    state.owned = { data: [{ detachment_id: 'det-1', work_date: DATE }], error: null }
    state.periodClosed = true
    await render()
    expect(state.cards[0].periodClosed).toBe(true)
  })

  it('4. dar_owned_dates error → fails closed ("DAR not enabled") and logs', async () => {
    state.dets = [det('det-1', { is_dar_enabled: false })]
    state.owned = { data: [], error: { message: 'boom' } }
    const html = await render()
    expect(html).toContain('DAR not enabled')
    expect(state.cards).toHaveLength(0)
    expect(errorSpy).toHaveBeenCalled()
  })

  it('5. 1,500 session rows across two pages → every hint is present (real fetchAllRows)', async () => {
    state.sessions = Array.from({ length: 1500 }, (_, i) => sessionRow(`g-${i}`, 'det-1'))
    await render()
    const hints = state.cards[0].soundoffByGuard as Json
    expect(Object.keys(hints)).toHaveLength(1500)
    expect(hints['g-0']).toEqual({ startAt: IN, endAt: OUT, hours: 12, isDayOff: false })
    expect(hints['g-1499']).toBeDefined()
    const pages = state.rpcCalls.filter((c) => c.name === 'soundoff_sessions_for')
    expect(pages.map((c) => c.range)).toEqual([[0, 999], [1000, 1999]])
    expect(pages[0].order).toEqual(['detachment_id', 'work_date', 'guard_id'])
    expect(pages[0].args).toMatchObject({ p_detachment_ids: ['det-1'], p_from: DATE, p_to: DATE })
  })

  it('a failed sound-off read costs the hints, not the page', async () => {
    state.sessionsError = { message: 'nope' }
    const html = await render()
    expect(html).not.toContain('DAR not enabled')
    expect(state.cards[0].soundoffByGuard).toEqual({})
    expect(errorSpy).toHaveBeenCalled()
  })

  it('keeps only this site\'s rows and passes ?guard= through as focusGuardId', async () => {
    state.sessions = [sessionRow(G1, 'det-1'), sessionRow(G2, 'det-OTHER')]
    state.employees = [{ id: G1, full_name: 'Arnel Halimbawa', guard_code: 'EW-1' }]
    await render({ det: 'det-1', guard: G1 })
    expect(Object.keys(state.cards[0].soundoffByGuard)).toEqual([G1])
    expect(state.cards[0].focusGuardId).toBe(G1)
  })

  it('?guard= with no roster row → banner naming the guard, with their sound-off', async () => {
    state.sessions = [sessionRow(G9, 'det-1')]
    state.employees = [{ id: G9, full_name: 'Juan Dela Cruz', guard_code: 'EW-9' }]
    const html = await render({ det: 'det-1', guard: G9 })
    expect(html).toContain('No DAR entry for Juan Dela Cruz yet — add them to a post.')
    expect(html).toContain('Sound-off: 08:02–20:05')
  })

  it('?guard= banner without a sound-off, and without a ?guard= no banner', async () => {
    state.employees = [{ id: G9, full_name: 'Juan Dela Cruz', guard_code: 'EW-9' }]
    const withGuard = await render({ det: 'det-1', guard: G9 })
    expect(withGuard).toContain('No DAR entry for Juan Dela Cruz yet')
    expect(withGuard).not.toContain('Sound-off:')
    expect(await render({ det: 'det-1' })).not.toContain('No DAR entry for')
  })
})

describe('supervisor DAR page — ?guard= shape', () => {
  it('ignores a ?guard= that is not a UUID: no banner, no focus, no employee lookup', async () => {
    state.employees = [{ id: 'g-9', full_name: 'Juan Dela Cruz', guard_code: 'EW-9' }]
    for (const bad of ['g-9', '__proto__', 'constructor', '11111111-1111-4111-8111-11111111111Z']) {
      state.cards = []
      const html = await render({ det: 'det-1', guard: bad })
      expect(html).not.toContain('No DAR entry for')
      expect(state.cards[0].focusGuardId).toBeNull()
    }
  })

  it('a UUID with no sound-off of its own gets no inherited hint', async () => {
    state.employees = [{ id: G9, full_name: 'Juan Dela Cruz', guard_code: 'EW-9' }]
    const html = await render({ det: 'det-1', guard: G9 })
    expect(html).toContain('No DAR entry for Juan Dela Cruz yet')
    expect(html).not.toContain('Sound-off:')
  })
})

describe('supervisor DAR page — all my detachments', () => {
  it('shows owned-but-off sites, hides the rest, and keys ONE sound-off read per site', async () => {
    state.access = {
      detachmentIds: ['det-1', 'det-2', 'det-3'], employeeId: null, isAdmin: false,
      detachments: [
        { id: 'det-1', name: 'Site det-1', clientName: null },
        { id: 'det-2', name: 'Site det-2', clientName: null },
        { id: 'det-3', name: 'Site det-3', clientName: null },
      ],
    }
    state.dets = [det('det-1'), det('det-2', { is_dar_enabled: false }), det('det-3', { is_dar_enabled: false })]
    state.owned = { data: [{ detachment_id: 'det-2', work_date: DATE }], error: null }
    state.sessions = [
      sessionRow(G1, 'det-1'),
      sessionRow(G1, 'det-2', { start_at: '2026-10-08T06:00:00+08:00', end_at: '2026-10-08T14:00:00+08:00' }),
    ]
    const html = await render({})

    expect(state.cards.map((c) => c.detachmentId).sort()).toEqual(['det-1', 'det-2'])
    // The subtitle counts sites with a DAR today (enrolled OR still owning the date), not just enrolled ones.
    expect(html).toContain('2 of 3 detachments with a DAR today')
    expect(html).not.toContain('enrolled in DAR')
    expect(html).toContain('Site det-3') // still listed, collapsed as "Not enrolled"
    expect(html).toContain('Not enrolled')
    expect(html).toContain('DAR is switched off at Site det-2')
    expect(html).not.toContain('DAR is switched off at Site det-1')

    // One ownership read for the off sites, one sound-off read for the shown sites.
    const owned = state.rpcCalls.filter((c) => c.name === 'dar_owned_dates')
    expect(owned).toHaveLength(1)
    expect(owned[0].args.p_detachment_ids).toEqual(['det-2', 'det-3'])
    const so = state.rpcCalls.filter((c) => c.name === 'soundoff_sessions_for')
    expect(so).toHaveLength(1)
    expect(so[0].args.p_detachment_ids).toEqual(['det-1', 'det-2'])

    // The same guard has a DIFFERENT hint at each site.
    const hintsOf = (id: string) => state.cards.find((c) => c.detachmentId === id)!.soundoffByGuard
    expect(hintsOf('det-1')[G1].startAt).toBe(IN)
    expect(hintsOf('det-2')[G1].startAt).toBe('2026-10-08T06:00:00+08:00')
  })
})
