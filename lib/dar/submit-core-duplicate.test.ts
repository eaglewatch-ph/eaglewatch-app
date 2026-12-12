// lib/dar/submit-core-duplicate.test.ts
//
// §5.3 at the gate, not just in the pure helper: `performDarSubmit` must REFUSE
// a report that names one guard twice, and must refuse it BEFORE the upsert —
// once the rows are written the trigger has already collapsed them into one
// dtr_entries row and the second guard-day is gone with no trace.
//
// The engine reaches four tables before it validates, so the stub below answers
// all four and records whether `dar_entries.upsert` was ever called. That call
// count is the assertion that matters.

import { describe, it, expect, vi, beforeEach } from 'vitest'

// The service-role client: absent by default (a unit run has no key); the clash tests install the stub below as BOTH clients.
const admin = vi.hoisted(() => ({ client: null as unknown }))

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
  hasAdminClient: () => admin.client !== null,
  createAdminClient: () => { if (admin.client === null) throw new Error('should not be reached'); return admin.client },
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
  /** The database's live claims (dar_payroll_claims) — what the holder lookup after a refusal reads. */
  dar_payroll_claims?: unknown[]
  /** Unread bells (the EWT04 de-dup read). */
  admin_notifications?: unknown[]
}

type StubOpts = {
  /** What dar_report_closed_holds answers (the lines the office is holding). */
  heldRows?: unknown[]
  /** The Nth dar_entries.upsert answers with this error (null = succeeds). Past the end: succeeds. */
  upsertErrors?: Array<{ code: string; message: string } | null>
  /** A table whose reads fail. */
  readErrors?: Record<string, { code: string; message: string }>
  /** Guards the office has a pending "count at this site" decision for (dar_pending_claim_moves answers these ids), or an error. */
  pendingGuards?: string[]
  pendingError?: { code: string; message: string }
  /** The handover-notes upsert fails with this (the DAR itself saved). */
  notesError?: { code: string; message: string }
  handover?: Array<{ shift: 'DS' | 'NS'; notes: string }>
}

const heldCalls: Array<Record<string, unknown>> = []
/** Enough of the PostgREST builder for the reads performDarSubmit makes. */
function stub(tables: Tables, opts: StubOpts = {}) {
  const upserts: unknown[][] = []
  const rpcs: Array<{ name: string; args: Record<string, unknown> }> = []
  const noteUpserts: unknown[][] = []
  const pendingCalls: Array<Record<string, unknown>> = []
  const client = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === 'dar_pending_claim_moves') {
        pendingCalls.push(args)
        return opts.pendingError ? { data: null, error: opts.pendingError } : { data: opts.pendingGuards ?? [], error: null }
      }
      if (name === 'dar_report_closed_holds') { heldCalls.push(args); return { data: opts.heldRows ?? [], error: null } }
      rpcs.push({ name, args })
      return { data: [{ clash_id: `clash-${rpcs.length}`, is_new: true }], error: null }
    },
    from(table: string) {
      const rows = (tables as Record<string, unknown>)[table]
      const readError = opts.readErrors?.[table] ?? null
      // admin_notifications rows are matched on their equality filters (the de-dup reads by title); every other table ignores them.
      const filters: Array<[string, unknown]> = []
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (col: string, val: unknown) => { filters.push([col, val]); return builder },
        in: () => builder,
        neq: () => builder,
        limit: () => builder,
        maybeSingle: async () => ({ data: rows ?? null, error: null }),
        upsert: (payload: unknown[]) => {
          if (table === 'dar_handover_notes') {
            noteUpserts.push(payload)
            const r = { error: opts.notesError ?? null }
            return { then: (res: (v: unknown) => unknown) => Promise.resolve(r).then(res) }
          }
          upserts.push(payload)
          const failure = opts.upsertErrors?.[upserts.length - 1] ?? null
          return {
            select: async () => failure
              ? { data: null, error: failure }
              : {
                  data: payload.map((r, i) => ({
                    ...(r as object), id: `e${i}`, updated_at: '2026-09-09T00:00:00Z',
                  })),
                  error: null,
                },
          }
        },
        insert: async () => ({ error: null }),
        then: (res: (v: { data: unknown; error: unknown }) => unknown) =>
          Promise.resolve(readError
            ? { data: null, error: readError }
            : {
                data: table === 'admin_notifications' && Array.isArray(rows)
                  ? rows.filter(r => filters.every(([c, v]) => (r as Record<string, unknown>)[c] === undefined || (r as Record<string, unknown>)[c] === v))
                  : Array.isArray(rows) ? rows : rows ? [rows] : [],
                error: null,
              }).then(res),
      }
      return builder
    },
  }
  return { client, upserts, rpcs, noteUpserts, pendingCalls }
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

