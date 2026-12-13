import { describe, it, expect, vi, beforeEach } from 'vitest'

const notifyAdmins = vi.fn(async (_n: unknown): Promise<unknown> => ({ inAppExpected: true, inAppRowId: 'r1', emailSent: false }))
const notifySupervisors = vi.fn(async (_n: unknown): Promise<unknown> => ({ emailSent: false, inAppExpected: true, inAppWritten: true }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (n: unknown) => notifyAdmins(n) }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: (n: unknown) => notifySupervisors(n) }))

import { renderClosedStoreOffboarding, renderContactChange, judgeOutcome } from '../lifecycle-notify'
import type { ContactNotice } from '../notices'

type Rows = Record<string, Record<string, unknown>[]>
/** Inbox tables the once-only check reads (supervisor_notifications / admin_notifications): rows filtered by eq on a column or on `payload->>key`. */
const INBOX_TABLES = ['supervisor_notifications', 'admin_notifications']
/** Stub for the paged, chunked reads (mcdo_stores, employees) and the single post read: `rows` per table, `error` fails every read. */
function adminWith(rows: Rows, error: { message: string } | null = null, inboxError: { message: string } | null = null) {
  return {
    from: (table: string) => {
      let col = ''; let chunk: string[] = []; let eq: unknown
      const q: Record<string, unknown> = {}
      if (INBOX_TABLES.includes(table)) {
        const conds: [string, unknown][] = []
        q.select = () => q
        q.eq = (c: string, v: unknown) => { conds.push([c, v]); return q }
        q.limit = () => q
        q.then = (resolve: (v: unknown) => void) => resolve(inboxError ? { data: null, error: inboxError } : {
          data: (rows[table] ?? []).filter((r) => conds.every(([c, v]) => (c.startsWith('payload->>') ? (r.payload as Record<string, unknown>)?.[c.slice(10)] === v : r[c] === v))),
          error: null,
        })
        return q
      }
      q.select = () => q
      q.not = () => q
      q.order = () => q
      q.eq = (_c: string, v: unknown) => { eq = v; return q }
      q.in = (c: string, ids: string[]) => { col = c; chunk = ids; return q }
      q.range = async (from: number, to: number) => {
        if (error) return { data: null, error }
        return { data: (rows[table] ?? []).filter((r) => chunk.includes(r[col] as string)).slice(from, to + 1), error: null }
      }
      q.maybeSingle = async () => (error ? { data: null, error } : { data: (rows[table] ?? []).find((r) => r.id === eq) ?? null, error: null })
      return q
    },
  } as never
}
const O = { idempotencyBase: 'mcdo_import.notice:imp1:0' }

describe('renderClosedStoreOffboarding', () => {
  beforeEach(() => { notifyAdmins.mockClear(); vi.restoreAllMocks() })
  const stores = [{ id: 's1', detachment_id: 'd1' }]

  it('counts every active guard, paging past the 1,000-row response cap, at the store\'s CURRENT post', async () => {
    const guards = Array.from({ length: 1500 }, (_, i) => ({ id: `g${i}`, detachment_id: 'd1' }))
    const out = await renderClosedStoreOffboarding(adminWith({ mcdo_stores: stores, employees: guards }), ['s1'], O)
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    expect(notifyAdmins.mock.calls[0]![0]).toMatchObject({ type: 'mcdo_store.closed_needs_offboarding', payload: { storeCount: 1, guardCount: 1500 }, strictRegistry: true, idempotencyBase: O.idempotencyBase })
    expect(out.kind).toBe('admin')
  })

  it('nothing to send (no guards, or no store still closed and linked) is an explicit delivered outcome and sends nothing', async () => {
    const none = await renderClosedStoreOffboarding(adminWith({ mcdo_stores: stores, employees: [] }), ['s1'], O)
    const unlinked = await renderClosedStoreOffboarding(adminWith({ mcdo_stores: [{ id: 's1', detachment_id: null }], employees: [] }), ['s1'], O)
    expect(notifyAdmins).not.toHaveBeenCalled()
    expect([judgeOutcome(none).delivered, judgeOutcome(unlinked).delivered]).toEqual([true, true])
  })

  it('a failed read still tells the admins (high priority, count from the payload ids, no guessed numbers) and logs a constant message', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await renderClosedStoreOffboarding(adminWith({}, { message: 'boom' }), ['s1', 's2'], O)
    expect(notifyAdmins.mock.calls[0]![0]).toMatchObject({ type: 'mcdo_store.closed_needs_offboarding', priority: 'high', payload: { storeCount: 2, guardCheckFailed: true } })
    expect(spy).toHaveBeenCalledWith('[mcdo-import] closed-store guard check failed', expect.objectContaining({ op: 'closed_guard_check', count: 2 }))
  })
})

