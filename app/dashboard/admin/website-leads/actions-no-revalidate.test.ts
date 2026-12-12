// app/dashboard/admin/website-leads/actions-no-revalidate.test.ts
//
// One render per click: a server action that calls revalidatePath makes its own
// response carry a full re-render of the route, and every caller of these
// actions (WebsiteLeadsClient, TrashClient) also router.refresh()es on success
// — so the revalidate rendered the page twice. Each test drives the SUCCESS path
// (asserting the success result so an unreached success can't pass vacuously)
// and asserts revalidatePath was never called.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const revalidatePath = vi.hoisted(() => vi.fn())
const requireAdminSectionEdit = vi.hoisted(() => vi.fn())
const requireSectionEdit = vi.hoisted(() => vi.fn())
const rateGate = vi.hoisted(() => vi.fn())
const getAdminAccess = vi.hoisted(() => vi.fn())
const sendEmail = vi.hoisted(() => vi.fn())
const resolveDispatch = vi.hoisted(() => vi.fn())
const getNotificationMeta = vi.hoisted(() => vi.fn())
const state = vi.hoisted(() => ({ results: {} as Record<string, unknown> }))

// Chainable, awaitable query stub: every method returns the chain; awaiting (or
// .maybeSingle()) resolves to state.results["<table>.<op>"] (op = first verb).
function chain(key: string): any {
  const resolve = () => state.results[key] ?? { data: null, error: null }
  const c: any = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') return (res: any, rej: any) => Promise.resolve(resolve()).then(res, rej)
      return () => c
    },
  })
  return c
}
const client = {
  from: (table: string) => ({
    select: () => chain(`${table}.select`),
    update: () => chain(`${table}.update`),
    insert: () => chain(`${table}.insert`),
    delete: () => chain(`${table}.delete`),
  }),
  rpc: () => chain('rpc'),
}

vi.mock('next/cache', () => ({ revalidatePath }))
vi.mock('next/server', () => ({ after: (fn: () => void) => fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit, requireSectionEdit }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: rateGate }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => client }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true, createAdminClient: () => client }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'audit.action' }) }),
}))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail }))
vi.mock('@/lib/website-leads/render-proposal', () => ({
  renderProposalPdfBuffer: vi.fn().mockResolvedValue(Buffer.from('pdf')),
}))
vi.mock('@/lib/website-leads/applicant-comms', () => ({ notifyApplicantOnStatusChange: vi.fn() }))
vi.mock('@/lib/website-leads/undo', () => ({
  decideUndo: () => ({ ok: true, from: 'contacted', to: 'new' }),
  decideRewind: () => ({ ok: true, to: 'new' }),
}))

import {
  updateInquiryStatus, updateApplicationStatus, revertLastStatusChange, rewindStatus,
  assignLead, emailProposal, updateLeadDetails, deleteLead, restoreLead, purgeLead,
} from './actions'

const adminAccess = { userId: 'admin-1', isSuperAdmin: true, isDepartmentManager: false }
const history = [{ actor: 'admin-1', from: 'new', to: 'contacted', at: '2026-01-01T00:00:00Z' }]

beforeEach(() => {
  vi.clearAllMocks()
  state.results = {}
  requireAdminSectionEdit.mockResolvedValue({ ok: true, access: adminAccess })
  requireSectionEdit.mockResolvedValue({ ok: true, access: adminAccess })
  rateGate.mockResolvedValue({ allowed: true })
  getAdminAccess.mockResolvedValue(adminAccess)
  resolveDispatch.mockResolvedValue({ mode: 'registry', recipientIds: [] })
  getNotificationMeta.mockResolvedValue({ channels: [] })
  sendEmail.mockResolvedValue({ ok: true })
  process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
  process.env.RESEND_API_KEY = 're_test'
})

describe('website-leads actions never revalidatePath (callers router.refresh())', () => {
  it('updateInquiryStatus', async () => {
    state.results['website_inquiries.select'] = { data: { meta: {}, assigned_to: 'admin-1' }, error: null }
    state.results['website_inquiries.update'] = { data: [{ id: 'l1' }], error: null }
    expect(await updateInquiryStatus('l1', 'new', 'contacted')).toEqual({ ok: true, claimed: false })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('updateApplicationStatus', async () => {
    state.results['website_applications.select'] = { data: { meta: {}, assigned_to: 'admin-1' }, error: null }
    state.results['website_applications.update'] = { data: [{ id: 'l1' }], error: null }
    expect(await updateApplicationStatus('l1', 'new', 'screening')).toEqual({ ok: true, claimed: false })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('revertLastStatusChange', async () => {
    state.results['website_inquiries.select'] = {
      data: { status: 'contacted', assigned_to: null, meta: { status_history: history } }, error: null,
    }
    state.results['website_inquiries.update'] = { data: [{ id: 'l1' }], error: null }
    expect(await revertLastStatusChange('website_inquiries', 'l1')).toEqual({ ok: true })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('rewindStatus', async () => {
    state.results['website_inquiries.select'] = {
      data: { status: 'contacted', meta: { status_history: history } }, error: null,
    }
    state.results['website_inquiries.update'] = { data: [{ id: 'l1' }], error: null }
    expect(await rewindStatus('website_inquiries', 'l1', 'new')).toEqual({ ok: true })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('assignLead', async () => {
    state.results['website_inquiries.select'] = { data: { assigned_to: null }, error: null }
    state.results['website_inquiries.update'] = { data: [{ id: 'l1' }], error: null }
    expect(await assignLead('website_inquiries', 'l1', null)).toEqual({ ok: true })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('emailProposal', async () => {
    // The reply-to inbox and the business mobile are env (proposal-contact.ts); synthetic values.
    vi.stubEnv('PROPOSAL_REPLY_TO', 'proposals+synthetic@example.test')
    vi.stubEnv('PROPOSAL_CONTACT_MOBILE', '+63 900 000 0001')
    state.results['website_inquiries.select'] = {
      data: { company: 'Acme', contact_person: 'Jo', email: 'jo@acme.test', num_guards: 2, site_details: null, meta: {} },
      error: null,
    }
    state.results['website_inquiries.update'] = { data: null, error: null }
    const r = await emailProposal('l1', { rate: null, guards: null })
    expect(r.ok).toBe(true)
    expect(revalidatePath).not.toHaveBeenCalled()
    vi.unstubAllEnvs()
  })

  it('updateLeadDetails', async () => {
    state.results['website_inquiries.update'] = { data: [{ id: 'l1' }], error: null }
    expect(await updateLeadDetails('website_inquiries', 'l1', { company: 'Acme' })).toEqual({ ok: true })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('deleteLead', async () => {
    state.results['website_inquiries.select'] = { data: { id: 'l1', company: 'Acme', status: 'new' }, error: null }
    state.results['website_leads_trash.insert'] = { data: { id: 't1' }, error: null }
    state.results['website_inquiries.delete'] = { data: null, error: null }
    expect(await deleteLead('website_inquiries', 'l1')).toEqual({ ok: true, trashId: 't1' })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('restoreLead', async () => {
    state.results['rpc'] = { data: [{ source_table: 'website_inquiries', lead_id: 'l1', label: 'Acme' }], error: null }
    expect(await restoreLead('t1')).toEqual({ ok: true })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('purgeLead', async () => {
    state.results['website_leads_trash.select'] = {
      data: { id: 't1', source_table: 'website_inquiries', lead_id: 'l1', label: 'Acme', status: 'new' }, error: null,
    }
    state.results['website_leads_trash.delete'] = { data: null, error: null }
    expect(await purgeLead('t1')).toEqual({ ok: true })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})
