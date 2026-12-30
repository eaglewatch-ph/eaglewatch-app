import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const requireAdmin = vi.fn()
const requireSectionEdit = vi.fn()
const audit = vi.fn()
const authUser = vi.fn()
const rate = vi.fn()
const writeResult = vi.fn()
const ops: Array<[string, ...unknown[]]> = []
let storeCount = 2
let currentName: string | null = 'Mall Branch'
let updatedRows: { id: string }[] = []
let preReadError: { message: string } | null = null

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: () => requireAdmin(), getAuthUser: () => authUser() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => rate(...a),
  rateLimitError: (_r: unknown, name: string) => ({ error: 'rate_limit_exceeded', message: `slow down (${name})`, retryAfter: 5 }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: (...a: unknown[]) => requireSectionEdit(...a) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => audit(...a),
  AUDIT_ACTIONS: { store_type: { create: 'store_type.create', rename: 'store_type.rename', delete: 'store_type.delete' } },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => ({
      // awaited directly, or chained .select('id').single() to read the new row's id
      insert: (v: unknown) => {
        ops.push(['insert', table, v])
        return Object.assign(Promise.resolve(writeResult()), { select: () => ({ single: () => Promise.resolve(writeResult()) }) })
      },
      update: (v: unknown) => ({ eq: (_c: string, id: string) => { ops.push(['update', table, v, id]); return { select: () => Promise.resolve({ data: updatedRows, error: writeResult().error }) } } }),
      delete: () => ({ eq: (_c: string, id: string) => { ops.push(['delete', table, id]); return Promise.resolve(writeResult()) } }),
      select: (_cols: string, opts?: { count?: string; head?: boolean }) => ({
        eq: () => (opts?.head
          ? Promise.resolve({ count: storeCount, error: null })
          : { maybeSingle: () => Promise.resolve({ data: preReadError || currentName === null ? null : { name: currentName }, error: preReadError }) }),
      }),
    }),
  }),
}))

import { addStoreType, updateStoreType, deleteStoreType } from '../actions'

const fd = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f }

// Restored in afterEach so a failing assertion cannot leak the spy into the next test.
let spy: ReturnType<typeof vi.spyOn>
afterEach(() => spy?.mockRestore())

beforeEach(() => {
  vi.clearAllMocks()
  ops.length = 0
  storeCount = 2
  currentName = 'Mall Branch'
  updatedRows = [{ id: 't1' }]
  preReadError = null
  requireAdmin.mockResolvedValue(undefined)
  requireSectionEdit.mockResolvedValue({ ok: true })
  authUser.mockResolvedValue({ id: 'u1' })
  rate.mockResolvedValue({ allowed: true })
  writeResult.mockReturnValue({ error: null, data: { id: 'new-1' } })
})

