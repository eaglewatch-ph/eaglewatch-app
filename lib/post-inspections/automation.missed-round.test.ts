import { describe, it, expect, vi, beforeEach } from 'vitest'

// #2246(b): a missed-round nudge whose in-app copy did not land stays 'pending' (or 'pending_emailed' once the email was accepted) on its
// finding row and is retried by the next hourly pass: in-app only after an accepted email, superseded when the assignment caught up or a
// newer milestone's finding exists, never on untrusted reads, capped at 3 attempts. Stateful fake of inspection_findings; the derivation and
// coverage modules are stubbed so each case controls "who is behind".
const h = vi.hoisted(() => ({
  notifySupervisors: vi.fn(), missed: [] as unknown[], cov: [{ assignmentId: 'as1', supervisoryPostId: 'p1' }] as unknown[],
  rows: [] as Record<string, any>[], insertError: null as null | { code: string }, updateError: null as null | { code: string }, claimError: null as null | { code: string },
  subError: null as null | { code: string }, darError: null as null | { code: string }, existingError: null as null | { code: string }, pendingError: null as null | { code: string }, seq: 0,
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(), hasAdminClient: () => true }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: h.notifySupervisors }))
vi.mock('./coverage', () => ({ shiftEndMinuteFor: () => 0, normToShiftTimeline: (m: number) => m, assignmentCoverage: (a: unknown[]) => (a.length ? h.cov : []) }))
vi.mock('./missed-round', () => ({ deriveMissedRounds: () => h.missed }))

import { sweepMissedRoundsForDetachment, runPostInspectionsAutomation } from './automation'
import { fakeAppSettings } from '@/lib/notifications/__tests__/fake-app-settings'
import { darAttributionKeys } from './dar-attribution'

const DET = { id: 'd1', name: 'Alpha', target_pct: 90 }
const T1 = Date.parse('2026-11-17T10:00:00Z') // 18:00 PHT, DS effDate 2026-11-17
const REF = (over: Record<string, unknown> = {}) => ({ windows: [], assignments: [{ shift: 'DS' }], posts: [], membership: [], readOk: true, ...over }) as never
const m = (expected: number, filed = 0) => ({
  detId: 'd1', assignmentId: 'as1', supervisoryPostId: 'p1', shift: 'DS', effDate: '2026-11-17', areaLabel: 'Gate',
  expectedByNow: expected, filedRounds: filed, behindBy: expected - filed, title: `Gate behind ${expected}`,
  dedupeKey: `missed:d1:as1:DS:2026-11-17:${expected}`,
})
const supOk = { emailSent: true, inAppExpected: true, inAppWritten: true }
const supInAppFail = { emailSent: true, inAppExpected: true, inAppWritten: false }

