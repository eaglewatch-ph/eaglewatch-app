// lib/ddo/email-send.test.ts
// emailOneDdo / sendTestDdo return the render failure to the UI: it must be a fixed sentence, never the
// exception's own text (the raw error stays in the server log).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const renderDdoPdf = vi.hoisted(() => vi.fn())
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}), AUDIT_ACTIONS: { ddo: {} } }))
vi.mock('@/lib/ddo/pdf/load', () => ({ loadDdoRecsByIds: vi.fn(async () => []) }))
vi.mock('@/lib/ddo/print-groups', () => ({ recsToDdoPrintGroups: vi.fn(() => []) }))
vi.mock('@/lib/ddo/settings', () => ({ getDdoSignatoryVisibility: vi.fn(async () => ({})) }))
vi.mock('@/lib/ddo/pdf/render', () => ({ renderDdoPdf }))
vi.mock('@/lib/ddo/dashboard-data', () => ({ loadDdoDashboard: vi.fn(async () => ({ rows: [] })) }))
vi.mock('@/lib/ddo/sample', () => ({ buildSampleDdoPrintGroup: vi.fn(() => ({})) }))
vi.mock('@/lib/ddo/snapshot', () => ({ buildDdoSnapshot: vi.fn(() => ({})) }))

import { emailOneDdo, sendTestDdo, type DdoToEmail } from './email-send'

const ddo: DdoToEmail = {
  ddoId: 'ddo1', detachmentId: 'd1', detachmentName: 'Test Detachment', periodLabel: 'Nov 2026', ddoNo: 'DDO-1',
  email: 'ops@example.test', detachmentPaused: false, clientPaused: false,
}
const supabase = { from: () => ({ select: () => ({ in: async () => ({ data: [], error: null }) }) }) } as never
const FALLBACK = 'Could not render the PDF. Please try again.'

beforeEach(() => {
  vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
  vi.stubEnv('RESEND_API_KEY', 're_test_key')
  renderDdoPdf.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('DDO email — render failure text', () => {
  it('emailOneDdo: a raw render/DB exception becomes the fixed fallback and is logged', async () => {
    const raw = new Error('duplicate key value violates unique constraint "x" — relation "detachment_ddos"')
    renderDdoPdf.mockRejectedValue(raw)
    const r = await emailOneDdo(supabase, ddo, 'u1')
    expect(r).toMatchObject({ status: 'failed', detachmentId: 'd1', ddoId: 'ddo1', error: FALLBACK })
    expect(console.error).toHaveBeenCalledWith('[ddo-email] pdf render failed', { detachmentId: 'd1', error: raw })
  })

  it('sendTestDdo: a raw render exception becomes the fixed fallback and is logged', async () => {
    const raw = new Error('Cannot read properties of undefined (reading "map")')
    renderDdoPdf.mockRejectedValue(raw)
    expect(await sendTestDdo(supabase, 'qa@example.test')).toEqual({ status: 'failed', error: FALLBACK })
    expect(console.error).toHaveBeenCalledWith('[ddo-email] test pdf render failed', { error: raw })
  })
})
