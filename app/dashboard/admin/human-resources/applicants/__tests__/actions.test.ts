/**
 * Who may call HR's applicant actions. A server action is its own endpoint, so the page's gate protects nothing here.
 * The real section predicates run; only the access snapshot, the database client and the side effects are replaced.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdminAccess } from '@/lib/admin-rbac/access'

const state = vi.hoisted(() => ({ access: null as unknown }))

const rpc = vi.hoisted(() => vi.fn())
const from = vi.hoisted(() => vi.fn())
const redirect = vi.hoisted(() =>
  vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`)
  }),
)

vi.mock('next/navigation', () => ({ redirect, unstable_rethrow: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: async () => state.access,
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc, from }) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: vi.fn() }))
vi.mock('@/lib/audit-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/audit-log')>()),
  logAuditEvent: vi.fn(async () => {}),
}))

import * as actions from '../actions'
import { PROFILE_READ_RETRY } from '@/lib/admin-rbac/require'

const ID = '11111111-1111-4111-8111-111111111111'

/** An admin of one classification; `restricted` names what that class is barred from in Human Resources. */
function admin(restricted: 'read' | 'write' | null, over: Partial<AdminAccess> = {}): AdminAccess {
  return {
    userId: ID,
    roles: ['admin'],
    isSuperAdmin: false,
    isDepartmentManager: false,
    isAdmin: true,
    isActive: true,
    classifications: ['accounting'] as AdminAccess['classifications'],
    managerClassifications: [],
    restrictions: new Set(restricted ? [`accounting:human-resources:${restricted}`] : []),
    ...over,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  rpc.mockResolvedValue({ data: { result: 'ok', day: '2026-12-31', version: 'v1' }, error: null, status: 200 })
})

describe('applicant actions', () => {
  // Failure: a view-only HR admin changes the line (or reads the room code) by calling the action directly.
  it('refuses every write action to a view-only admin, before the database', async () => {
    state.access = admin('write')
    const writes = {
      addApplicant: () =>
        actions.addApplicant({
          requestId: ID,
          existingId: null,
          firstName: 'Sample',
          lastName: 'Person',
          cell: '',
          position: 'security_guard',
          adult: true,
          consent: true,
        }),
      callNextApplicant: () => actions.callNextApplicant(3),
      callApplicant: () => actions.callApplicant(ID, 1, 3),
      moveApplicantInLine: () => actions.moveApplicantInLine(ID, 1, 'done'),
      setApplicantStage: () =>
        actions.setApplicantStage({ applicantId: ID, rev: 1, to: 'passed', reason: null, lacking: [], detachmentId: null }),
      saveApplicantInterview: () =>
        actions.saveApplicantInterview({
          visitId: ID,
          rev: 0,
          training: '',
          topSubjects: [],
          impression: '',
          recommendation: null,
          uniformComplete: null,
        }),
      updateApplicantDetails: () =>
        actions.updateApplicantDetails({ applicantId: ID, rev: 1, firstName: 'Sample', lastName: 'Person', cell: '', position: 'office' }),
      readLineSettings: () => actions.readLineSettings(),
      saveLineSettings: () => actions.saveLineSettings({ rev: 1, tableCount: 9, newScreenKey: false, newCode: false }),
    }
    for (const [name, call] of Object.entries(writes)) {
      expect(await call(), name).toEqual({ error: expect.any(String) })
    }
    expect(rpc).not.toHaveBeenCalled()
    // every exported action is in the list above or is one of the three reads
    expect(Object.keys(actions).sort()).toEqual(
      [...Object.keys(writes), 'loadApplicantFile', 'readLineVersion', 'searchApplicants'].sort(),
    )
  })

  // Failure: a class barred from reading Human Resources gets a person's file or the line by calling the action.
  it('gives nothing to someone barred from reading', async () => {
    state.access = admin('read')
    for (const result of [await actions.loadApplicantFile(ID), await actions.readLineVersion()]) {
      expect(result).toEqual({ error: expect.any(String) })
    }
    expect(rpc).not.toHaveBeenCalled()
    expect(from).not.toHaveBeenCalled()

    // the control: a view-only admin does read
    state.access = admin('write')
    expect(await actions.readLineVersion()).toEqual({ ok: true, data: { day: '2026-12-31', version: 'v1' } })
  })

  // Failure: one failed profile read during the 15-second check redirects the interviewer away from unsaved notes.
  it('answers a failed profile read in readLineVersion with an error, without redirecting', async () => {
    state.access = admin(null, { roles: [], isAdmin: false, isActive: false, profileReadFailed: true, classifications: [] })
    await expect(actions.readLineVersion()).resolves.toEqual({ error: PROFILE_READ_RETRY.error })
    expect(redirect).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })
})