describe('store-type management actions', () => {
  it('deleteStoreType on a restrict violation returns the in-use message instead of throwing', async () => {
    writeResult.mockReturnValue({ error: { code: '23503', message: 'fk' } })
    const r = await deleteStoreType('t1')
    expect(r).toEqual({ error: '“Mall Branch” is still used by 2 stores. Pick another type on those stores first.' })
    expect(audit).not.toHaveBeenCalled()
  })

  it('deleteStoreType logs store_type.delete with the name', async () => {
    expect(await deleteStoreType('t1')).toEqual({ ok: true })
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'store_type.delete', resourceId: 't1', metadata: expect.objectContaining({ name: 'Mall Branch' }) }))
  })

  it('addStoreType on a unique violation returns the duplicate message', async () => {
    writeResult.mockReturnValue({ error: { code: '23505', message: 'dup' } })
    expect(await addStoreType(fd({ name: 'Mall' }))).toEqual({ error: 'A store type with that name already exists.' })
  })

  it('addStoreType stores the normalised name and logs store_type.create', async () => {
    expect(await addStoreType(fd({ name: '  Mall  ' }))).toEqual({ ok: true })
    expect(ops).toEqual([['insert', 'store_types', { name: 'Mall', client_id: null }]])
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'store_type.create', metadata: expect.objectContaining({ name: 'Mall' }) }))
  })

  it('add and update refuse a 301-code-point name without writing; exactly 300 passes', async () => {
    const long = '😀'.repeat(301)   // 301 code points, 602 UTF-16 units
    const tooLong = { error: 'Keep it to 300 characters or fewer.' }
    expect(await addStoreType(fd({ name: long }))).toEqual(tooLong)
    expect(await updateStoreType('t1', fd({ name: long }))).toEqual(tooLong)
    expect(ops).toEqual([])
    expect(audit).not.toHaveBeenCalled()
    expect(await addStoreType(fd({ name: '😀'.repeat(300) }))).toEqual({ ok: true })
  })

  it('a foreign-key error means "still used by stores" only on delete; on add/update it is a stale client', async () => {
    writeResult.mockReturnValue({ error: { code: '23503', message: 'fk' } })
    const stale = { error: 'That client no longer exists — reload the page.' }
    expect(await addStoreType(fd({ name: 'Mall', client_id: 'gone' }))).toEqual(stale)
    expect(await updateStoreType('t1', fd({ name: 'Mall', client_id: 'gone' }))).toEqual(stale)
    expect(await deleteStoreType('t1')).toEqual({ error: '“Mall Branch” is still used by 2 stores. Pick another type on those stores first.' })
  })

  it('addStoreType with an empty name returns an error rather than throwing', async () => {
    expect(await addStoreType(fd({ name: '   ' }))).toEqual({ error: 'Enter a name.' })
    expect(ops).toEqual([])
  })

  it('updateStoreType keeps the { name, client_id } payload and logs a rename only when the name changes', async () => {
    expect(await updateStoreType('t1', fd({ name: ' Mall   Kiosk ', client_id: 'c1' }))).toEqual({ ok: true })
    expect(ops).toEqual([['update', 'store_types', { name: 'Mall Kiosk', client_id: 'c1' }, 't1']])
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'store_type.rename', metadata: expect.objectContaining({ from: 'Mall Branch', to: 'Mall Kiosk' }) }))
    audit.mockClear()
    expect(await updateStoreType('t1', fd({ name: 'Mall Branch', client_id: 'c2' }))).toEqual({ ok: true })
    expect(audit).not.toHaveBeenCalled()
  })

  // A type removed in another tab: the update matched no row, returned no error, and was reported (and logged) as saved.
  it('updateStoreType that changed no row is an error sentence and writes no audit row', async () => {
    updatedRows = []
    expect(await updateStoreType('t1', fd({ name: 'Mall Kiosk' }))).toEqual({ error: 'That store type was already changed or removed — reload the page.' })
    expect(audit).not.toHaveBeenCalled()
  })

  it('updateStoreType on a unique violation returns the duplicate message', async () => {
    writeResult.mockReturnValue({ error: { code: '23505', message: 'dup' } })
    expect(await updateStoreType('t1', fd({ name: 'Mall' }))).toEqual({ error: 'A store type with that name already exists.' })
  })

  it('addStoreType audit row carries the new store type id as resourceId (T-31)', async () => {
    writeResult.mockReturnValue({ error: null, data: { id: 'new-77' } })
    await addStoreType(fd({ name: 'Mall' }))
    expect(audit).toHaveBeenCalledWith({ action: 'store_type.create', resourceType: 'store_type', resourceId: 'new-77', metadata: { name: 'Mall' } })
  })

  it('updateStoreType: if the current name cannot be read, the update still saves but logs NO audit row, and the error is logged (T-29)', async () => {
    preReadError = { message: 'connection reset' }
    spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await updateStoreType('t1', fd({ name: 'Mall Kiosk' }))).toEqual({ ok: true })
    expect(ops).toEqual([['update', 'store_types', { name: 'Mall Kiosk', client_id: null }, 't1']])
    expect(audit).not.toHaveBeenCalled()
    expect(spy).toHaveBeenCalledWith(expect.any(String), preReadError)
  })

  it('deleteStoreType: if the current name cannot be read, the delete still runs but logs NO { name: null } audit row (T-29)', async () => {
    preReadError = { message: 'connection reset' }
    spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await deleteStoreType('t1')).toEqual({ ok: true })
    expect(ops).toEqual([['delete', 'store_types', 't1']])
    expect(audit).not.toHaveBeenCalled()
    expect(spy).toHaveBeenCalledWith(expect.any(String), preReadError)
  })

  it('deleteStoreType of an id that no longer exists deletes nothing, logs nothing, and says to reload (T-30, T-34)', async () => {
    currentName = null
    expect(await deleteStoreType('gone')).toEqual({ error: 'That store type was already removed — reload the page.' })
    expect(ops).toEqual([])
    expect(audit).not.toHaveBeenCalled()
  })

  it('an unmapped database error on add/update/delete shows generic copy and logs the raw error (T-9)', async () => {
    const raw = { code: '57014', message: 'canceling statement due to statement timeout' }
    writeResult.mockReturnValue({ error: raw })
    spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const generic = { error: 'Couldn’t save the store type — try again.' }
    expect(await addStoreType(fd({ name: 'Mall' }))).toEqual(generic)
    expect(await updateStoreType('t1', fd({ name: 'Mall' }))).toEqual(generic)
    expect(await deleteStoreType('t1')).toEqual(generic)
    expect(spy).toHaveBeenCalledWith('[store-types] write failed', expect.objectContaining({ op: 'delete', error: raw }))
  })

  it('a gate denial still throws', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access' })
    await expect(addStoreType(fd({ name: 'Mall' }))).rejects.toThrow('Read-only access')
    await expect(updateStoreType('t1', fd({ name: 'Mall' }))).rejects.toThrow('Read-only access')
    await expect(deleteStoreType('t1')).rejects.toThrow('Read-only access')
  })

  // ── Rate limit: every store-type write spends one unit of the per-user limit, after the auth checks ──
  describe('rate limit', () => {
    const SLOW = { error: 'slow down (default_server_action)' }
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['addStoreType', () => addStoreType(fd({ name: 'Mall' }))],
      ['updateStoreType', () => updateStoreType('t1', fd({ name: 'Mall' }))],
      ['deleteStoreType', () => deleteStoreType('t1')],
    ]
    it.each(calls)('%s: a limited call returns the rate-limit copy and writes nothing', async (_n, call) => {
      rate.mockResolvedValue({ allowed: false, retryAfter: 5 })
      expect(await call()).toEqual(SLOW)
      expect(ops).toEqual([])
      expect(audit).not.toHaveBeenCalled()
    })
    it.each(calls)('%s: an allowed call is charged once against the signed-in user', async (_n, call) => {
      await call()
      expect(rate).toHaveBeenCalledTimes(1)
      expect(rate).toHaveBeenCalledWith('default_server_action', 'user:u1', { userId: 'u1' })
    })
    it.each(calls)('%s: a refused gate throws and is not charged', async (_n, call) => {
      requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access' })
      await expect(call()).rejects.toThrow('Read-only access')
      expect(rate).not.toHaveBeenCalled()
    })
    it('no signed-in user is refused before the rate limit', async () => {
      authUser.mockResolvedValue(null)
      expect(await addStoreType(fd({ name: 'Mall' }))).toEqual({ error: 'Not authenticated' })
      expect(rate).not.toHaveBeenCalled()
      expect(ops).toEqual([])
    })
  })
})
