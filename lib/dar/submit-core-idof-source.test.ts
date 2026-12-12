// lib/dar/submit-core-idof-source.test.ts
//
// The overshoot gate's source rule at the submit gate: a work date BEFORE the store's first IDOF starts still
// reads the static ds/ns counts (so it can be submitted/amended); an IDOF that has started, or ended, reads
// the ledger. Harness copied from submit-core-duplicate.test.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => {}),
  AUDIT_ACTIONS: { dar: { submit: 'dar.submit', overshoot_blocked: 'dar.overshoot_blocked' } },
}))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn(async () => {}) }))
vi.mock('@/lib/notifications/facts', () => ({ factsToPayload: () => ({}) }))
vi.mock('@/lib/notifications/coverage-snapshot', () => ({ coverageSnapshot: async () => null }))
vi.mock('@/lib/notifications/facts-lookup', () => ({
  lookupEmployeeName: async () => 'Somebody',
  lookupDetachmentName: async () => 'Inoza Tower',
}))
// No service-role key in a unit run; the engine falls back to the session
// client, which the stub below also answers.
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => false,
  createAdminClient: () => { throw new Error('should not be reached') },
}))

import { performDarSubmit, type DarRowInput } from './submit-core'
import { notifyAdmins } from '@/lib/notifications/admin-notify'

const DET = 'det-1'
const WD = '2026-09-09'

type Tables = {
  idof_entries?: unknown[]
  detachment_posts?: unknown[]
  detachments?: unknown
  dar_status_codes?: unknown[]
  /** Signed rows that already exist elsewhere for this date. */
  dar_entries?: unknown[]
  employees?: unknown[]
}

/** Enough of the PostgREST builder for the reads performDarSubmit makes. */
function stub(tables: Tables) {
  const upserts: unknown[][] = []
  const client = {
    from(table: string) {
      const rows = (tables as Record<string, unknown>)[table]
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        in: () => builder,
        neq: () => builder,
        maybeSingle: async () => ({ data: rows ?? null, error: null }),
        upsert: (payload: unknown[]) => {
          upserts.push(payload)
          return {
            select: async () => ({
              data: payload.map((r, i) => ({
                ...(r as object), id: `e${i}`, updated_at: '2026-09-09T00:00:00Z',
              })),
              error: null,
            }),
          }
        },
        insert: async () => ({ error: null }),
        then: (res: (v: { data: unknown; error: null }) => unknown) =>
          Promise.resolve({ data: rows ?? [], error: null }).then(res),
      }
      return builder
    },
  }
  return { client, upserts }
}

const POSTS = [
  { id: 'p1', post_name: 'Main Lobby', shift_filter: 'BOTH', post_type: 'permanent', is_active: true,
    days_active: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] },
  { id: 'p2', post_name: 'Basement', shift_filter: 'BOTH', post_type: 'permanent', is_active: true,
    days_active: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] },
]

const BASE_TABLES: Tables = {
  idof_entries: [],
  detachment_posts: POSTS,
  // ds/ns_count 9 so the overshoot gate (2 visible posts) never fires;
  // no deadline so nothing is stamped late.
  detachments: { ds_count: 9, ns_count: 9, dar_submit_deadline_minutes: null },
  dar_status_codes: [
    { code: 'present',  counts_as_present: true,  propagates_to_dtr: true },
    { code: 'day_off',  counts_as_present: false, propagates_to_dtr: true },
    // The third kind (20260911200000): names the guard, claims no payroll row.
    { code: 'BORROWED', counts_as_present: false, propagates_to_dtr: false },
  ],
  dar_entries: [],
  employees: [
    { id: 'g1', full_name: 'Sefose, Tizuse C.' },
    { id: 'g2', full_name: 'Divora, Kanoce A.' },
  ],
}

function row(over: Partial<DarRowInput> = {}): DarRowInput {
  return {
    post_id: 'p1', shift: 'DS', guard_id: 'g1', status_code: 'present',
    time_in: '2026-09-09T07:00:00+08:00', time_out: '2026-09-09T19:00:00+08:00',
    unmanned_reason: null, photo_urls: [], notes: null, ...over,
  }
}

/** Narrows the discriminated result to its refusal arm and hands back the text. */
function refusal(res: Awaited<ReturnType<typeof performDarSubmit>>): string {
  if (res.ok) throw new Error('expected performDarSubmit to refuse, it returned ok')
  return res.error
}