const submit = (tables: Tables, rows: DarRowInput[], opts: StubOpts & { withAdmin?: boolean } = {}) => {
  const { client, upserts, rpcs, noteUpserts, pendingCalls } = stub(tables, opts)
  admin.client = opts.withAdmin ? client : null
  return performDarSubmit({
    supabase: client, signerEmployeeId: 'emp-1', attemptedBy: 'user-1',
    input: { detachmentId: DET, workDate: WD, rows, handover: opts.handover ?? [] },
  }).then(res => ({ res, upserts, rpcs, noteUpserts, pendingCalls }))
}

describe('performDarSubmit — §5.3 duplicate guard', () => {
  beforeEach(() => { vi.clearAllMocks(); admin.client = null })

  // FAILS IF a filed report that the office is holding comes back as a plain success (the filer is never told the guard is not paid at their site), or the lookup asks
  // for every hold of the site instead of the lines just written (a toast for a line this save never touched).
  it('returns held for the lines it wrote, asking dar_report_closed_holds with exactly their ids', async () => {
    heldCalls.length = 0
    const { res } = await submit(BASE_TABLES, [row({ post_id: 'p1', shift: 'DS', guard_id: 'g1' }), row({ post_id: 'p2', shift: 'DS', guard_id: 'g2' })], {
      withAdmin: true, heldRows: [{ hold_id: 'x', guard_id: 'g1', guard_name: 'Tizuse Sefose', a_detachment_name: 'Site A', state: 'held' }],
    })
    expect(res).toMatchObject({ ok: true, held: [{ guardId: 'g1', guardName: 'Tizuse Sefose', closedSiteName: 'Site A', state: 'held' }] })
    expect(heldCalls).toEqual([{ p_detachment: DET, p_date: WD, p_entry_ids: ['e0', 'e1'] }])
  })

  it('accepts a clean roster and writes it', async () => {
    const { res, upserts } = await submit(BASE_TABLES, [
      row({ post_id: 'p1', shift: 'DS', guard_id: 'g1' }),
      row({ post_id: 'p2', shift: 'DS', guard_id: 'g2' }),
    ])
    expect(res.ok).toBe(true)
    expect(upserts).toHaveLength(1)
  })

  it('REFUSES the same guard on DS and NS, and never reaches the upsert', async () => {
    const { res, upserts } = await submit(BASE_TABLES, [
      row({ post_id: 'p1', shift: 'DS', guard_id: 'g1' }),
      row({ post_id: 'p1', shift: 'NS', guard_id: 'g1' }),
    ])
    expect(res.ok).toBeFalsy()
    expect(refusal(res)).toContain('Sefose, Tizuse C.')
    expect(refusal(res)).toContain('Main Lobby (DS)')
    expect(refusal(res)).toContain('Main Lobby (NS)')
    // The whole point: the collapse happens inside the trigger, so a refusal
    // after the write would be no refusal at all.
    expect(upserts).toHaveLength(0)
  })

  it('REFUSES the same guard on two different posts', async () => {
    const { res } = await submit(BASE_TABLES, [
      row({ post_id: 'p1', guard_id: 'g1' }),
      row({ post_id: 'p2', guard_id: 'g1' }),
    ])
    expect(res.ok).toBeFalsy()
    expect(refusal(res)).toContain('Basement (DS)')
  })

  it('does not mistake several unmanned posts for a duplicate', async () => {
    const { res } = await submit(BASE_TABLES, [
      row({ post_id: 'p1', guard_id: null, unmanned_reason: 'no reliever' }),
      row({ post_id: 'p2', guard_id: null, unmanned_reason: 'no reliever' }),
    ])
    expect(res.ok).toBe(true)
  })

  it('REFUSES a guard already signed for at ANOTHER detachment that date', async () => {
    const { res, upserts } = await submit({
      ...BASE_TABLES,
      dar_entries: [{
        guard_id: 'g1', detachment_id: 'det-2', post_id: 'x9', shift: 'NS',
        post_name_at_submit: 'Gate 2', detachments: { name: 'Ayala North Exchange' },
      }],
    }, [row({ post_id: 'p1', guard_id: 'g1' })])
    expect(res.ok).toBeFalsy()
    expect(refusal(res)).toContain('Ayala North Exchange')
    expect(refusal(res)).toContain('Gate 2 (NS)')
    expect(upserts).toHaveLength(0)
  })

  it('ignores the rows this submit is itself overwriting', async () => {
    // The same (detachment, post, shift) already signed with this guard — a
    // re-submit, not a clash.
    const { res } = await submit({
      ...BASE_TABLES,
      dar_entries: [{
        guard_id: 'g1', detachment_id: DET, post_id: 'p1', shift: 'DS',
        post_name_at_submit: 'Main Lobby', detachments: { name: 'Inoza Tower' },
      }],
    }, [row({ post_id: 'p1', shift: 'DS', guard_id: 'g1' })])
    expect(res.ok).toBe(true)
  })

  it('ACCEPTS a guard already on a BORROWED row at another detachment', async () => {
    // The owner's model: the home site files them BORROWED (claims nothing),
    // the host site files them present. Refusing this would make the loan
    // unfileable at the site the guard actually worked.
    const { res, upserts } = await submit({
      ...BASE_TABLES,
      dar_entries: [],   // the status filter drops the BORROWED row server-side
    }, [row({ post_id: 'p1', guard_id: 'g1' })])
    expect(res.ok).toBe(true)
    expect(upserts).toHaveLength(1)
  })

  it('ACCEPTS the same guard on a present row and a BORROWED row in one report', async () => {
    // Odd, but not a payroll collision: only the present row writes a dtr row.
    const { res } = await submit(BASE_TABLES, [
      row({ post_id: 'p1', guard_id: 'g1', status_code: 'present' }),
      row({ post_id: 'p2', guard_id: 'g1', status_code: 'BORROWED', time_in: null, time_out: null }),
    ])
    expect(res.ok).toBe(true)
  })

  it('REFUSES two BORROWED-free duplicates even when a BORROWED row is present', async () => {
    const { res } = await submit(BASE_TABLES, [
      row({ post_id: 'p1', guard_id: 'g1', status_code: 'present' }),
      row({ post_id: 'p2', guard_id: 'g1', status_code: 'present' }),
      row({ post_id: 'p1', shift: 'NS', guard_id: 'g2', status_code: 'BORROWED', time_in: null, time_out: null }),
    ])
    expect(res.ok).toBeFalsy()
    expect(refusal(res)).toContain('Sefose, Tizuse C.')
  })

  it('does NOT demand a time in on a BORROWED row', async () => {
    // PR1's gate keys on counts_as_present, which BORROWED no longer is — the
    // guard is not at this site, so there is no time to record.
    const { res } = await submit(BASE_TABLES, [
      row({ post_id: 'p1', guard_id: 'g1', status_code: 'BORROWED', time_in: null, time_out: null }),
    ])
    expect(res.ok).toBe(true)
  })

  it('still refuses a backwards time pair before the duplicate check', async () => {
    const { res } = await submit(BASE_TABLES, [
      row({ time_in: '2026-09-09T19:00:00+08:00', time_out: '2026-09-09T07:00:00+08:00' }),
    ])
    expect(res.ok).toBeFalsy()
    expect(refusal(res)).toContain('time out at or before the time in')
  })

  // A time-out typed two months off made hours_worked/hours_rendered overflow numeric(5,2); the clamp then billed 999.99 h to one date.
  it('REFUSES a time pair more than 999 hours apart by post name, and never reaches the upsert', async () => {
    const { res, upserts } = await submit(BASE_TABLES, [
      row({ time_in: '2026-09-09T07:00:00+08:00', time_out: '2026-11-12T07:00:00+08:00' }),
    ])
    expect(refusal(res)).toContain('Main Lobby (DS)')
    expect(refusal(res)).toContain('more than 999 hours')
    expect(upserts).toHaveLength(0)
  })

  it("REFUSES 'Jan 2 60 00:00 GMT' (Node reads 1960, PostgreSQL 2060) by post name before the upsert", async () => {
    const { res, upserts } = await submit(BASE_TABLES, [row({ time_in: '1960-01-01T00:00:00Z', time_out: 'Jan 2 60 00:00 GMT' })])
    expect(refusal(res)).toContain('Main Lobby (DS)')
    expect(refusal(res)).toContain('not a valid date and time')
    expect(upserts).toHaveLength(0)
  })

  it('stores the canonical instant it checked, not the string it was sent', async () => {
    const { res, upserts } = await submit(BASE_TABLES, [row({ time_in: '2026-09-09T07:00:00+08:00', time_out: '2026-09-09T19:00:00+08:00' })])
    expect(res.ok).toBe(true)
    expect(upserts[0]).toMatchObject([{ time_in: '2026-09-08T23:00:00.000Z', time_out: '2026-09-09T11:00:00.000Z' }])
  })

  it('REFUSES an unparseable time_out by post name, and never reaches the upsert', async () => {
    const { res, upserts } = await submit(BASE_TABLES, [row({ time_out: 'not-a-time' })])
    expect(refusal(res)).toContain('Main Lobby (DS)')
    expect(upserts).toHaveLength(0)
  })
})

