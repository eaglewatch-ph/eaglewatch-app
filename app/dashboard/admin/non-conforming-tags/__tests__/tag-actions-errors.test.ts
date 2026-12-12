import { describe, it, expect, vi, beforeEach } from 'vitest'

// T-9 class: the NCT tag actions (and the Labels CRUD catches) never return the database's own text.
const requireAdmin = vi.fn()
const requireSectionEdit = vi.fn()
const result = vi.fn()           // what the next awaited query resolves to
const authUser = vi.fn()
const charge = vi.fn()           // chargeUserWrite: one unit of the per-user write limit

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: () => requireAdmin(), getAuthUser: vi.fn().mockResolvedValue({ id: 'u1' }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: (...a: unknown[]) => requireSectionEdit(...a) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn().mockResolvedValue({ allowed: true }), rateLimitError: vi.fn() }))
vi.mock('@/lib/awol/rehire-flag', () => ({ REHIRE_CLEARANCE_LABEL: 'Rehire clearance', resolveRehireLabelId: vi.fn().mockResolvedValue('label-1') }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { nct_label: { create: 'c', rename: 'r', delete: 'd' } } }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/option-lists/gate-core', () => ({ activeAccountGateTail: vi.fn(), chargeUserWrite: (...a: unknown[]) => charge(...a) }))
vi.mock('../load-label-options', () => ({ loadNctLabelOptions: vi.fn() }))

// A chain that resolves to result() whenever it is awaited, however it is built.
function chain(): any {
  const c: any = new Proxy(() => {}, {
    get: (_t, prop) => {
      if (prop === 'then') return (res: any, rej: any) => Promise.resolve(result()).then(res, rej)
      return () => c
    },
  })
  return c
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => chain(), auth: { getUser: () => authUser() } }),
}))

import {
  createNonConformingTag, updateNonConformingTag, resolveNonConformingTag, reopenNonConformingTag,
  deleteNonConformingTag, resolveNonConformingTagsBulk, deleteNonConformingTagsBulk,
  createRehireClearanceTag, createLabel, updateLabel, deleteLabel,
} from '../actions'

const RAW = { code: '57014', message: 'canceling statement due to statement timeout: relation "non_conforming_tags"' }
const SAVE_TAG = 'Couldn’t save the tag — try again.'
const SAVE_LABEL = 'Couldn’t save the label — try again.'
const LABEL_GONE = 'That label no longer exists — reload the page.'
let spy: ReturnType<typeof vi.spyOn>

function form(entries: Record<string, string>) {
  const fd = new FormData()
  for (const [k, v] of Object.entries(entries)) fd.set(k, v)
  return fd
}
const goodForm = form({ employee_id: 'e1', label_id: 'l1' })

beforeEach(() => {
  vi.clearAllMocks()
  requireAdmin.mockResolvedValue(undefined)
  requireSectionEdit.mockResolvedValue({ ok: true })
  authUser.mockResolvedValue({ data: { user: { id: 'u1' } } })
  charge.mockResolvedValue({ ok: true })
  result.mockReturnValue({ data: { id: 't1', employee_id: 'e1', label: 'Old' }, error: null, count: 0 })
  spy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

// Each action: [name, invoke]. The DB `{ error }` return is mapped; the raw error is logged.
const tagCalls: Array<[string, () => Promise<unknown>]> = [
  ['createNonConformingTag', () => createNonConformingTag({}, goodForm)],
  ['updateNonConformingTag (write)', () => updateNonConformingTag('t1', {}, goodForm)],
  ['resolveNonConformingTag', () => resolveNonConformingTag('t1')],
  ['reopenNonConformingTag', () => reopenNonConformingTag('t1')],
  ['deleteNonConformingTag', () => deleteNonConformingTag('t1')],
  ['resolveNonConformingTagsBulk', () => resolveNonConformingTagsBulk(['t1'])],
  ['deleteNonConformingTagsBulk', () => deleteNonConformingTagsBulk(['t1'])],
  ['createRehireClearanceTag', () => createRehireClearanceTag('e1', { remarks: 'x' })],
]

describe.each(tagCalls)('%s', (_name, call) => {
  it('a database error returns the fixed copy and logs only the error code', async () => {
    result.mockReturnValue({ data: null, error: RAW, count: null })
    // updateNonConformingTag reads the row first: let that read succeed, fail the write.
    if (_name.startsWith('updateNonConformingTag')) {
      result.mockReturnValueOnce({ data: { employee_id: 'e1' }, error: null })
    }
    // createRehireClearanceTag runs a maybeSingle() idempotence read first.
    if (_name === 'createRehireClearanceTag') result.mockReturnValueOnce({ data: null, error: null })
    expect(await call()).toEqual({ error: SAVE_TAG })
    expect(spy).toHaveBeenCalledWith(expect.any(String), { code: '57014' })
  })

  it('a thrown non-gate error returns the fixed copy and logs the raw error', async () => {
    const boom = new Error('connect ECONNREFUSED 10.0.0.5:5432')
    authUser.mockRejectedValue(boom)
    result.mockImplementation(() => { throw boom })
    expect(await call()).toEqual({ error: SAVE_TAG })
    expect(spy).toHaveBeenCalledWith('[nct-tags] action failed', expect.objectContaining({ error: boom }))
  })

  it('a requireAdmin denial still surfaces its own copy (and is not logged as a failure)', async () => {
    requireAdmin.mockRejectedValue(new Error('Forbidden: admin role required'))
    expect(await call()).toEqual({ error: 'Forbidden: admin role required' })
    expect(spy).not.toHaveBeenCalled()
  })

  it('a requireSectionEdit denial still returns its copy', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'You have view-only access to Human Resources.' })
    expect(await call()).toEqual({ error: 'You have view-only access to Human Resources.' })
  })

  it('a NEXT_REDIRECT is rethrown, not swallowed', async () => {
    const redirectErr = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    requireAdmin.mockRejectedValue(redirectErr)
    await expect(call()).rejects.toBe(redirectErr)
  })
})

