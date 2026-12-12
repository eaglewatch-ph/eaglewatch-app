import { describe, it, expect, vi, beforeEach } from 'vitest'

// #2672. Failure caught: a supervisor with an active DAR covering window whose direct-assignment read failed was told to retry
// (or refused) before the coverage check, which holds independently of that read, could admit the filing.

const { requireSupervisorOrAdmin, requireSectionEdit, hasSupervisorCoverage } = vi.hoisted(() => ({
  requireSupervisorOrAdmin: vi.fn(),
  requireSectionEdit: vi.fn(),
  hasSupervisorCoverage: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/server', () => ({ after: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit }))
vi.mock('@/lib/dar-scope', () => ({ hasSupervisorCoverage }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'limited' }) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: {} }))
vi.mock('@/lib/post-inspections/process-findings', () => ({ processSubmissionFindings: vi.fn() }))

import { createClient } from '@/lib/supabase/server'
import { submitInspection, type SubmitInspectionInput } from '../actions'

const input: SubmitInspectionInput = {
  detachmentId: 'det-1', postId: 'p1', shift: 'DS', templateVersionId: 'v1', answers: {},
  guardId: null, guardNameManual: null, darEntryId: null, latitude: null, longitude: null, accuracyM: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  requireSectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: false } })
  requireSupervisorOrAdmin.mockResolvedValue({ isAdmin: false, userId: 'u1', roles: ['supervisor'], employeeId: 'emp-1', detachmentIds: [], readFailed: true })
})

describe('submitInspection: direct-assignment read failure', () => {
  it('a covering supervisor passes the access check (reaches the GPS rule)', async () => {
    hasSupervisorCoverage.mockResolvedValue(true)
    expect(await submitInspection(input)).toEqual({ error: 'GPS location is required.' })
  })
  it('no coverage and a failed read gets the retry; no coverage and a successful read still denies', async () => {
    hasSupervisorCoverage.mockResolvedValue(false)
    expect(await submitInspection(input)).toEqual({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })
    requireSupervisorOrAdmin.mockResolvedValue({ isAdmin: false, userId: 'u1', roles: ['supervisor'], detachmentIds: [] })
    expect(await submitInspection(input)).toEqual({ error: "You don't have access to this detachment." })
  })
  // Failure caught: a covering supervisor whose employee-link read failed (employeeId null) was admitted by the independent coverage
  // lookup and the inspection was stored with an empty submitted_by_employee_id. Admins carry a null employeeId legitimately.
  it('a covered non-admin whose employee link failed to read gets the retry and nothing is stored; an admin does not', async () => {
    hasSupervisorCoverage.mockResolvedValue(true)
    requireSupervisorOrAdmin.mockResolvedValue({ isAdmin: false, userId: 'u1', roles: ['supervisor'], employeeId: null, detachmentIds: [], readFailed: true })
    expect(await submitInspection(input)).toEqual({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })
    expect(createClient).not.toHaveBeenCalled()
    requireSupervisorOrAdmin.mockResolvedValue({ isAdmin: true, userId: 'u1', roles: ['admin'], employeeId: null, detachmentIds: [], readFailed: true })
    expect(await submitInspection(input)).toEqual({ error: 'GPS location is required.' })
  })
  // #2894. Failure caught: a transient error in the coverage lookup (isCoveringSupervisor throws) reached the outer catch and the
  // supervisor saw the raw exception text ("dar-scope: coverage lookup failed: ...") instead of a retryable answer.
  it("a throwing coverage lookup gets the retry, not the raw exception message, and nothing is stored", async () => {
    hasSupervisorCoverage.mockRejectedValue(new Error("dar-scope: coverage lookup failed: boom"))
    requireSupervisorOrAdmin.mockResolvedValue({ isAdmin: false, userId: "u1", roles: ["supervisor"], employeeId: "emp-1", detachmentIds: [] })
    expect(await submitInspection(input)).toEqual({ error: "Could not verify your access right now. Please try again.", retryAfter: 30 })
    expect(createClient).not.toHaveBeenCalled()
  })
  // Failure caught: the coverage lookup runs requireSupervisorOrAdmin, which redirects to /login when the session ends mid-request;
  // the retry catch swallowed that NEXT_REDIRECT, so the supervisor saw "try again" instead of being sent to sign in.
  it('a redirect thrown by the coverage lookup is rethrown, not turned into the retry', async () => {
    const redirectErr = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    hasSupervisorCoverage.mockRejectedValue(redirectErr)
    requireSupervisorOrAdmin.mockResolvedValue({ isAdmin: false, userId: 'u1', roles: ['supervisor'], employeeId: 'emp-1', detachmentIds: [] })
    await expect(submitInspection(input)).rejects.toBe(redirectErr)
    expect(createClient).not.toHaveBeenCalled()
  })
})