const submit = (tables: Tables, rows: DarRowInput[]) => {
  const { client, upserts } = stub(tables)
  return performDarSubmit({
    supabase: client, signerEmployeeId: 'emp-1',
    input: { detachmentId: DET, workDate: WD, rows, handover: [] },
  }).then(res => ({ res, upserts }))
}


const everyDay = { sun_ds_count: 1, mon_ds_count: 1, tue_ds_count: 1, wed_ds_count: 1, thu_ds_count: 1, fri_ds_count: 1, sat_ds_count: 1 }
const idofRow = (over: Record<string, unknown>) => ({
  id: 'i1', detachment_id: DET, request_type: 'increase', post_type: 'permanent', start_date: null, end_date: null,
  ...everyDay, ...over,
})

// Two active permanent posts, both on DS; static ds_count 2 authorizes them.
const TABLES: Tables = {
  ...BASE_TABLES,
  detachments: { ds_count: 2, ns_count: 2, dar_submit_deadline_minutes: null },
}
const ROWS = [row({ post_id: 'p1', guard_id: 'g1' }), row({ post_id: 'p2', guard_id: 'g2' })]

describe('performDarSubmit — IDOF source before the first IDOF starts', () => {
  beforeEach(() => vi.clearAllMocks())

  it('ACCEPTS a work date before the first IDOF starts (static fallback)', async () => {
    const { res, upserts } = await submit({ ...TABLES, idof_entries: [idofRow({ start_date: '2026-12-01' })] }, ROWS)
    expect(res.ok).toBe(true)
    expect(upserts).toHaveLength(1)
  })

  it('ACCEPTS the day after an ended augmentation at a store with static counts only', async () => {
    const aug = idofRow({ post_type: 'temporary', start_date: '2026-09-01', end_date: '2026-09-02' })
    const { res, upserts } = await submit({ ...TABLES, idof_entries: [aug] }, ROWS)
    expect(res.ok).toBe(true)
    expect(upserts).toHaveLength(1)
  })

  it('REFUSES once the IDOF has started and authorizes fewer posts than the pool shows', async () => {
    const { res, upserts } = await submit({ ...TABLES, idof_entries: [idofRow({ start_date: '2026-01-01' })] }, ROWS)
    expect(res.ok).toBeFalsy()
    expect(refusal(res)).toContain('IDOF authorizes 1')
    expect(upserts).toHaveLength(0)
  })

  it('REFUSES after the IDOF has ended (reads 0 from the ledger, no static resurrection)', async () => {
    const { res } = await submit({ ...TABLES, idof_entries: [idofRow({ start_date: '2026-01-01', end_date: '2026-03-01' })] }, ROWS)
    expect(res.ok).toBeFalsy()
    expect(refusal(res)).toContain('IDOF authorizes 0')
  })
})

// Static fallback (no permanent IDOF): the saved count is the PERMANENT number, so a live temporary augmentation on
// the work date is added on top of it for the shortfall check (CLAUDE.md invariant #3; the DAR pages compute the same).
describe('performDarSubmit — static fallback adds the live temporary delta', () => {
  beforeEach(() => vi.clearAllMocks())
  const shortfalls = () => vi.mocked(notifyAdmins).mock.calls.filter(([n]) => n.type === 'dar.idof_shortfall')

  it('a live +1 DS augmentation on the work date makes DS authorized 3 vs a pool of 2: shortfall notice', async () => {
    const aug = idofRow({ post_type: 'temporary', start_date: '2026-09-09', end_date: '2026-09-09' })
    const { res } = await submit({ ...TABLES, idof_entries: [aug] }, ROWS)
    expect(res.ok).toBe(true)
    expect(shortfalls()).toHaveLength(1)
    expect(shortfalls()[0][0].payload).toMatchObject({ ds_authorized: 3, ds_rendered: 2 })
  })

  it('the same store with no live augmentation (an ended one) has no shortfall', async () => {
    const past = idofRow({ post_type: 'temporary', start_date: '2026-09-01', end_date: '2026-09-02' })
    const { res } = await submit({ ...TABLES, idof_entries: [past] }, ROWS)
    expect(res.ok).toBe(true)
    expect(shortfalls()).toHaveLength(0)
  })
})