const pathGet = (row: Record<string, any>, col: string) => {
  const [head, ...rest] = col.split('->>')
  return rest.length ? (row[head]?.[rest[0]] == null ? undefined : String(row[head][rest[0]])) : row[head] // ->> yields text
}
const findings = () => {
  let filters: ((r: Record<string, any>) => boolean)[] = []
  let pendingRead = false // the retry pass is the only findings list read that filters with .in()
  const q: Record<string, any> = {
    select: () => q,
    eq: (c: string, v: unknown) => { filters.push((r) => pathGet(r, c) === v); return q },
    in: (c: string, vs: unknown[]) => { filters.push((r) => vs.includes(pathGet(r, c))); pendingRead = true; return q },
    maybeSingle: async () => (h.existingError ? { data: null, error: h.existingError } : { data: h.rows.find((r) => filters.every((f) => f(r))) ?? null, error: null }),
    then: (res: (v: unknown) => unknown) => res(pendingRead && h.pendingError ? { data: null, error: h.pendingError } : { data: h.rows.filter((r) => filters.every((f) => f(r))), error: null }),
    insert: async (row: Record<string, any>) => {
      if (h.insertError) return { error: h.insertError }
      h.rows.push({ id: `f${++h.seq}`, status: 'open', ...row, details: { ...row.details } })
      return { error: null }
    },
    // A conditional update applied in ONE synchronous step (like a single SQL UPDATE ... WHERE): .eq() filters, optional .select() returns the
    // updated rows. The claim write is the one that carries `nudge_claimed_at`; `updateError` fails every OTHER (state) write, `claimError` the claim.
    update: (patch: Record<string, any>) => {
      const fs: ((r: Record<string, any>) => boolean)[] = []
      const exec = () => {
        const isClaim = patch.details?.nudge_claimed_at !== undefined
        const error = isClaim ? h.claimError : h.updateError
        if (error) return { data: null, error }
        const hit = h.rows.filter((r) => fs.every((f) => f(r)))
        hit.forEach((r) => Object.assign(r, patch))
        return { data: hit.map((r) => ({ id: r.id })), error: null }
      }
      const u: Record<string, any> = {
        eq: (c: string, v: unknown) => { fs.push((r) => pathGet(r, c) === v); return u },
        select: () => ({ then: (res: (v: unknown) => unknown) => res(exec()) }),
        then: (res: (v: unknown) => unknown) => res(exec()),
      }
      return u
    },
  }
  return q
}
const listQ = (error: unknown) => { const x: Record<string, unknown> = { then: (res: (v: unknown) => unknown) => res({ data: [], error }) }; for (const k of ['select', 'eq', 'is', 'in']) x[k] = () => x; return x }
const sb = {
  from: (t: string) => {
    if (t === 'inspection_findings') return findings()
    if (t === 'inspection_submissions') return listQ(h.subError)
    if (t === 'dar_entries') return listQ(h.darError)
    throw new Error(`unexpected table ${t}`)
  },
}
const sweepRes = (ref = REF(), now = T1) => sweepMissedRoundsForDetachment(sb, DET, now, ref)
const sweep = async (ref = REF(), now = T1) => (await sweepRes(ref, now)).created
const row = (id: string, nudge: string | undefined, over: Record<string, any> = {}) => ({
  id, detachment_id: 'd1', kind: 'missed_round', status: 'open', dedupe_key: m(1).dedupeKey,
  details: { assignment_id: 'as1', shift: 'DS', eff_date: '2026-11-17', expected: 1, filed: 0, behind_by: 1, ...(nudge ? { nudge, nudge_attempts: 1 } : {}) }, ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.rows = []; h.seq = 0; h.missed = []; h.insertError = null; h.updateError = null; h.claimError = null; h.subError = null; h.darError = null; h.existingError = null; h.pendingError = null
  h.notifySupervisors.mockResolvedValue(supOk)
})

describe('missed-round nudge: pending marker on the finding row', () => {
  it('a delivered first nudge ends as sent, with one attempt counted', async () => {
    h.missed = [m(1)]
    expect(await sweep()).toBe(1)
    expect(h.rows[0].details).toMatchObject({ nudge: 'sent', nudge_attempts: 1, assignment_id: 'as1' })
  })

  it('in-app fails after an accepted email: pending_emailed, then the next pass retries in-app only and settles as sent', async () => {
    h.missed = [m(1)]
    h.notifySupervisors.mockResolvedValueOnce(supInAppFail)
    await sweep()
    expect(h.rows[0].details).toMatchObject({ nudge: 'pending_emailed', nudge_attempts: 1 })
    expect(await sweep()).toBe(0)
    expect(h.notifySupervisors).toHaveBeenCalledTimes(2)
    expect(h.notifySupervisors.mock.calls[1][0].restrictChannels).toEqual(['in_app'])
    expect(h.rows[0].details).toMatchObject({ nudge: 'sent', nudge_attempts: 2 })
  })

  it('a nudge that throws keeps the row pending, and its retry sends in full (no email on record)', async () => {
    h.missed = [m(1)]
    h.notifySupervisors.mockRejectedValueOnce(new Error('boom'))
    await sweep()
    expect(h.rows[0].details).toMatchObject({ nudge: 'pending', nudge_attempts: 1 })
    await sweep()
    expect(h.notifySupervisors.mock.calls[1][0].restrictChannels).toBeUndefined()
    expect(h.rows[0].details.nudge).toBe('sent')
  })

  it('gives up after 3 attempts: gave_up, logged with a constant message, no further send', async () => {
    h.missed = [m(1)]
    h.notifySupervisors.mockResolvedValue({ emailSent: false, inAppExpected: true, inAppWritten: false })
    await sweep(); await sweep(); await sweep()
    expect(h.notifySupervisors).toHaveBeenCalledTimes(3)
    expect(h.rows[0].details).toMatchObject({ nudge: 'pending', nudge_attempts: 3 })
    await sweep()
    expect(h.notifySupervisors).toHaveBeenCalledTimes(3)
    expect(h.rows[0].details.nudge).toBe('gave_up')
    expect(console.error).toHaveBeenCalledWith('[automation] missed_round nudge gave up', expect.objectContaining({ detachmentId: 'd1', shift: 'DS' }))
  })

  it('retries BEFORE inserting: a row inserted this pass is not retried in the same run', async () => {
    h.missed = [m(1)]
    h.notifySupervisors.mockResolvedValue(supInAppFail)
    await sweep()
    expect(h.notifySupervisors).toHaveBeenCalledTimes(1)
  })

  it('a finding insert error creates nothing and sends nothing (unchanged)', async () => {
    h.missed = [m(1)]
    h.insertError = { code: '23505' }
    expect(await sweep()).toBe(0)
    expect(h.notifySupervisors).not.toHaveBeenCalled()
  })

  it('a failed details update is logged, never thrown', async () => {
    h.missed = [m(1)]
    h.updateError = { code: 'XX000' }
    await expect(sweep()).resolves.toBe(1)
    expect(console.error).toHaveBeenCalledWith('[automation] missed_round nudge state update failed', expect.objectContaining({ detachmentId: 'd1' }))
  })
})