describe('renderContactChange', () => {
  beforeEach(() => { notifySupervisors.mockClear(); vi.restoreAllMocks() })
  const group: ContactNotice = { detachmentId: 'd2', stores: [{ storeId: 's1', storeCode: 'C-1', storeName: 'Store 1', fields: ['rgm_name', 'rgm_email'] }] }

  const linked = (det: string | null) => ({ mcdo_stores: [{ id: 's1', detachment_id: det }], detachments: [{ id: 'd2' }, { id: 'd3' }] })

  // Failure caught: a swallowed throw counted as delivered, so a lost contact notice was never retried (#3152).
  it('returns the notifier result and does not swallow a throw', async () => {
    const res = await renderContactChange(adminWith(linked('d2')), group, O)
    expect(res).toEqual({ kind: 'contact', result: { emailSent: false, inAppExpected: true, inAppWritten: true } })
    expect(notifySupervisors.mock.calls[0]![0]).toMatchObject({ detachmentId: 'd2', title: 'Store contact updated', strictLookup: true, idempotencyBase: expect.stringMatching(/^mcdo_import\.notice:imp1:0:d2:[0-9a-f]{8}$/), body: 'The latest org-chart import updated client contacts for: Store 1 (RGM name, RGM email).' })
    notifySupervisors.mockRejectedValueOnce(new Error('x'))
    await expect(renderContactChange(adminWith(linked('d2')), group, O)).rejects.toThrow('x')
  })

  // Failure caught: a post deleted after the commit made the supervisor / stand-in insert fail on its foreign key forever (a poison item).
  it('a post deleted since the commit is a delivered skip with a constant log, nothing sent', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await renderContactChange(adminWith({ mcdo_stores: [{ id: 's1', detachment_id: 'd2' }], detachments: [] }), group, O)
    expect(notifySupervisors).not.toHaveBeenCalled()
    expect(judgeOutcome(res).delivered).toBe(true)
    expect(spy).toHaveBeenCalledWith(expect.any(String), { op: 'notices_post_gone' })
  })

  // Failure caught (R1-B3): a store relinked after the commit, before the sweep, had its contact notice sent to the OLD post's supervisors and nothing to the new post's.
  it('the audience is the store\'s CURRENT post: a relink since the commit moves the notice to the new post; a store unlinked since gets none', async () => {
    const res = await renderContactChange(adminWith(linked('d3')), group, O)
    expect(notifySupervisors).toHaveBeenCalledTimes(1)
    expect(notifySupervisors.mock.calls[0]![0]).toMatchObject({ detachmentId: 'd3', title: 'Store contact updated', idempotencyBase: expect.stringMatching(/^mcdo_import\.notice:imp1:0:d3:[0-9a-f]{8}$/), payload: { stores: [{ store_code: 'C-1', store_name: 'Store 1', fields: ['rgm_name', 'rgm_email'] }] } })
    expect(res.kind).toBe('contact')
    notifySupervisors.mockClear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const unlinked = await renderContactChange(adminWith(linked(null)), group, O)
    expect(notifySupervisors).not.toHaveBeenCalled()
    expect(judgeOutcome(unlinked).delivered).toBe(true)
  })

  // Failure caught (R1-B1): post A's provider key was the bare item base while A was the only post, and base:A once B joined the retry, so A's unchanged email got a new key and a duplicate.
  it('a post keeps the same provider key when another post joins the retry', async () => {
    const two: ContactNotice = { detachmentId: 'd2', stores: [
      { storeId: 's1', storeCode: 'C-1', storeName: 'Store 1', fields: ['rgm_name'] },
      { storeId: 's2', storeCode: 'C-2', storeName: 'Store 2', fields: ['rgm_name'] },
    ] }
    const at = (s2: string | null) => ({ mcdo_stores: [{ id: 's1', detachment_id: 'd2' }, { id: 's2', detachment_id: s2 }], detachments: [{ id: 'd2' }, { id: 'd3' }] })
    await renderContactChange(adminWith(at(null)), two, O)
    const first = notifySupervisors.mock.calls.map((c) => c[0] as { detachmentId: string; idempotencyBase: string })
    notifySupervisors.mockClear()
    await renderContactChange(adminWith(at('d3')), two, O)
    const retry = notifySupervisors.mock.calls.map((c) => c[0] as { detachmentId: string; idempotencyBase: string })
    const key = (calls: typeof first, det: string) => calls.find((c) => c.detachmentId === det)?.idempotencyBase
    expect(key(retry, 'd2')).toBe(key(first, 'd2'))
    expect(key(retry, 'd3')).toMatch(/^mcdo_import\.notice:imp1:0:d3:[0-9a-f]{8}$/)
  })
})

