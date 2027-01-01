// The Promotion Order actions: who may call them, what a save answers when it must not write, and what happens to an
// uploaded object. The database functions and the sheet builder are mocked at their seams.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import { SAVE_BUSY_TEXT } from '@/lib/promotion-order/server/results'
import {
  attachScanToOrders, cancelPromotionOrder, finishScanUpload, markScanUnreadable, previewPromotionOrders,
  savePromotionOrders, savePromotionSignatures, startScanUpload, waivePromotionChange,
} from '../actions'

const m = vi.hoisted(() => ({
  access: vi.fn(), rpc: vi.fn(), download: vi.fn(), remove: vi.fn(), signedUrl: vi.fn(), named: vi.fn(),
  buildDrafts: vi.fn(), loadSiteStatus: vi.fn(), audit: vi.fn(), session: vi.fn(), revalidate: vi.fn(), loadBatch: vi.fn(),
}))

vi.mock('@/lib/admin-rbac/access', async (original) => ({ ...(await original<object>()), getAdminAccess: m.access }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: m.revalidate }))
vi.mock('@/lib/audit-log', async (original) => ({ ...(await original<object>()), logAuditEvent: m.audit }))
vi.mock('@/lib/supabase/server', () => ({ createClient: m.session }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: m.rpc,
    storage: { from: () => ({ download: m.download, remove: m.remove, createSignedUploadUrl: m.signedUrl }) },
    from: () => ({ select: () => ({ eq: () => ({ limit: m.named }) }) }),
  }),
}))
vi.mock('@/lib/promotion-order/create', () => ({ buildDrafts: m.buildDrafts, toCreatePayload: () => [] }))
vi.mock('@/lib/promotion-order/readiness', () => ({ readinessText: () => 'Test Guard is a placeholder, not a real employee record.' }))
vi.mock('@/lib/promotion-order/list', () => ({ loadSiteStatus: m.loadSiteStatus }))
vi.mock('@/lib/promotion-order/records', () => ({ loadBatch: m.loadBatch }))

const ID = '11111111-1111-4111-8111-111111111111'
const KEY = '22222222-2222-4222-8222-222222222222'
const SITE = '33333333-3333-4333-8333-333333333333'

const admin = (restricted: [string, 'all' | 'read' | 'write'][] = []): AdminAccess => ({
  userId: ID, roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true, isActive: true,
  classifications: ['operations'],
  restrictions: new Set(restricted.map(([section, action]) => `operations:${section}:${action}`)),
} as unknown as AdminAccess)

/** Each database function answers its next queued value, the last one again after that. */
function answers(queued: Record<string, unknown[]>) {
  m.rpc.mockImplementation(async (fn: string) => {
    const list = queued[fn]
    if (!list) throw new Error(`unexpected call of ${fn}`)
    return { data: list.length > 1 ? list.shift() : list[0], error: null }
  })
}
const called = () => m.rpc.mock.calls.map((c) => c[0])

const drafts = (fingerprint: string, readiness: unknown[] = []) => ({ fingerprint, orders: [{ sites: [], readiness }] })
const save = (siteIds = [SITE]) => savePromotionOrders({ requestKey: KEY, orderDate: '2027-01-02', orders: [{ siteIds }], fingerprint: 'seen' })
const finish = () => finishScanUpload({ submissionId: KEY, orderIds: [ID], mime: 'application/pdf', pageNo: null })
const stored = (text: string) => m.download.mockResolvedValue({ data: new Blob([text]), error: null })

