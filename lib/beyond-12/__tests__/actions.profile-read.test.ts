import { beforeEach, describe, expect, it, vi } from 'vitest'

// R2-F1: the two gates (requireSupervisorOrAdmin, requireSectionEdit) read the SAME profiles row through getMyProfileRead. When that
// read fails, the role gate would throw a plain "Forbidden" (non-transient for the offline replay) before the section gate's retryAfter
// could be reached. These tests fail the shared read at the supabase level and run the REAL gates, so only the action's order decides.

vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }))

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  profileResult: { current: { data: null, error: { code: '08006', message: 'connection lost' } } as { data: unknown; error: unknown } },
  existing: { current: null as Record<string, unknown> | null },
  // R3-F1: profiles reads answered first (one per read, in order) before profileResult takes over; reads: how many profiles reads happened
  profileQueue: { current: [] as Array<{ data: unknown; error: unknown }> },
  profileReads: { current: 0 },
}))

function chain(result: () => unknown) {
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'or', 'in', 'limit', 'order']) q[m] = () => q
  q.maybeSingle = async () => result()
  q.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result()).then(res, rej)
  return q
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: { id: 'user-1' } } }),
      getClaims: async () => ({ data: { claims: { sub: 'user-1', email: 'u@example.test' } } }),
    },
    rpc: mocks.rpc,
    from: (table: string) =>
      chain(() => {
        if (table !== 'profiles') return { data: mocks.existing.current, error: null }
        mocks.profileReads.current += 1
        return mocks.profileQueue.current.shift() ?? mocks.profileResult.current
      }),
  }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'Too many reports. Try again later.', retryAfter: 30 }),
}))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;push;${url};307;` })
  },
}))

import { makeFormDataRedirectHandler } from '@/lib/offline/handlers/form-data-redirect'
import { fileBeyond12, updateBeyond12 } from '../actions'

const DET = '11111111-1111-4111-8111-111111111111'
const GUARD = '22222222-2222-4222-8222-222222222222'
const REPORT = '44444444-4444-4444-8444-444444444444'
const SUBMISSION = '55555555-5555-4555-8555-555555555555'
const VERSION = '2026-11-15T01:02:03.123456+00:00'
const RETRY_WORDS = 'Could not verify your access right now. Please try again.'

function form(values: Record<string, string> = {}): FormData {
  const fd = new FormData()
  const all: Record<string, string> = {
    detachment_id: DET, stage: 'initial', client_submission_id: SUBMISSION,
    report_type: 'beyond_12_hours', incident_date: '2026-11-14', guard_id: GUARD, shift: 'night',
    ...values,
  }
  for (const [k, v] of Object.entries(all)) fd.set(k, v)
  return fd
}
function editForm(): FormData {
  const fd = form({ id: REPORT, expected_updated_at: VERSION })
  fd.delete('stage')
  return fd
}
const item = (fd: FormData) =>
  ({ clientSubmissionId: SUBMISSION, doneUrls: [], pendingPhotos: [], payload: [...fd.entries()].filter(([, v]) => typeof v === 'string') }) as never

beforeEach(() => {
  vi.clearAllMocks()
  mocks.profileResult.current = { data: null, error: { code: '08006', message: 'connection lost' } }
  mocks.profileQueue.current = []
  mocks.profileReads.current = 0
  mocks.rpc.mockResolvedValue({ data: { status: 'created', id: REPORT, stage: 'initial' }, error: null })
})

describe('a failed shared profile read (R2-F1)', () => {
  it('fileBeyond12 answers with the retry words and retryAfter instead of throwing Forbidden, and writes nothing', async () => {
    expect(await fileBeyond12({}, form())).toEqual({ error: RETRY_WORDS, retryAfter: 30 })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('updateBeyond12 answers with the retry words and retryAfter instead of throwing Forbidden, and writes nothing', async () => {
    expect(await updateBeyond12({}, editForm())).toEqual({ error: RETRY_WORDS, retryAfter: 30 })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a queued report (file and edit) stays queued on replay', async () => {
    const handler = makeFormDataRedirectHandler((fd) => (fd.get('id') ? updateBeyond12 : fileBeyond12)({}, fd))
    expect(await handler(item(form()), {})).toMatchObject({ ok: false, transient: true, error: RETRY_WORDS })
    expect(await handler(item(editForm()), {})).toMatchObject({ ok: false, transient: true, error: RETRY_WORDS })
  })

  it('a successful read of a non-supervisor is still refused by throwing (the role gate keeps its meaning)', async () => {
    mocks.profileResult.current = {
      data: { id: 'user-1', full_name: 'G', email: 'g@example.test', roles: ['guard'], admin_classifications: [], manager_classifications: [], status: 'active' },
      error: null,
    }
    await expect(fileBeyond12({}, form())).rejects.toThrow('Forbidden')
  })
})

// R3-F1: inside a server action React's cache() does not memoize, so the gates each make their OWN profiles read. A failure of only a
// LATER read must still be retryable: the role is decided from the action's first read, and the later gates answer retryAfter.
describe('only a later profile read fails (R3-F1)', () => {
  const SUPERVISOR = {
    data: { id: 'user-1', full_name: 'S', email: 's@example.test', roles: ['supervisor'], admin_classifications: [], manager_classifications: [], status: 'active' },
    error: null,
  }
  const FAILED = { data: null, error: { code: '08006', message: 'connection lost' } }

  it('read 1 succeeds, read 2 (the role gate) fails: retryAfter, nothing written, never Forbidden', async () => {
    mocks.profileQueue.current = [SUPERVISOR, FAILED]
    expect(await fileBeyond12({}, form())).toEqual({ error: RETRY_WORDS, retryAfter: 30 })
    expect(mocks.rpc).not.toHaveBeenCalled()
    mocks.profileQueue.current = [SUPERVISOR, FAILED]
    expect(await updateBeyond12({}, editForm())).toEqual({ error: RETRY_WORDS, retryAfter: 30 })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('reads 1 and 2 succeed, read 3 (the section gate) fails: retryAfter, nothing written', async () => {
    mocks.profileQueue.current = [SUPERVISOR, SUPERVISOR, FAILED]
    expect(await fileBeyond12({}, form())).toEqual({ error: RETRY_WORDS, retryAfter: 30 })
    mocks.profileQueue.current = [SUPERVISOR, SUPERVISOR, FAILED]
    expect(await updateBeyond12({}, editForm())).toEqual({ error: RETRY_WORDS, retryAfter: 30 })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('replay keeps the queued report queued when only read 2 or read 3 fails', async () => {
    const handler = makeFormDataRedirectHandler((fd) => (fd.get('id') ? updateBeyond12 : fileBeyond12)({}, fd))
    for (const queue of [[SUPERVISOR, FAILED], [SUPERVISOR, SUPERVISOR, FAILED]]) {
      mocks.profileQueue.current = [...queue]
      expect(await handler(item(form()), {})).toMatchObject({ ok: false, transient: true, error: RETRY_WORDS })
      mocks.profileQueue.current = [...queue]
      expect(await handler(item(editForm()), {})).toMatchObject({ ok: false, transient: true, error: RETRY_WORDS })
    }
  })

  it('all reads succeed for a supervisor: the report is filed (three reads, no extra)', async () => {
    mocks.profileResult.current = SUPERVISOR
    mocks.rpc.mockResolvedValue({ data: { status: 'duplicate', duplicate_id: REPORT }, error: null })
    expect(await fileBeyond12({}, form())).toMatchObject({ code: 'duplicate' })
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
    expect(mocks.profileReads.current).toBe(3)
  })

  it('a real non-supervisor whose first read succeeds is still refused by throwing, whatever the later reads do', async () => {
    const GUARD_PROFILE = { data: { ...SUPERVISOR.data, roles: ['guard'] }, error: null }
    mocks.profileQueue.current = [GUARD_PROFILE, FAILED]
    await expect(fileBeyond12({}, form())).rejects.toThrow('Forbidden')
    mocks.profileQueue.current = [GUARD_PROFILE, FAILED]
    await expect(updateBeyond12({}, editForm())).rejects.toThrow('Forbidden')
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
})