describe('renderContactChange once-only inbox write per post', () => {
  beforeEach(() => { notifySupervisors.mockReset(); vi.restoreAllMocks() })
  const two: ContactNotice = { detachmentId: 'd2', stores: [
    { storeId: 's1', storeCode: 'C-1', storeName: 'Store 1', fields: ['rgm_name'] },
    { storeId: 's2', storeCode: 'C-2', storeName: 'Store 2', fields: ['rgm_name'] },
  ] }
  const world = { mcdo_stores: [{ id: 's1', detachment_id: 'd2' }, { id: 's2', detachment_id: 'd3' }], detachments: [{ id: 'd2' }, { id: 'd3' }] }

  // Failure caught (#3222): post A's inbox row was written but post B's was not, so the item was "not delivered" and EVERY retry notified post A again, adding another inbox row there each sweep.
  it('a retry after post A was written and post B was refused adds no second inbox row at A and tries B again', async () => {
    const inbox: Record<string, unknown>[] = []
    let refuseB = true
    notifySupervisors.mockImplementation(async (n: unknown) => {
      const input = n as { detachmentId: string; payload: Record<string, unknown>; restrictChannels?: string[] }
      const inAppOff = input.restrictChannels && !input.restrictChannels.includes('in_app')
      if (inAppOff) return { emailSent: true, inAppExpected: false, inAppWritten: false }
      if (input.detachmentId === 'd3' && refuseB) return { emailSent: false, inAppExpected: true, inAppWritten: false }
      inbox.push({ detachment_id: input.detachmentId, kind: 'mcdo_import.contact_changed', payload: input.payload })
      return { emailSent: true, inAppExpected: true, inAppWritten: true }
    })
    const admin = () => adminWith({ ...world, supervisor_notifications: inbox })
    const first = await renderContactChange(admin(), two, O)
    expect(judgeOutcome(first).delivered).toBe(false)
    expect(inbox.map((r) => r.detachment_id)).toEqual(['d2'])
    expect(inbox[0]).toMatchObject({ payload: { notice_key: expect.stringMatching(/^mcdo_import\.notice:imp1:0:d2:[0-9a-f]{8}$/) } })

    refuseB = false
    const second = await renderContactChange(admin(), two, O)
    expect(judgeOutcome(second).delivered).toBe(true)
    expect(inbox.map((r) => r.detachment_id).sort()).toEqual(['d2', 'd3'])   // d2 NOT written again; d3 now written once
    // A's email leg still runs on the retry (the worker may have died between its inbox write and its send; the provider key collapses a repeat), without an inbox row.
    const retryA = notifySupervisors.mock.calls.map((c) => c[0] as { detachmentId: string; restrictChannels?: string[] }).filter((c) => c.detachmentId === 'd2').at(-1)
    expect(retryA?.restrictChannels).toEqual(['email'])
  })

  // Failure caught (R1-B5): post A's inbox copy covered store 1; a retry after store 2 moved to A found A's old key, skipped the write and marked the item delivered, so A's supervisors never heard about store 2.
  it('a store that joins a post between attempts gets its own inbox copy there (the key covers the post\'s current store set)', async () => {
    const inbox: Record<string, unknown>[] = []
    let refuseB = true
    notifySupervisors.mockImplementation(async (n: unknown) => {
      const input = n as { detachmentId: string; payload: Record<string, unknown>; restrictChannels?: string[] }
      if (input.restrictChannels && !input.restrictChannels.includes('in_app')) return { emailSent: true, inAppExpected: false, inAppWritten: false }
      if (input.detachmentId === 'd3' && refuseB) return { emailSent: false, inAppExpected: true, inAppWritten: false }
      inbox.push({ detachment_id: input.detachmentId, kind: 'mcdo_import.contact_changed', payload: input.payload })
      return { emailSent: true, inAppExpected: true, inAppWritten: true }
    })
    const first = await renderContactChange(adminWith({ ...world, supervisor_notifications: inbox }), two, O)
    expect(judgeOutcome(first).delivered).toBe(false)
    expect(inbox.map((r) => r.detachment_id)).toEqual(['d2'])

    refuseB = false
    const moved = { mcdo_stores: [{ id: 's1', detachment_id: 'd2' }, { id: 's2', detachment_id: 'd2' }], detachments: [{ id: 'd2' }, { id: 'd3' }] }
    const second = await renderContactChange(adminWith({ ...moved, supervisor_notifications: inbox }), two, O)
    expect(judgeOutcome(second).delivered).toBe(true)
    const atD2 = inbox.filter((r) => r.detachment_id === 'd2')
    expect(atD2).toHaveLength(2)
    expect(new Set(atD2.map((r) => (r.payload as { notice_key: string }).notice_key)).size).toBe(2)
    expect((atD2[1]!.payload as { stores: unknown[] }).stores).toHaveLength(2)
  })

  // Failure caught: a read of the existing inbox copy that errored was taken as "none written", so the retry wrote a duplicate.
  it('an inbox check that errors throws (the item retries) and notifies nobody', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(renderContactChange(adminWith({ ...world, supervisor_notifications: [] }, null, { message: 'boom' }), two, O)).rejects.toThrow()
    expect(notifySupervisors).not.toHaveBeenCalled()
  })
})