describe('missed-round nudge: claim before send (R1-B2)', () => {
  it('two overlapping runs: the run that starts while another is still sending skips the nudge', async () => {
    h.missed = [m(1)]
    h.notifySupervisors.mockImplementationOnce(async () => {
      // run B starts (and finishes) while run A is still inside its send; the row is 'pending' with A's claim on it
      await sweep(REF(), T1 + 60_000)
      return supInAppFail
    })
    await sweep()
    expect(h.notifySupervisors).toHaveBeenCalledTimes(1)
  })

  it('two runs that both read the same pending row at once: only one wins the claim and sends', async () => {
    h.rows = [row('old', 'pending')]
    h.missed = [m(1)]
    await Promise.all([sweep(), sweep()])
    expect(h.notifySupervisors).toHaveBeenCalledTimes(1)
    expect(h.rows[0].details).toMatchObject({ nudge: 'sent', nudge_attempts: 2 })
    expect(h.rows[0].details.nudge_claimed_at).toBeUndefined()
  })

  it('a failed state write after the send cannot loop: the attempt is already counted, so the cap still stops the sends', async () => {
    h.missed = [m(1)]
    h.updateError = { code: 'XX000' } // every state write fails; the claim (written first) lands
    h.notifySupervisors.mockResolvedValue(supInAppFail)
    for (let i = 0; i < 6; i++) await sweep(REF(), T1 + i * 3_600_000)
    expect(h.notifySupervisors).toHaveBeenCalledTimes(3)
  })

  it('a claim that fails to write skips the send (constant message, code only)', async () => {
    h.missed = [m(1)]
    h.claimError = { code: 'XX000' }
    await sweep()
    expect(h.notifySupervisors).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledWith('[automation] missed_round nudge claim failed', expect.objectContaining({ detachmentId: 'd1', code: 'XX000' }))
  })

  it('an abandoned claim (the run died mid-send) is retried once its lease has lapsed', async () => {
    h.rows = [row('old', 'pending', { details: { assignment_id: 'as1', shift: 'DS', eff_date: '2026-11-17', nudge: 'pending', nudge_attempts: 1, nudge_claimed_at: new Date(T1 - 3_600_000).toISOString() } })]
    h.missed = [m(1)]
    await sweep()
    expect(h.notifySupervisors).toHaveBeenCalledTimes(1)
    expect(h.rows[0].details).toMatchObject({ nudge: 'sent', nudge_attempts: 2 })
  })
})