// ── PR D: the database's refusal (dar_payroll_claims) and the office list ─────────────────────────────────────────────────────────
const CLAIM_REFUSAL = {
  code: '23505',
  message: 'duplicate key value violates unique constraint "dar_payroll_claims_guard_day_key"',
}
const OTHER_23505 = { code: '23505', message: 'duplicate key value violates unique constraint "dar_entries_pkey"' }
const DEADLOCK = { code: '40P01', message: 'deadlock detected' }
const ELSEWHERE = (guard: string, det: string, post = 'p2') => ({ guard_id: guard, detachment_id: det, post_id: post, shift: 'NS' })

describe('performDarSubmit — a second site claiming a guard-day', () => {
  beforeEach(() => { vi.clearAllMocks(); admin.client = null })

  // FAILS IF the pre-check refusal never reaches the office list: the supervisor is told "ask the office" but the office never hears.
  it('pre-check refusal records ONE clash per refused guard and says the office has been told', async () => {
    const { res, upserts, rpcs } = await submit({
      ...BASE_TABLES,
      dar_entries: [
        { ...ELSEWHERE('g1', 'det-2'), post_name_at_submit: 'Gate 2', detachments: { name: 'Ayala North Exchange' } },
        { ...ELSEWHERE('g2', 'det-3'), post_name_at_submit: 'Gate 5', detachments: { name: 'Bonifacio Court' } },
      ],
    }, [row({ post_id: 'p1', guard_id: 'g1' }), row({ post_id: 'p2', guard_id: 'g2' })], { withAdmin: true })
    expect(refusal(res)).toContain('Ayala North Exchange')
    expect(refusal(res)).toContain('The office has been told.')
    expect(upserts).toHaveLength(0)
    expect(rpcs.map(r => r.name)).toEqual(['dar_record_claim_clash', 'dar_record_claim_clash'])
    expect(rpcs.map(r => r.args.p_guard).sort()).toEqual(['g1', 'g2'])
    expect(rpcs[0].args).toMatchObject({
      p_work_date: WD, p_attempt_detachment: DET, p_attempted_by: 'user-1', p_attempted_via: 'submit', p_attempt_status: 'present',
    })
    expect(vi.mocked(notifyAdmins).mock.calls.map(c => c[0].type)).toEqual(['dar.claim_clash', 'dar.claim_clash'])
    // R1-B4: admin_notifications rows are readable by EVERY admin: no guard, site, date or id may ride in the broadcast
    for (const [n] of vi.mocked(notifyAdmins).mock.calls) {
      expect(JSON.stringify(n)).not.toMatch(/g1|g2|Ayala|Bonifacio|Sefose|Divora|det-|guard_id|work_date|detachment/i)
      expect(n.payload).toEqual({})
    }
  })

  // FAILS IF the office's decision (R1-B3) reaches the supervisor as the raw database text or the generic "saved by someone else" copy.
  it('the database refusing a guard-day the office moved to another site says so, naming the guard, the site and the date', async () => {
    const { res } = await submit({ ...BASE_TABLES }, [row({ post_id: 'p1', guard_id: 'g1' })], {
      upsertErrors: [{ code: 'EWT03', message: 'dar_claim_decided', details: JSON.stringify({ guard_name: 'Tizuse Sefose', site_name: 'Site B', work_date: '2026-12-01' }) } as never],
    })
    expect(refusal(res)).toBe('The office decided Tizuse Sefose counts at Site B on 2026-12-01. Take the guard off this report or call the office.')
  })

  // FAILS IF a claim at the SAME site (a post that left the roster) is put on the office list: it is the user's own site to fix.
  it('a same-site claim keeps today\'s message and is NOT recorded', async () => {
    const { res, rpcs } = await submit({
      ...BASE_TABLES,
      dar_entries: [{ ...ELSEWHERE('g1', DET, 'x9'), post_name_at_submit: 'Old Post', detachments: { name: 'Inoza Tower' } }],
    }, [row({ post_id: 'p1', guard_id: 'g1' })], { withAdmin: true })
    expect(refusal(res)).toContain('Old Post (NS)')
    expect(refusal(res)).not.toContain('office has been told')
    expect(rpcs).toHaveLength(0)
  })

  // FAILS IF the message names only the first clashing guard, or only the first is recorded (the second site never reaches the list).
  it('a DATABASE refusal names EVERY clashing guard and records each', async () => {
    const { res, upserts, rpcs } = await submit({
      ...BASE_TABLES,
      dar_payroll_claims: [
        { guard_id: 'g1', detachment_id: 'det-2', post_id: 'p1', shift: 'NS' },
        { guard_id: 'g2', detachment_id: 'det-3', post_id: 'p2', shift: 'NS' },
      ],
    }, [row({ post_id: 'p1', guard_id: 'g1' }), row({ post_id: 'p2', guard_id: 'g2' })], { withAdmin: true, upsertErrors: [CLAIM_REFUSAL] })
    expect(upserts).toHaveLength(1)
    expect(refusal(res)).toContain('Sefose, Tizuse C.')
    expect(refusal(res)).toContain('Divora, Kanoce A.')
    expect(refusal(res)).toContain('Main Lobby (NS)')
    expect(refusal(res)).toContain('The office has been told.')
    expect(rpcs.map(r => r.args.p_guard).sort()).toEqual(['g1', 'g2'])
  })

  // FAILS IF a failed holder read still records (it would be guessing who holds the guard) or shows a raw/generic text.
  it('a DATABASE refusal whose holder lookup FAILS shows the lookup-failed copy and records nothing', async () => {
    const { res, rpcs } = await submit({ ...BASE_TABLES },
      [row({ post_id: 'p1', guard_id: 'g1' })],
      { withAdmin: true, upsertErrors: [CLAIM_REFUSAL], readErrors: { dar_payroll_claims: { code: '57014', message: 'timeout' } } })
    expect(refusal(res)).toBe("Another site's report already counts one of these guards for this day. Try again in a minute, or call the office.")
    expect(rpcs).toHaveLength(0)
    expect(notifyAdmins).not.toHaveBeenCalled()
  })

  // FAILS IF a holder that released in between is recorded: the retry saves, so there is nothing for the office to do.
  it('a DATABASE refusal whose holder already released shows the lookup-failed copy and records nothing', async () => {
    const { res, rpcs } = await submit({ ...BASE_TABLES, dar_payroll_claims: [] },
      [row({ post_id: 'p1', guard_id: 'g1' })], { withAdmin: true, upsertErrors: [CLAIM_REFUSAL] })
    expect(refusal(res)).toContain('Try again in a minute')
    expect(rpcs).toHaveLength(0)
  })

  // FAILS IF every 23505 is read as a guard clash: a different unique violation would be recorded against an innocent guard.
  it('any OTHER 23505 keeps the generic already-saved copy and records nothing', async () => {
    const { res, rpcs } = await submit({ ...BASE_TABLES },
      [row({ post_id: 'p1', guard_id: 'g1' })], { withAdmin: true, upsertErrors: [OTHER_23505] })
    expect(refusal(res)).toContain('already saved by someone else')
    expect(rpcs).toHaveLength(0)
  })

  // FAILS IF a deadlock loser is shown an error although repeating the (rolled back) write would succeed.
  it('a deadlock (40P01) once, then success: the report is saved on the single retry', async () => {
    const { res, upserts } = await submit({ ...BASE_TABLES }, [row({ post_id: 'p1', guard_id: 'g1' })], { upsertErrors: [DEADLOCK] })
    expect(res.ok).toBe(true)
    expect(upserts).toHaveLength(2)
  })

  // FAILS IF the retry loops (or never gives up) or the user sees a raw "deadlock detected".
  it('a deadlock three times: 3 tries in all, then the plain try-again copy', async () => {
    const { res, upserts } = await submit({ ...BASE_TABLES }, [row({ post_id: 'p1', guard_id: 'g1' })], { upsertErrors: [DEADLOCK, DEADLOCK, DEADLOCK] })
    expect(upserts).toHaveLength(3)
    expect(refusal(res)).toBe('Another save was running at the same moment. Please try again.')
  })

  // FAILS IF two reports that share guards send them in different orders: the claim locks are then taken in opposite order and deadlock.
  it('sends the rows sorted by guard_id, unmanned (null) rows last', async () => {
    const { upserts } = await submit({ ...BASE_TABLES }, [
      row({ post_id: 'p1', shift: 'DS', guard_id: 'g2' }),
      row({ post_id: 'p2', shift: 'DS', guard_id: null, unmanned_reason: 'no reliever' }),
      row({ post_id: 'p1', shift: 'NS', guard_id: 'g1' }),
    ])
    expect((upserts[0] as Array<{ guard_id: string | null }>).map(r => r.guard_id)).toEqual(['g1', 'g2', null])
  })
})

