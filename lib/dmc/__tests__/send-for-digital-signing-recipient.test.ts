import { describe, it, expect, vi, beforeEach } from 'vitest'

// sendForDigitalSigning reads the client's portal email BEFORE it calls dmc_issue_sign_token, which re-validates and returns the address under its
// lock. A contact edited while the send queued must not get the link: the email goes to the address the database returned (#3032, PR #3147 R4-B1).
const BOUNDS = { period_start: '2026-09-01', period_end: '2026-09-15' }
const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  sendEmail: vi.fn(async () => ({ ok: true })),
  docReads: vi.fn(),
  canViewParent: true,
}))
// One builder for both clients. Only the server's answers the portal address; the login has no grant on it, so asking is an error.
const fakeFrom = vi.hoisted(() => (byServer: boolean, docReads: () => void) => (table: string) => {
  let columns = ''
  const q: any = {
    select: (cols: string) => { columns = cols; return q },
    eq: () => q,
    is: () => q,
    maybeSingle: async () => {
      if (!byServer && columns.includes('dmc_portal_email')) return { data: null, error: { message: 'permission denied' } }
      return { data: { name: 'C', signature_mode: 'digital', ...(byServer ? { dmc_portal_email: 'old-address@client.invalid' } : {}) } }
    },
    // the send reads no document itself: the label dates come from the issuing function
    then: (res: (v: unknown) => unknown) => { if (table === 'dmc_documents') docReads(); return res({ data: null, error: null }) },
  }
  return q
})

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: fakeFrom(false, h.docReads) }) }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true, createAdminClient: () => ({ rpc: h.rpc, from: fakeFrom(true, h.docReads) }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: async () => ({ ok: true, access: { userId: 'u1', isAdmin: true } }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(), canViewSection: (_a: unknown, key: string) => (key === 'manhour' ? h.canViewParent : true) }))
vi.mock('@/lib/dtr-scope', () => ({ periodLockState: vi.fn(), periodLockMessage: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: async () => {} }))
vi.mock('@/lib/dmc/render', () => ({ buildDmcProps: vi.fn(), renderDmcBuffer: vi.fn(), renderBundleBuffer: vi.fn() }))
vi.mock('@/lib/dmc/line-items', () => ({ toLineItems: vi.fn() }))
vi.mock('@/lib/dmc/snapshot', () => ({ toDmcSnapshot: vi.fn(), propsForStoredDoc: vi.fn() }))
vi.mock('@/lib/dmc/supplement', () => ({ refreshBeyondSupplement: vi.fn() }))
vi.mock('@/lib/dmc/drift-check', () => ({ runDmcDriftCheck: vi.fn() }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: h.sendEmail }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { sendForDigitalSigning } from '@/app/dashboard/admin/manhour/dmc/actions'

beforeEach(() => {
  vi.clearAllMocks()
  h.canViewParent = true
})

describe('sendForDigitalSigning — the section view right', () => {
  // Failure caught (#3175 R2-F1): an editor restricted on the parent 'manhour' section (not on 'manhour-dmc') passes the edit gate, then the
  // service-role dmc_issue_sign_token revokes the live signing links, mints a new one and emails the client; RLS cannot stop a service-role call.
  it('refuses an editor barred from the parent Manhour section before the function is called or any email is sent', async () => {
    h.canViewParent = false
    const r = await sendForDigitalSigning({ clientId: 'c1', periodCode: '2026-09B' })
    expect(r).toEqual({ ok: false, error: 'Your classification has no access to the DMC section' })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
})

describe('sendForDigitalSigning — recipient', () => {
  it('emails the address the issuing function returned, not the one read before the call', async () => {
    h.rpc.mockResolvedValue({
      data: [{ token: 'tok123', expires_at: '2099-01-01T00:00:00Z', recipient_email: 'new-address@client.invalid', ...BOUNDS }],
      error: null,
    })
    const r = await sendForDigitalSigning({ clientId: 'c1', periodCode: '2026-09B' })
    expect(r.ok).toBe(true)
    expect(h.sendEmail).toHaveBeenCalledTimes(1)
    expect(h.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'new-address@client.invalid' }))
  })

  // Failure caught (#3183): a period code carrying markup (or any text outside the DMC period-code shape) reaches the client's email beside a
  // real signing link, so a DMC editor posting a crafted periodCode sends a company-branded email with chosen text. It is refused before the
  // function is called, and nothing is emailed.
  it.each(['<b>x</b>', 'free text here', '', 'a'.repeat(41), 42 as unknown as string])('refuses the crafted period code %j before calling the function', async (code) => {
    const r = await sendForDigitalSigning({ clientId: 'c1', periodCode: code })
    expect(r).toEqual({ ok: false, error: 'This period code cannot be sent for signing.' })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  // Failure caught (#3183, PR #3294 R2-B1): a DMC editor stores a shape-valid but invented period_code on an unsigned document ("PAYMENT-OVERDUE") and the
  // client gets that text in the email subject and body beside a real signing link. The email names the period by its payroll-period dates instead.
  it('names the period by the dates of its live documents in the email subject and body, never by the stored code', async () => {
    h.rpc.mockResolvedValue({ data: [{ token: 'tok123', expires_at: '2099-01-01T00:00:00Z', recipient_email: 'a@client.invalid', ...BOUNDS }], error: null })
    const r = await sendForDigitalSigning({ clientId: 'c1', periodCode: 'PAYMENT-OVERDUE' })
    expect(r.ok).toBe(true)
    const mail = (h.sendEmail.mock.calls[0] as unknown as [{ subject: string; html: string }])[0]
    expect(mail.subject).toContain('Sep 1, 2026 – Sep 15, 2026')
    expect(mail.html).toContain('Sep 1, 2026 – Sep 15, 2026')
    expect(mail.subject + mail.html).not.toContain('PAYMENT-OVERDUE')
  })

  // Failure caught (PR #3294 R3-B2/B3): the label was built from a separate read (capped at 1,000 rows, taken before the link was issued), so it could name
  // a period that no longer matched the documents the link covered. The function returns the bounds from its own locked transaction; the send reads no document.
  it('uses the bounds the issuing function returned and reads no document itself', async () => {
    h.rpc.mockResolvedValue({
      data: [{ token: 'tok123', expires_at: '2099-01-01T00:00:00Z', recipient_email: 'a@client.invalid', period_start: '2026-09-08', period_end: '2026-09-30' }],
      error: null,
    })
    await sendForDigitalSigning({ clientId: 'c1', periodCode: '2026-09B' })
    const mail = (h.sendEmail.mock.calls[0] as unknown as [{ subject: string }])[0]
    expect(mail.subject).toContain('Sep 8, 2026 – Sep 30, 2026')
    expect(h.docReads).not.toHaveBeenCalled()
  })

  it.each([{ period_start: null, period_end: '2026-09-15' }, { period_start: '2026-09-01', period_end: undefined }, {}])(
    'refuses with the generic text and sends nothing when the function returned no period bounds (%j), never falling back to the stored code',
    async (bounds) => {
      h.rpc.mockResolvedValue({ data: [{ token: 'tok123', expires_at: '2099-01-01T00:00:00Z', recipient_email: 'a@client.invalid', ...bounds }], error: null })
      const r = await sendForDigitalSigning({ clientId: 'c1', periodCode: 'PAYMENT-OVERDUE' })
      expect(r).toEqual({ ok: false, error: 'The signing link could not be created. Please try again.' })
      expect(h.sendEmail).not.toHaveBeenCalled()
    },
  )

  // Failure caught (PR #3294 R3-B1): an editor changes an unsigned document's period_end to a date outside its payroll calendar; the function refuses (22023),
  // and userFacingDbError would redact that to "try again", leaving the editor with no idea why.
  it('shows the payroll-calendar mismatch refusal instead of the generic retry text', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '22023', message: 'A DMC for this period does not match the payroll calendar.' } })
    const r = await sendForDigitalSigning({ clientId: 'c1', periodCode: '2026-09B' })
    expect(r).toEqual({ ok: false, error: 'A DMC for this period does not match the payroll calendar.' })
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  // Failure caught (#3183): the refusal for a period with no unsigned live DMC (for instance voided or signed while the page was open) shows the generic
  // "try again" text, so the editor retries a send that can never work.
  it('shows the nothing-left-to-sign refusal instead of the generic retry text', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '22023', message: 'Nothing left to sign for this client and period.' } })
    const r = await sendForDigitalSigning({ clientId: 'c1', periodCode: '2026-09B' })
    expect(r).toEqual({ ok: false, error: 'Nothing left to sign for this client and period.' })
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
})