describe('missed-round nudge: supersede rules', () => {
  it('a newer milestone: the old row is superseded only once the newer finding EXISTS (select), not before', async () => {
    h.rows = [row('old', 'pending')]
    h.missed = [m(2)]
    await sweep() // retry pass: successor not there yet -> old stays pending; the insert loop then creates it
    expect(h.rows.find((r) => r.id === 'old')?.details.nudge).toBe('pending')
    expect(h.rows).toHaveLength(2)
    await sweep()
    expect(h.rows.find((r) => r.id === 'old')?.details.nudge).toBe('superseded')
  })

  it('the newer finding failing to insert keeps the old row pending', async () => {
    h.rows = [row('old', 'pending')]
    h.missed = [m(2)]
    h.insertError = { code: 'XX000' }
    await sweep(); await sweep()
    expect(h.rows.find((r) => r.id === 'old')?.details.nudge).toBe('pending')
  })

  it('caught up (no longer behind) with trusted reads: superseded, nothing sent', async () => {
    h.rows = [row('old', 'pending_emailed')]
    h.missed = []
    await sweep()
    expect(h.rows[0].details.nudge).toBe('superseded')
    expect(h.notifySupervisors).not.toHaveBeenCalled()
  })

  it('an assignment row that ended (gone from the trusted read) is superseded', async () => {
    h.rows = [row('old', 'pending')]
    h.missed = [{ ...m(1), assignmentId: 'other', dedupeKey: 'missed:d1:other:DS:2026-11-17:1' }]
    await sweep()
    expect(h.rows.find((r) => r.id === 'old')?.details.nudge).toBe('superseded')
  })
})

describe('missed-round nudge: trust gate and scope', () => {
  it('an untrusted reference read (windows/assignments) leaves pending rows exactly as they are, then recovers', async () => {
    h.rows = [row('old', 'pending')]
    h.missed = []
    await sweep(REF({ readOk: false }))
    expect(h.rows[0].details.nudge).toBe('pending')
    await sweep()
    expect(h.rows[0].details.nudge).toBe('superseded')
  })

  it('a failed submissions read leaves pending rows untouched', async () => {
    h.rows = [row('old', 'pending')]
    h.missed = []
    h.subError = { code: 'XX000' }
    await sweep()
    expect(h.rows[0].details.nudge).toBe('pending')
  })

  it('a DAR read that throws propagates as before and leaves pending rows untouched', async () => {
    h.rows = [row('old', 'pending')]
    h.darError = { code: 'XX000' } as never
    await expect(sweep()).rejects.toThrow('DAR lookup failed')
    expect(h.rows[0].details.nudge).toBe('pending')
  })

  it('legacy rows (no nudge key), resolved findings and older effDates are never touched', async () => {
    h.rows = [
      row('legacy', undefined),
      row('resolved', 'pending', { status: 'resolved' }),
      row('older', 'pending', { details: { assignment_id: 'as1', shift: 'DS', eff_date: '2026-11-16', nudge: 'pending', nudge_attempts: 1 } }),
    ]
    h.missed = []
    await sweep()
    expect(h.rows.map((r) => r.details.nudge)).toEqual([undefined, 'pending', 'pending'])
    expect(h.notifySupervisors).not.toHaveBeenCalled()
  })

  it('the new details keys are ignored by the DAR-attribution reader', () => {
    const base = { assignment_id: 'as1', shift: 'DS', eff_date: '2026-11-17' }
    expect(darAttributionKeys({ ...base, nudge: 'pending', nudge_attempts: 2 })).toEqual(darAttributionKeys(base))
  })
})

