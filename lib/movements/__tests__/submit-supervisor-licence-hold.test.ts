import { describe, it, expect, vi, beforeEach } from 'vitest'

// A supervisor's filing of a posting is never refused for an expired / no-date licence: in `enforce` it is held for review with the
// licence sentence (the admin's commit asks for the reason), in `report` it files as usual with a warning, and a failed check files as
// usual. Since #2900 PR 6 the hold, the duplicate link and the review status are decided by gm_submit_movement (pinned in supabase/tests/gm_submit_movement.test.sql, the hold note included);
// these tests read what the app SENDS to it (never a derived column) and how it words the database's reply.

const { state, uploadAttachment } = vi.hoisted(() => ({
  state: {
    movementType: 'on_duty_borrowed',
    precheck: { data: null as unknown, error: null as unknown },
    precheckThrows: false,
    dupOf: null as string | null,
    inserted: null as Record<string, unknown> | null,   // the p_row of the gm_submit_movement call
    pArgs: [] as string[],
    hold: null as null | { state: string; date: string | null },
    precheckArgs: null as Record<string, unknown> | null,
    isAdmin: false,
    uploads: 0,
    peekAllowed: true,
    gates: 0,
    submitError: null as null | { code: string; message: string },   // makes the gm_submit_movement call fail with this error (a refusal)
    submitThrows: false,   // a lost reply
    removed: [] as string[][],   // the keys the service client was asked to remove
  },
  uploadAttachment: vi.fn(),
}))

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => { state.gates += 1; return { allowed: true } }, rateLimitError: () => ({ message: 'limited' }) }))
vi.mock('@/lib/rate-limit/check', () => ({ peekRateLimit: async () => (state.peekAllowed ? { allowed: true, remaining: 300 } : { allowed: false, retryAfter: 60, limit: 300 }) }))   // the look-before-upload (R2-B4); the quota itself is gm_submit_movement's
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true, access: { isAdmin: state.isAdmin } }) }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { movement: { create: 'c', licence_override: 'o' } }, logAuditEvent: async () => {} }))
vi.mock('../notifications', () => ({ fireMovementNotification: vi.fn() }))
vi.mock('../links', () => ({ getPendingRbtdForGuard: async () => ({ ok: true, rbtd: null }), isOneOpenRbtdViolation: () => false }))
vi.mock('@/lib/guard-requests/guard-scope', () => ({ isGuardOnRoster: async () => true }))
vi.mock('../duplicate', () => ({ findDuplicateMovement: async () => state.dupOf, DUP_AUTOFLAG_NOTES: 'dup-notes' }))
vi.mock('../payload', () => ({
  parseMovementPayload: () => ({
    ok: true,
    attachments: state.isAdmin ? [{ column: 'ticket_url', files: [{ size: 1 }] }] : [],
    payload: {
      movement_type: state.movementType,
      detachment_id: 'd1',
      guard_id: 'g1',
      effective_date: '2026-11-20',
      borrowed_to_detachment_id: 'd2',
    },
  }),
  uploadAttachment,
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: null, error: null }), storage: { from: () => ({ remove: async (keys: string[]) => { state.removed.push(keys); return { error: null } } }) } }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'gm_submit_movement') {
        state.inserted = args.p_row as Record<string, unknown>
        state.pArgs = Object.keys(args)
        if (state.submitThrows) throw new Error('network')
        if (state.submitError) return { data: null, error: state.submitError, status: 400 }
        const held = state.dupOf !== null || state.hold !== null
        return { data: { status: 'committed', id: 'm1', duplicate_of: state.dupOf, review_status: held ? 'needs_review' : 'pending', licence_hold: state.hold, rbtd_violation_count: null, rbtd_is_discipline_case: null }, error: null, status: 200 }
      }
      if (fn !== 'licence_posting_precheck') throw new Error(`unexpected rpc ${fn}`)
      state.precheckArgs = args
      if (state.precheckThrows) throw new Error('network')
      return state.precheck
    },
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'order', 'limit']) chain[m] = () => chain
      chain.maybeSingle = async () => ({ data: table === 'employees' ? { status: 'on_duty' } : null })
      return chain
    },
    storage: { from: () => ({ upload: async () => { state.uploads += 1; return { error: null } }, getPublicUrl: () => ({ data: null }) }) },
  }),
}))

import { submitMovement } from '../submit'

// The roster check (mocked on) reads the form's guard id; it must match the parsed payload's guard (g1).
const supervisorForm = () => { const fd = new FormData(); fd.set('guardId', 'g1'); return fd }
const SUP = { audience: 'supervisor' as const, supervisorScopeIds: ['d1'] }

const reply = (mode: 'enforce' | 'report', over: Record<string, unknown> = {}) => ({
  data: { mode, posting: true, state: 'expired', licence_expiry_date: '2026-03-05', can_override: false, ...over },
  error: null,
})