beforeEach(() => {
  vi.clearAllMocks()
  m.access.mockResolvedValue(admin())
  m.session.mockResolvedValue({})
  m.named.mockResolvedValue({ data: [], error: null })
  m.loadBatch.mockResolvedValue([{ orderDate: '2027-01-02', sites: [{ detachmentId: SITE }] }])
  m.remove.mockResolvedValue({ error: null })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('who may call', () => {
  const calls = {
    previewPromotionOrders: () => previewPromotionOrders({ orders: [{ siteIds: [SITE] }], orderDate: '2027-01-02' }),
    savePromotionOrders: save,
    cancelPromotionOrder: () => cancelPromotionOrder({ orderId: ID, reason: 'wrong date', version: 1 }),
    savePromotionSignatures: () => savePromotionSignatures({ orderId: ID, slots: [{ slotNo: 1, signedOn: '2027-01-02' }], version: 1 }),
    waivePromotionChange: () => waivePromotionChange({ detachmentId: SITE, orderId: ID, reason: 'same people', fingerprint: 'seen' }),
    startScanUpload: () => startScanUpload({ submissionId: KEY, orderId: ID, mime: 'application/pdf', bytes: 10 }),
    finishScanUpload: finish,
    attachScanToOrders: () => attachScanToOrders({ fileId: KEY, orderIds: [ID] }),
    markScanUnreadable: () => markScanUnreadable({ orderId: ID, fileId: KEY, reason: 'blurred' }),
  }
  const denied = {
    'no Materials edit': admin([['materials', 'write']]),
    'no view of Clients or HR': admin([['clients', 'read'], ['human-resources', 'read']]),
  }

  it.each(Object.entries(calls))('%s refuses and touches nothing', async (_name, call) => {
    for (const access of Object.values(denied)) {
      m.access.mockResolvedValue(access)
      expect(await call()).toMatchObject({ error: expect.any(String) })
    }
    for (const touched of [m.rpc, m.session, m.download, m.signedUrl, m.buildDrafts, m.loadSiteStatus]) expect(touched).not.toHaveBeenCalled()
  })
})

describe('savePromotionOrders', () => {
  it('writes nothing and answers the fresh sheet when the one on screen has moved on', async () => {
    answers({ find_promotion_orders: [{ result: 'none' }] })
    m.buildDrafts.mockResolvedValue(drafts('now'))
    expect(await save()).toEqual({ error: expect.any(String), code: 'changed', data: drafts('now') })
    expect(called()).not.toContain('create_promotion_orders')
    expect(m.audit).not.toHaveBeenCalled()
  })

  // A half-typed year would be frozen on a numbered order.
  it.each(['0202-01-02', '2027-02-30'])('writes nothing for the order date %s', async (orderDate) => {
    const result = await savePromotionOrders({ requestKey: KEY, orderDate, orders: [{ siteIds: [SITE] }], fingerprint: 'seen' })
    expect(result).toEqual({ error: 'Check the order date, then save again.' })
  })

  it('stops at a placeholder before anything is written', async () => {
    answers({ find_promotion_orders: [{ result: 'none' }] })
    m.buildDrafts.mockResolvedValue(drafts('seen', [{ kind: 'placeholder', employeeId: ID, name: 'Test Guard', detachmentId: SITE }]))
    expect(await save()).toEqual({ error: 'Test Guard is a placeholder, not a real employee record.' })
    expect(called()).not.toContain('create_promotion_orders')
  })

  it.each([
    ['the first look', { find_promotion_orders: [{ result: 'busy' }] }],
    ['the save', { find_promotion_orders: [{ result: 'none' }], create_promotion_orders: [{ result: 'busy' }] }],
    ['the look before a refusal', { find_promotion_orders: [{ result: 'none' }, { result: 'busy' }], create_promotion_orders: [{ result: 'site_closed' }] }],
  ])('never says "not saved" when %s is busy', async (_point, queued) => {
    answers(queued)
    m.buildDrafts.mockResolvedValue(drafts('seen'))
    expect(await save()).toEqual({ error: SAVE_BUSY_TEXT })
    expect(SAVE_BUSY_TEXT).not.toMatch(/not saved|nothing/i)
  })

  const found = { result: 'found', orders: [{ id: ID, order_number: 'PO-2027-0001', batch_no: 1 }] }
  const answered = { ok: true, data: { requestKey: KEY, orders: [{ id: ID, number: 'PO-2027-0001' }] } }

  it('answers the orders its request key already saved, without building or auditing again', async () => {
    answers({ find_promotion_orders: [found] })
    expect(await save()).toEqual(answered)
    expect(m.buildDrafts).not.toHaveBeenCalled()
    expect(m.audit).not.toHaveBeenCalled()
  })

  // The second press after a lost answer would open the first orders and drop the date or detachment changed since.
  it.each([
    ['another date', { orderDate: '2027-01-01', sites: [{ detachmentId: SITE }] }, [SITE]],
    ['other detachments', { orderDate: '2027-01-02', sites: [{ detachmentId: SITE }, { detachmentId: ID }] }, [SITE]],
    // The names, location and lines print in this order.
    ['the detachments joined the other way round', { orderDate: '2027-01-02', sites: [{ detachmentId: SITE }, { detachmentId: ID }] }, [ID, SITE]],
  ])('does not call it saved when the first save has %s', async (_what, first, siteIds) => {
    answers({ find_promotion_orders: [found] })
    m.loadBatch.mockResolvedValue([first])
    expect(await save(siteIds)).toEqual({ error: expect.stringContaining('PO-2027-0001'), code: 'saved_before' })
    expect(m.revalidate).toHaveBeenCalled()
  })

  it('answers the orders, not "changed", when an earlier try saved while this one was building', async () => {
    answers({ find_promotion_orders: [{ result: 'none' }, found] })
    m.buildDrafts.mockResolvedValue(drafts('now'))
    expect(await save()).toEqual(answered)
  })
})

describe('waivePromotionChange', () => {
  const waive = () => waivePromotionChange({ detachmentId: SITE, orderId: ID, reason: 'same people', fingerprint: 'seen' })
  const today = (fingerprint: string, waived = false) => m.loadSiteStatus.mockResolvedValue({ newest: { id: ID }, fingerprint, waived })

  // A change made after the page was read would be waved off unseen; one already waved off would stay on the list as it was.
  it('waves off only the difference the page showed, and renders again when that is already recorded', async () => {
    answers({ waive_promotion_change: [{ result: 'saved' }] })
    today('now')
    expect(await waive()).toEqual({ error: expect.any(String), reread: true })
    expect(m.rpc).not.toHaveBeenCalled()

    today('seen', true)
    expect(await waive()).toEqual({ ok: true, data: { repeat: true } })
    expect(m.revalidate).toHaveBeenCalled()
  })
})

describe('finishScanUpload', () => {
  it('refuses and removes a file whose bytes are not its type', async () => {
    stored('<html>not a pdf</html>')
    expect(await finish()).toEqual({ error: expect.stringContaining('PDF') })
    expect(m.remove).toHaveBeenCalledWith([`${KEY}.pdf`])
    expect(m.rpc).not.toHaveBeenCalled()
  })

  it('keeps the stored object and writes no second audit entry on a repeat', async () => {
    stored('%PDF-1.7 synthetic')
    answers({
      add_promotion_file: [{ result: 'saved', file_id: SITE, repeat: true }],
      attach_promotion_file: [{ result: 'saved', repeat: true }],
    })
    expect(await finish()).toEqual({ ok: true, data: { fileId: SITE, repeat: true } })
    expect(m.remove).not.toHaveBeenCalled()
    expect(m.audit).not.toHaveBeenCalled()
  })
})
