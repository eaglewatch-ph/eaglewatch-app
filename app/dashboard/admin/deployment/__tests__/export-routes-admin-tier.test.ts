import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// Route handlers skip the segment layout. requireAdminSection admits a profile with admin_classifications but no admin
// role, and these exports read through the service-role client (RLS bypass) via their loaders, so each must also
// require the admin tier — and answer before any client (session or service-role) is constructed.
const h = vi.hoisted(() => ({
  createAdmin: vi.fn(),
  createSession: vi.fn(),
  requireAdminSection: vi.fn(),
  redirect: vi.fn(),
  // When set, the overdue export reads these instead of the real loaders (the search test below); unset = the real loaders, which stop at the gate.
  fake: null as null | { overdue: unknown[]; chase: { guards: unknown[]; rows: unknown[]; noAccountTotal: number } },
}))

vi.mock('next/navigation', () => ({ redirect: h.redirect }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: h.requireAdminSection }))
vi.mock('@/lib/accessibility/loader', async (orig) => {
  const actual = await orig<typeof import('@/lib/accessibility/loader')>()
  return { ...actual, loadOverdueRows: () => (h.fake ? Promise.resolve(h.fake.overdue) : actual.loadOverdueRows()) }
})
vi.mock('@/lib/accessibility/chase-loader', async (orig) => {
  const actual = await orig<typeof import('@/lib/accessibility/chase-loader')>()
  return { ...actual, loadChaseGuards: () => (h.fake ? Promise.resolve(h.fake.chase) : actual.loadChaseGuards()) }
})
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => {
    h.createAdmin()
    throw new Error('stop: past the gate')
  },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    h.createSession()
    throw new Error('stop: past the gate')
  },
}))

import { GET as overdue } from '../accessibility/overdue-export/route'
import { GET as travelAddress } from '../accessibility/travel-address-export/route'
import { GET as submissions } from '../accessibility/submissions-export/route'
import { GET as arrivalSoundoffs } from '../arrival-soundoffs/export/route'

const ROUTES = { overdue, travelAddress, arrivalSoundoffs, submissions } as const
const req = () => new NextRequest('http://localhost/export')

beforeEach(() => {
  vi.clearAllMocks()
  h.redirect.mockImplementation((to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`)
  })
})

describe.each(Object.entries(ROUTES))('%s export route', (_name, GET) => {
  it('redirects a classified non-admin to /dashboard before any client is constructed', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: false })
    await expect((GET as (r: NextRequest) => Promise<Response>)(req())).rejects.toThrow('NEXT_REDIRECT:/dashboard')
    expect(h.createAdmin).not.toHaveBeenCalled()
    expect(h.createSession).not.toHaveBeenCalled()
  })

  it('CONTROL — an admin gets past the gate and reaches the loader', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: true })
    // arrival-soundoffs answers an empty CSV while its kill switch is dark, so accept a response as well as a stop
    const outcome = await (GET as (r: NextRequest) => Promise<Response>)(req()).then(() => 'responded', (e: Error) => e.message)
    expect(outcome).not.toContain('NEXT_REDIRECT')
    expect(h.requireAdminSection).toHaveBeenCalledWith('deployment')
    expect(h.redirect).not.toHaveBeenCalled()
  })
})

describe('overdue export ?q=', () => {
  const guard = (employeeId: string, guardName: string, guardCode: string) => ({
    employeeId, guardName, guardCode, detachmentId: null, detachmentName: null, bucket: 'no_account', reason: 'no_profile',
    accountIds: [], lastConfirmedAt: null, daysOverdue: null,
  })

  it('exports only the guards matching the search, as the table shows', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: true })
    h.fake = { overdue: [], chase: { guards: [guard('e1', 'Ana Cruz', 'G-001'), guard('e2', 'Bea Ramos', 'G-002')], rows: [], noAccountTotal: 2 } }
    try {
      const res = await overdue(new NextRequest('http://localhost/export?tab=overdue&q=%20g-002%20'))
      const csv = await res.text()
      expect(csv).toContain('Bea Ramos')
      expect(csv).not.toContain('Ana Cruz')
    } finally {
      h.fake = null
    }
  })
})

// Failure caught (R1-F2): the page said "Couldn't check" when the reminder read failed, but the CSV of the same rows left "Last reminded" blank, as if never reminded.
describe('overdue export when the reminder read failed', () => {
  const row = (reminderCheckFailed: boolean) => ({
    id: 'a1', email: 'g1@example.test', accountIds: ['a1'], accountEmails: ['g1@example.test'], guardName: 'Test Guard', guardCode: 'G-001',
    detachmentId: null, detachmentName: null, lastSubmittedAt: '2026-10-01T00:00:00Z', daysOverdue: 40, lastNudgedAt: null, emailFailed: false,
    reminderCheckFailed, status: 'overdue', lastSeenAt: null, lastSignInAt: null, lastSignInUnknown: false, employeeId: null,
  })

  it.each([[true, true], [false, false]])('reminderCheckFailed=%s prints "Couldn\'t check": %s', async (failed, expected) => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: true })
    h.fake = { overdue: [row(failed)], chase: { guards: [], rows: [], noAccountTotal: 0 } }
    try {
      const csv = await (await overdue(new NextRequest('http://localhost/export?tab=overdue'))).text()
      expect(csv).toContain('Last reminded')
      expect(csv.includes("Couldn't check")).toBe(expected)
    } finally {
      h.fake = null
    }
  })
})