beforeEach(() => {
  state.movementType = 'on_duty_borrowed'
  state.precheck = reply('enforce')
  state.precheckThrows = false
  state.dupOf = null
  state.hold = null
  state.pArgs = []
  state.inserted = null
  state.precheckArgs = null
  state.isAdmin = false
  state.uploads = 0
  state.peekAllowed = true
  state.gates = 0
  state.submitError = null
  state.submitThrows = false
  state.removed = []
  uploadAttachment.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('submitMovement: a supervisor filing for a person with an expired licence', () => {
  it('[a supervisor filing for an expired guard committed as a plain pending row with no warning] the database hold reaches the caller as licenceHeld, and the row carries no derived column', async () => {
    state.hold = { state: 'expired', date: '2026-03-05' }
    const res = await submitMovement(supervisorForm(), SUP)
    expect(res).toEqual({ ok: true, id: 'm1', isDuplicate: false, licenceHeld: { state: 'expired', date: '2026-03-05' } })
    // submitted_by, review_status, duplicate_of, reviewer_notes and the applied flag are the database's: the row never carries them (a caller duplicate_of is refused).
    for (const k of ['submitted_by', 'review_status', 'duplicate_of', 'reviewer_notes', 'applied_to_status']) expect(state.inserted).not.toHaveProperty(k)
    // The pre-check asks about the status the filing would post, and the borrowing store.
    expect(state.precheckArgs).toEqual({ p_employee_id: 'g1', p_patch: { status: 'borrowed', detachment_id: 'd2' } })
  })

  it('[a duplicate filing losing its duplicate note] the note is sent for the database to store on a parked row, the duplicate id is read from the reply', async () => {
    state.dupOf = 'older-1'
    const res = await submitMovement(supervisorForm(), SUP)
    expect(res).toMatchObject({ ok: true, isDuplicate: true })
    expect(state.pArgs).toEqual(['p_row'])   // the database writes the standard duplicate note itself: the call carries no note
    expect(state.inserted).not.toHaveProperty('duplicate_of')
  })

  it('[a no-date guard being held] the missing state reaches the caller', async () => {
    state.hold = { state: 'missing', date: null }
    const res = await submitMovement(supervisorForm(), SUP)
    expect(res).toMatchObject({ ok: true, licenceHeld: { state: 'missing', date: null } })
  })

  it('[report mode changing behaviour] files as usual and only carries the warning', async () => {
    state.precheck = reply('report')
    const res = await submitMovement(supervisorForm(), SUP)
    expect(res).toEqual({ ok: true, id: 'm1', isDuplicate: false, licenceWarning: { state: 'expired', date: '2026-03-05' } })
    expect(state.inserted).not.toHaveProperty('review_status')
  })

  it.each([
    ['an rpc error', () => { state.precheck = { data: null, error: { code: '42501' } } }],
    ['a thrown call', () => { state.precheckThrows = true }],
    ['an unreadable reply', () => { state.precheck = { data: { nonsense: true }, error: null } }],
  ])('[a failed check refusing a supervisor filing] %s files as usual with no licence marker', async (_name, arrange) => {
    arrange()
    const res = await submitMovement(supervisorForm(), SUP)
    expect(res).toEqual({ ok: true, id: 'm1', isDuplicate: false })
    expect(state.inserted).not.toHaveProperty('review_status')
    expect(state.inserted).not.toHaveProperty('reviewer_notes')
  })

  it('[a leave filing held for a licence it does not post against] a non-posting reply files as usual', async () => {
    state.movementType = 'on_sick_leave'
    state.precheck = reply('enforce', { posting: false })
    const res = await submitMovement(supervisorForm(), SUP)
    expect(res).toEqual({ ok: true, id: 'm1', isDuplicate: false })
    expect(state.inserted).not.toHaveProperty('review_status')
    expect(state.precheckArgs).toEqual({ p_employee_id: 'g1', p_patch: { status: 'on_sick_leave' } })
  })
})

describe('submitMovement: an admin filing blocked by the licence check uploads nothing', () => {
  // Production failure: attachments / photos were uploaded BEFORE the licence pre-check, so every blocked attempt (and its reason
  // retry) left another orphan copy in private storage.
  it('[a licence-blocked admin filing leaving an orphan attachment or photo in storage] enforce refuses with no upload', async () => {
    state.isAdmin = true
    const fd = new FormData()
    fd.set('photos', new File([new Uint8Array([1])], 'p.jpg', { type: 'image/jpeg' }))
    const res = await submitMovement(fd, { audience: 'admin' })
    expect(res).toMatchObject({ ok: false, licenceBlocked: { state: 'expired', date: '2026-03-05' } })
    expect(uploadAttachment).not.toHaveBeenCalled()
    expect(state.uploads).toBe(0)
  })

  // Production failure: a reason over 500 characters went on to upload, then the database refused it and the files were left unreferenced.
  it('[an over-long override reason orphaning uploads before the database refuses it] is refused with no upload', async () => {
    state.isAdmin = true
    state.precheck = reply('enforce', { can_override: true })
    const fd = new FormData()
    fd.set('photos', new File([new Uint8Array([1])], 'p.jpg', { type: 'image/jpeg' }))
    const res = await submitMovement(fd, { audience: 'admin', licenceOverrideReason: 'x'.repeat(501) })
    expect(res).toMatchObject({ ok: false, licenceBlocked: { canOverride: true } })
    expect(uploadAttachment).not.toHaveBeenCalled()
    expect(state.uploads).toBe(0)
  })

  // Production failure: SQL char_length counts code points, so 499 letters plus one emoji (501 UTF-16 units) is a valid 500-character reason; counting UTF-16 units refused it.
  it('[a reason at the cap in characters but over it in UTF-16 units being refused] is accepted and goes on to upload', async () => {
    state.isAdmin = true
    state.precheck = reply('enforce', { can_override: true })
    const fd = new FormData()
    fd.set('photos', new File([new Uint8Array([1])], 'p.jpg', { type: 'image/jpeg' }))
    await submitMovement(fd, { audience: 'admin', licenceOverrideReason: 'x'.repeat(499) + '😀' }).catch(() => {})
    expect(uploadAttachment).toHaveBeenCalled()
  })
})

describe('submitMovement: a supervisor over the movement quota uploads nothing', () => {
  // Production failure (R2-B4): the quota is spent inside gm_submit_movement, after the server-side photo upload, so a supervisor who had used up the hour
  // could retry a multipart filing again and again and leave another unreferenced file in private storage each time.
  it('[a spent quota leaving an orphan photo per retry] is refused before the upload and before the rpc', async () => {
    state.peekAllowed = false
    const fd = supervisorForm()
    fd.set('photos', new File([new Uint8Array([1])], 'p.jpg', { type: 'image/jpeg' }))
    const res = await submitMovement(fd, SUP)
    expect(res).toEqual({ ok: false, error: 'limited' })
    expect(state.uploads).toBe(0)
    expect(state.inserted).toBeNull()
  })

  // Control: the look is not a second count. The app spends no token for this filing (gm_submit_movement spends the one), and the filing still uploads and files.
  it('[the look-before-upload double counting a filing] a supervisor under the quota uploads, files, and spends no token here', async () => {
    const fd = supervisorForm()
    fd.set('photos', new File([new Uint8Array([1])], 'p.jpg', { type: 'image/jpeg' }))
    const res = await submitMovement(fd, SUP)
    expect(res).toMatchObject({ ok: true, id: 'm1' })
    expect(state.uploads).toBe(1)
    expect(state.gates).toBe(0)
  })
})

describe('submitMovement: the uploads of a filing the database refused', () => {
  const multipart = () => {
    const fd = supervisorForm()
    fd.set('photos', new File([new Uint8Array([1])], 'p.jpg', { type: 'image/jpeg' }))
    return fd
  }
  // Production failure (R3-B4): two multipart filings can both pass the look-before-upload on the last quota slot (or hit any other refusal inside gm_submit_movement), and the refused one
  // left its uploaded photo in private storage with no row naming it.
  it('[a refused filing leaving its server-side upload in storage] the proven refusal removes exactly the objects this call uploaded', async () => {
    state.submitError = { code: '54000', message: 'rate_limited' }
    const res = await submitMovement(multipart(), SUP)
    expect(res).toMatchObject({ ok: false })
    expect(res).not.toHaveProperty('outcomeUnknown')
    expect(state.uploads).toBe(1)
    expect(state.removed).toHaveLength(1)
    expect(state.removed[0]).toHaveLength(1)
    expect(state.removed[0][0]).toMatch(/^guard-movements\/photo\/u1\/.+\.jpg$/)
  })

  // Production failure: a lost reply may have committed the row that names the file; taking the file back would leave a filing with a broken attachment.
  it('[an unknown outcome deleting a committed filing\'s photo] a lost reply removes nothing', async () => {
    state.submitThrows = true
    const res = await submitMovement(multipart(), SUP)
    expect(res).toMatchObject({ ok: false, outcomeUnknown: true })
    expect(state.uploads).toBe(1)
    expect(state.removed).toEqual([])
  })

  // Control: a filing that commits keeps its uploads.
  it('[a committed filing losing its photo] removes nothing', async () => {
    const res = await submitMovement(multipart(), SUP)
    expect(res).toMatchObject({ ok: true, id: 'm1' })
    expect(state.removed).toEqual([])
  })
})