// Every tag write spends one unit of the per-user limit (bulk: one per call), after the auth checks and before any
// validation or write. Same contract as the label CRUD block in label-actions-errors.test.ts.
describe('rate limit', () => {
  const SLOW = { error: 'slow down' }
  const writes = tagCalls.filter(([n]) => n !== 'createRehireClearanceTag')
  // A request that would fail validation (empty form / no ids): a limited caller must hit the limit first.
  const invalid: Array<[string, () => Promise<unknown>]> = [
    ['createNonConformingTag', () => createNonConformingTag({}, form({}))],
    ['updateNonConformingTag', () => updateNonConformingTag('t1', {}, form({}))],
    ['resolveNonConformingTagsBulk', () => resolveNonConformingTagsBulk([])],
    ['deleteNonConformingTagsBulk', () => deleteNonConformingTagsBulk([])],
  ]
  it.each(writes)('%s: a limited call returns the rate-limit copy and writes nothing', async (_n, call) => {
    charge.mockResolvedValue({ ok: false, error: 'slow down' })
    expect(await call()).toEqual(SLOW)
    expect(result).not.toHaveBeenCalled()
    expect(authUser).not.toHaveBeenCalled()
  })
  it.each(invalid)('%s: the limit is checked before validation', async (_n, call) => {
    charge.mockResolvedValue({ ok: false, error: 'slow down' })
    expect(await call()).toEqual(SLOW)
  })
  it.each(writes)('%s: an allowed call is charged once against the signed-in user', async (_n, call) => {
    await call()
    expect(charge).toHaveBeenCalledTimes(1)
    expect(charge).toHaveBeenCalledWith({ id: 'u1' })
  })
  it.each(writes)('%s: a Forbidden denial still throws through the catch and is not charged', async (_n, call) => {
    requireAdmin.mockRejectedValue(new Error('Forbidden: admin role required'))
    expect(await call()).toEqual({ error: 'Forbidden: admin role required' })
    expect(charge).not.toHaveBeenCalled()
  })
  it.each(writes)('%s: a refused section gate is not charged', async (_n, call) => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access' })
    expect(await call()).toEqual({ error: 'Read-only access' })
    expect(charge).not.toHaveBeenCalled()
  })
})

describe('specific mappings', () => {
  it('createNonConformingTag with a label that was deleted (23503 on label_id) says so', async () => {
    result.mockReturnValue({ error: { code: '23503', message: 'violates foreign key constraint "non_conforming_tags_label_id_fkey"' } })
    expect(await createNonConformingTag({}, goodForm)).toEqual({ error: LABEL_GONE })
  })

  it('updateNonConformingTag with a label that was deleted says so', async () => {
    result.mockReturnValueOnce({ data: { employee_id: 'e1' }, error: null })
    result.mockReturnValueOnce({ error: { code: '23503', message: 'violates foreign key constraint "non_conforming_tags_label_id_fkey"' } })
    expect(await updateNonConformingTag('t1', {}, goodForm)).toEqual({ error: LABEL_GONE })
  })

  it('updateNonConformingTag: no such row is "Tag not found"; any other read error is generic and logged by code', async () => {
    result.mockReturnValueOnce({ data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } })
    expect(await updateNonConformingTag('t1', {}, goodForm)).toEqual({ error: 'Tag not found' })
    result.mockReturnValueOnce({ data: null, error: RAW })
    expect(await updateNonConformingTag('t1', {}, goodForm)).toEqual({ error: SAVE_TAG })
    expect(spy).toHaveBeenCalledWith(expect.any(String), { code: '57014' })
  })

  it('createRehireClearanceTag with a deleted seed label says so', async () => {
    result.mockReturnValueOnce({ data: null, error: null })
    result.mockReturnValueOnce({ data: null, error: { code: '23503', message: 'violates foreign key constraint "non_conforming_tags_label_id_fkey"' } })
    expect(await createRehireClearanceTag('e1', { remarks: '' })).toEqual({ error: LABEL_GONE })
  })
})

describe('label CRUD catches', () => {
  const labelCalls: Array<[string, () => Promise<unknown>]> = [
    ['createLabel', () => createLabel({ label: 'Late' })],
    ['updateLabel', () => updateLabel({ id: 'l1', label: 'Other' })],
    ['deleteLabel', () => deleteLabel('l1')],
  ]
  it.each(labelCalls)('%s: a thrown non-gate error is the fixed copy and the raw error is logged', async (_n, call) => {
    const boom = new Error('connect ECONNREFUSED 10.0.0.5:5432')
    authUser.mockRejectedValue(boom)
    result.mockImplementation(() => { throw boom })
    expect(await call()).toEqual({ error: SAVE_LABEL })
    expect(spy).toHaveBeenCalledWith('[nct-tags] action failed', expect.objectContaining({ error: boom }))
  })
  it.each(labelCalls)('%s: a requireAdmin denial still surfaces its copy', async (_n, call) => {
    requireAdmin.mockRejectedValue(new Error('Forbidden: admin role required'))
    expect(await call()).toEqual({ error: 'Forbidden: admin role required' })
  })
})