// ── The move: Count at B waits for B's line (pending passes), refusals save nothing, notes fail after the DAR ───────────────────────
const EWT04 = { code: 'EWT04', message: 'dar_claim_move_closed', details: JSON.stringify({ guard_name: 'Tizuse Sefose', closed_site_name: 'Site A', work_date: WD, clash_id: 'clash-1' }) }
const EWT05 = { code: 'EWT05', message: 'dar_claim_move_incomplete', details: JSON.stringify({ guard_name: 'Tizuse Sefose', holder_site_name: 'Site A', work_date: WD, needs: 'time_in' }) }
const HELD_ELSEWHERE = { ...ELSEWHERE('g1', 'det-2'), post_name_at_submit: 'Gate 2', detachments: { name: 'Site A' } }
const NOTES = [{ shift: 'DS' as const, notes: 'quiet night' }]

describe('performDarSubmit — the guard move (Count at B)', () => {
  beforeEach(() => { vi.clearAllMocks(); admin.client = null })

  // FAILS IF the pre-check still refuses B's report while the office's decision waits for it: the database could never move the hours.
  it('a guard held elsewhere but with a pending move TO this site passes the pre-check and the report is written', async () => {
    const { res, upserts, pendingCalls, rpcs } = await submit({ ...BASE_TABLES, dar_entries: [HELD_ELSEWHERE] },
      [row({ post_id: 'p1', guard_id: 'g1' })], { withAdmin: true, pendingGuards: ['g1'] })
    expect(res.ok).toBe(true)
    expect(upserts).toHaveLength(1)
    expect(pendingCalls).toEqual([{ p_detachment: DET, p_date: WD, p_guards: ['g1'] }])
    expect(rpcs).toHaveLength(0)
  })

  // FAILS IF a failed pending read lets a real double claim through (it must keep today's refusal).
  it('a failing pending read keeps the refusal', async () => {
    const { res, upserts } = await submit({ ...BASE_TABLES, dar_entries: [HELD_ELSEWHERE] },
      [row({ post_id: 'p1', guard_id: 'g1' })], { withAdmin: true, pendingError: { code: '57014', message: 'timeout' } })
    expect(refusal(res)).toContain('Site A')
    expect(upserts).toHaveLength(0)
  })

  // FAILS IF a refused report (a closed payroll nobody allowed, incomplete times, a late 23505) still saves its handover notes.
  it.each([['EWT04', EWT04], ['EWT05', EWT05], ['23505', OTHER_23505]])('a %s refusal writes no handover notes', async (_n, err) => {
    const { res, noteUpserts } = await submit({ ...BASE_TABLES }, [row({ post_id: 'p1', guard_id: 'g1' })],
      { withAdmin: true, upsertErrors: [err as never], handover: NOTES })
    expect(res.ok).toBeFalsy()
    expect(noteUpserts).toHaveLength(0)
  })

  // FAILS IF the notes failing AFTER a filed report (and its move) is shown as a refused report: the filer would resubmit a report that is already in.
  it('a notes failure after the DAR is filed returns ok with handoverFailed, and the DAR upsert ran once', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { res, upserts, noteUpserts } = await submit({ ...BASE_TABLES }, [row({ post_id: 'p1', guard_id: 'g1' })],
      { notesError: { code: '57014', message: 'timeout' }, handover: NOTES })
    expect(res).toMatchObject({ ok: true, handoverFailed: true })
    expect(upserts).toHaveLength(1)
    expect(noteUpserts).toHaveLength(1)
  })

  // FAILS IF the supervisor gets the admin's instruction (a button they do not have), or the admins are never told a move is stuck.
  it('EWT04 gives the supervisor the call-the-office copy and rings the admins once, generically', async () => {
    const { res } = await submit({ ...BASE_TABLES, admin_notifications: [] }, [row({ post_id: 'p1', guard_id: 'g1' })],
      { withAdmin: true, upsertErrors: [EWT04 as never] })
    expect(refusal(res)).toContain("Site A's payroll for that day is closed")
    expect(refusal(res)).toContain('or call the office.')
    const bells = vi.mocked(notifyAdmins).mock.calls.map(c => c[0])
    expect(bells).toHaveLength(1)
    expect(bells[0]).toMatchObject({ type: 'dar.claim_clash', resourceType: 'dar_claim_clashes', resourceId: 'clash-1', payload: {} })
    expect(JSON.stringify(bells[0])).not.toMatch(/Sefose|Site A|det-1|2026-09-09/)
  })

  // FAILS IF a supervisor retrying rings the admins on every refusal (Fable F6).
  it('EWT04 with an UNREAD bell for that decision rings nobody again', async () => {
    const { res } = await submit({ ...BASE_TABLES, admin_notifications: [{ id: 'n1', title: 'Guard move waiting for the office' }] }, [row({ post_id: 'p1', guard_id: 'g1' })],
      { withAdmin: true, upsertErrors: [EWT04 as never] })
    expect(refusal(res)).toContain('closed')
    expect(notifyAdmins).not.toHaveBeenCalled()
  })

  // FAILS IF the clash's own unread "Guard on two reports" bell (same type and resource id) swallows the move-refused bell (R8-F1).
  it('EWT04 still rings when only the unread "Guard on two reports" bell exists', async () => {
    const { res } = await submit({ ...BASE_TABLES, admin_notifications: [{ id: 'n0', title: 'Guard on two reports' }] }, [row({ post_id: 'p1', guard_id: 'g1' })],
      { withAdmin: true, upsertErrors: [EWT04 as never] })
    expect(refusal(res)).toContain('closed')
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
  })

  // FAILS IF the incomplete-times refusal reaches the supervisor as the generic copy.
  it('EWT05 tells the supervisor which time to enter', async () => {
    const { res } = await submit({ ...BASE_TABLES }, [row({ post_id: 'p1', guard_id: 'g1' })], { withAdmin: true, upsertErrors: [EWT05 as never] })
    expect(refusal(res)).toContain("Enter Tizuse Sefose's time in")
  })
})