// #2289 / h19: every read behind "is this round missed?" is trusted or the shift's whole missed-round step is skipped.
describe('missed-round sweep trusts its reads', () => {
  it('a failed submissions read: no finding, no nudge, no retry of a pending row; counted; the recovery run creates and nudges', async () => {
    h.rows = [row('old', 'pending')]
    h.missed = [{ ...m(2) }]
    h.subError = { code: 'XX000' }
    const res = await sweepRes()
    expect(res).toEqual({ created: 0, readFailures: 1 })
    expect(h.rows).toHaveLength(1)
    expect(h.rows[0].details.nudge).toBe('pending')
    expect(h.notifySupervisors).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledWith('[automation] missed_round sweep skipped: reads untrusted', { detachmentId: 'd1', shift: 'DS' })
    h.subError = null
    expect((await sweepRes()).created).toBe(1)
    expect(h.rows).toHaveLength(2)
    expect(h.notifySupervisors).toHaveBeenCalled()
  })

  it('an untrusted reference read (readOk false): no finding, no nudge, counted per shift that has assignments', async () => {
    h.missed = [m(1)]
    const res = await sweepRes(REF({ readOk: false }))
    expect(res.created).toBe(0)
    expect(res.readFailures).toBeGreaterThanOrEqual(1)
    expect(h.rows).toHaveLength(0)
    expect(h.notifySupervisors).not.toHaveBeenCalled()
  })

  it('a failed `existing` lookup: no insert, no nudge, counted, logged with ids and code only', async () => {
    h.missed = [m(1)]
    h.existingError = { code: 'XX000' }
    const res = await sweepRes()
    expect(res).toEqual({ created: 0, readFailures: 1 })
    expect(h.rows).toHaveLength(0)
    expect(h.notifySupervisors).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledWith('[automation] missed_round existing-finding read failed', { detachmentId: 'd1', shift: 'DS', code: 'XX000' })
  })

  it('an insert that loses a race (23505, the dedupe_key unique index) is "already exists": no nudge, quiet, not a failure', async () => {
    h.missed = [m(1)]
    h.insertError = { code: '23505' }
    const res = await sweepRes()
    expect(res).toEqual({ created: 0, readFailures: 0 })
    expect(h.notifySupervisors).not.toHaveBeenCalled()
    expect(console.error).not.toHaveBeenCalled()
  })

  it('any other insert error is logged with ids and code only (no raw error), counted, and sends nothing', async () => {
    h.missed = [m(1)]
    h.insertError = { code: 'XX000', message: 'row text' } as never
    const res = await sweepRes()
    expect(res).toEqual({ created: 0, readFailures: 1 })
    expect(h.notifySupervisors).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledWith('[automation] missed_round insert failed', { detachmentId: 'd1', shift: 'DS', code: 'XX000' })
  })
})

describe('missed-round failures reach the run result (R1-B1)', () => {
  it('a failed pending-findings read in the retry pass is counted, and the shift still creates its new finding', async () => {
    h.rows = [row('old', 'pending')]
    h.missed = [m(2)]
    h.pendingError = { code: 'XX000' }
    const res = await sweepRes()
    expect(res.readFailures).toBe(1)
    expect(res.created).toBe(1)
    expect(h.rows.find((r) => r.id === 'old')?.details.nudge).toBe('pending')
  })

  const q = (data: unknown) => { const x: Record<string, unknown> = { then: (res: (v: unknown) => unknown) => res({ data, error: null }) }; for (const k of ['select', 'eq', 'is', 'in']) x[k] = () => x; return x }
  const runSb = (settings: ReturnType<typeof fakeAppSettings>) => ({
    rpc: async () => ({ data: [], error: null }),
    from: (t: string) => {
      if (t === 'app_settings') return settings.table
      if (t === 'inspection_configs') return q([{ target_pct: 90, detachments: { id: 'd1', name: 'Alpha' } }])
      if (t === 'inspection_assignments') return q([{ shift: 'DS' }])
      if (t === 'inspection_findings') return findings()
      if (t === 'inspection_submissions') return listQ(h.subError)
      if (t === 'dar_entries') return listQ(h.darError)
      return q([])
    },
  })

  it('a DAR lookup error abandons the detachment pass: the run is degraded with the failed-pass count, not ok', async () => {
    h.missed = [m(1)]
    h.darError = { code: 'XX000' } as never
    const out = await runPostInspectionsAutomation(runSb(fakeAppSettings()), T1)
    expect(out).toMatchObject({ detachment_failures: 1, degraded: true, degraded_detail: 'detachment passes failed: 1' })
    expect(console.error).toHaveBeenCalledWith('[automation] detachment pass failed', expect.objectContaining({ detachmentId: 'd1' }))
  })

  it('a pending-findings read error shows up as a read failure on the run', async () => {
    h.missed = []
    h.pendingError = { code: 'XX000' }
    const out = await runPostInspectionsAutomation(runSb(fakeAppSettings()), T1)
    expect(out).toMatchObject({ read_failures: 1, degraded: true, degraded_detail: 'read failures: 1' })
    expect(out).not.toHaveProperty('detachment_failures')
  })
})
