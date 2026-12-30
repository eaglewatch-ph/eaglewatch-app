// app/dashboard/reports/securityassistant/inspection/other/__tests__/duplicate-photo.test.ts
// submitSAOtherActivity: the same report was being filed 2-5 times in a row, every copy
// carrying the SAME photo_url but a DIFFERENT client_submission_id (so the idempotency
// replay never matched). Server backstop: once an SA has used a photo for an activity,
// the same photo is refused for a later one. It sits AFTER the client_submission_id
// replay check, so a retry of a submission that already landed stays a success no-op.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const s: Record<string, unknown> = {}
const calls: string[] = []
// Every filter the photo-reuse probe applied, in order: [column, value].
let photoProbe: Array<[string, unknown]> = []

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => { throw { digest: `NEXT_REDIRECT;replace;${url};307;` } }),
}))
vi.mock('@/lib/auth', () => ({
  requireUser: vi.fn(async () => ({ id: 'u1' })),
  findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => ({ employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false }), findEmployeeIdForUser: vi.fn(async () => 'sa1'),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => ({ ok: true, access: {} })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => { calls.push('rate'); return { allowed: true } }),
  rateLimitError: vi.fn(() => ({ message: 'slow down' })),
}))
vi.mock('@/lib/supabase/idempotency', () => ({ isDuplicateClientSubmission: vi.fn(() => false) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (tbl: string) => {
      if (tbl === 'profiles') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { status: 'active', roles: ['sa'] }, error: null }) }) }) }
      }
      return {
        select: () => {
          const filters: Array<[string, unknown]> = []
          // Replay probe: .eq('client_submission_id', ..).maybeSingle(). Photo probe: any other
          // chain; it resolves to the rows of THIS SA that already carry the photo (whether the
          // action ends it with .limit(1), .maybeSingle() or awaits it directly).
          const chain: any = {
            eq: (col: string, val: unknown) => { filters.push([col, val]); return chain },
            neq: () => chain,
            like: (col: string, val: unknown) => { filters.push([`like:${col}`, val]); return chain },
            order: () => chain,
            range: () => chain,
            not: () => chain,
            limit: () => chain,
            maybeSingle: async () => {
              if (filters[0]?.[0] === 'client_submission_id') { calls.push('probe'); return { data: s.existingRow ?? null } }
              photoProbe = filters; calls.push('photo-probe')
              const rows = photoRows(filters)
              return { data: rows[0] ?? null, error: null }
            },
            then: (resolve: (v: unknown) => unknown) => {
              photoProbe = filters; calls.push('photo-probe')
              return Promise.resolve({ data: photoRows(filters), error: null }).then(resolve)
            },
          }
          return chain
        },
        insert: () => { calls.push('insert'); return Promise.resolve({ error: null }) },
      }
    },
  }),
}))

// Rows already on file: [{ sa_id, photo_url }]. The action must scope by sa_id itself —
// the mock honours whatever filters it sends, so a missing sa_id filter shows up as the
// OTHER SA's photo wrongly refusing this one.
function photoRows(filters: Array<[string, unknown]>) {
  const existing = (s.rows ?? []) as Array<{ sa_id: string; photo_url: string }>
  return existing.filter((r) => filters.every(([c, v]) => c.startsWith('like:')
    // '%name' with `_` escaped: the file name the stored link ends in.
    ? String((r as Record<string, unknown>)[c.slice(5)]).endsWith(String(v).slice(1).replace(/\\(.)/g, '$1'))
    : (r as Record<string, unknown>)[c] === v))
}

import { submitSAOtherActivity } from '../actions'

const SUCCESS = { digest: expect.stringContaining('?flash=sa_other_activity_submitted') }
const REFUSAL = { error: 'This photo was already used for an earlier activity — take a new photo.' }
function fd(photo?: string, submissionId = 'c1') {
  const f = new FormData()
  f.set('client_submission_id', submissionId)
  f.set('category', 'cctv_review')
  f.set('activity_date', '2026-10-06')
  f.set('time_in', '08:00')
  f.set('time_out', '09:00')
  if (photo !== undefined) f.set('photo_url', photo)
  return f
}
beforeEach(() => {
  for (const key of Object.keys(s)) delete s[key]
  calls.length = 0; photoProbe = []
})

describe('submitSAOtherActivity — a photo already used by this SA is refused', () => {
  it('refuses a photo that an earlier activity of the same SA already carries; nothing inserted', async () => {
    s.rows = [{ sa_id: 'sa1', photo_url: 'https://x/p1.jpg' }]
    expect(await submitSAOtherActivity({}, fd('https://x/p1.jpg', 'c2'))).toEqual(REFUSAL)
    expect(calls).not.toContain('insert')
  })

  it('a retry of a submission that already landed (same client_submission_id) is still the success redirect', async () => {
    s.rows = [{ sa_id: 'sa1', photo_url: 'https://x/p1.jpg' }]; s.existingRow = { id: 'act-1' }
    await expect(submitSAOtherActivity({}, fd('https://x/p1.jpg', 'c1'))).rejects.toMatchObject(SUCCESS)
    expect(calls).not.toContain('insert')
    expect(calls).not.toContain('photo-probe')
  })

  it('no photo: allowed without probing, however many activities the SA already has', async () => {
    s.rows = [{ sa_id: 'sa1', photo_url: 'https://x/p1.jpg' }]
    await expect(submitSAOtherActivity({}, fd())).rejects.toMatchObject(SUCCESS)
    expect(calls).toContain('insert')
    expect(calls).not.toContain('photo-probe')
  })

  it('a blank photo_url counts as no photo', async () => {
    await expect(submitSAOtherActivity({}, fd('   '))).rejects.toMatchObject(SUCCESS)
    expect(calls).not.toContain('photo-probe')
  })

  it("another SA's use of the same photo is irrelevant: this SA's submission goes through", async () => {
    s.rows = [{ sa_id: 'sa2', photo_url: 'https://x/p1.jpg' }]
    await expect(submitSAOtherActivity({}, fd('https://x/p1.jpg', 'c2'))).rejects.toMatchObject(SUCCESS)
    expect(calls).toContain('insert')
    expect(photoProbe).toContainEqual(['sa_id', 'sa1'])
  })

  it('a fresh photo is allowed', async () => {
    s.rows = [{ sa_id: 'sa1', photo_url: 'https://x/p1.jpg' }]
    await expect(submitSAOtherActivity({}, fd('https://x/p2.jpg', 'c2'))).rejects.toMatchObject(SUCCESS)
    expect(calls).toContain('insert')
  })

  it('the refusal is not transient for the offline replay: no retryAfter (the handler treats that as permanent)', async () => {
    s.rows = [{ sa_id: 'sa1', photo_url: 'https://x/p1.jpg' }]
    const res = await submitSAOtherActivity({}, fd('https://x/p1.jpg', 'c2'))
    expect(res).not.toHaveProperty('retryAfter')
  })
})