describe('judgeOutcome', () => {
  // Failure caught: an inbox insert that failed (resolved, not thrown) counted as sent.
  it('an expected inbox copy that was not written is NOT delivered; an accepted email then marks the item for an in-app-only retry', () => {
    expect(judgeOutcome({ kind: 'admin', result: { inAppExpected: true, inAppRowId: null, emailSent: true } })).toEqual({ delivered: false, emailAccepted: true })
    expect(judgeOutcome({ kind: 'contact', result: { emailSent: true, inAppExpected: true, inAppWritten: false } })).toEqual({ delivered: false, emailAccepted: true })
    expect(judgeOutcome({ kind: 'admin', result: { inAppExpected: true, inAppRowId: 'r', emailSent: false } }).delivered).toBe(true)
  })
  // Failure caught: an email-only kind whose every send failed counted as delivered (no inbox copy to prove otherwise).
  it('an email-only item is not delivered when the email leg failed, and is delivered when nobody was to be emailed', () => {
    expect(judgeOutcome({ kind: 'admin', result: { inAppExpected: false, inAppRowId: null, emailSent: false, emailFailed: true } }).delivered).toBe(false)
    expect(judgeOutcome({ kind: 'admin', result: { inAppExpected: false, inAppRowId: null, emailSent: false } }).delivered).toBe(true)
    expect(judgeOutcome({ kind: 'admin', result: { inAppExpected: false, inAppRowId: null, skipped: 'disabled', emailSent: false } }).delivered).toBe(true)
  })
})
