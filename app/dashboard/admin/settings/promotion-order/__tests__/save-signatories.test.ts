import { beforeEach, describe, expect, it, vi } from 'vitest'

// The list is what every Promotion Order prints as its signature block.
const db = vi.hoisted(() => ({
  table: [] as Array<Record<string, unknown>>,
  answer: {} as { data: unknown; error: unknown },
  calls: [] as Array<[string, Record<string, unknown>]>,
}))

vi.mock('@/lib/auth', () => ({ requireAdmin: async () => {} }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSettingsEdit: async () => {} }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { settings: { updated: 'settings.updated' } }, logAuditEvent: async () => {} }))
vi.mock('next/cache', () => ({ revalidatePath: () => {} }))
// The table as PostgREST would treat it: a delete sticks even when the insert that follows fails.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    rpc: async (name: string, args: Record<string, unknown>) => { db.calls.push([name, args]); return db.answer },
    from: () => ({
      delete: () => ({ gte: async () => { db.table = []; return { error: null } } }),
      insert: async () => ({ error: { message: 'synthetic insert failure' } }),
    }),
  }),
}))

import { saveSignatories } from '../actions'

const listed = [{ role_label: 'Prepared By', name: 'Sample Officer One', title: 'Deployment Manager' }]

function form() {
  const fd = new FormData()
  fd.append('role_label', 'Prepared By')
  fd.append('name', ' Sample Officer Two ')
  fd.append('title', 'Operations Manager')
  fd.append('expected', JSON.stringify(listed))
  return fd
}

beforeEach(() => {
  db.table = [...listed]
  db.calls = []
  db.answer = { data: { result: 'saved' }, error: null }
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('saveSignatories', () => {
  // Caught: the list was cleared first and written second, so a write that failed left every order with no officers.
  it('leaves the list as it was when the save fails, with a fixed text', async () => {
    db.answer = { data: null, error: { message: 'synthetic db failure', code: 'XX000' } }
    const result = await saveSignatories({}, form())
    expect(db.table).toEqual(listed)
    expect(result.ok).toBeUndefined()
    expect(result.error).toMatch(/Something went wrong/)
    expect(result.error).not.toContain('synthetic')
  })

  // Caught: a list someone else saved in the meantime was overwritten by an older page.
  it('sends the list the editor was opened with, and says when it changed since', async () => {
    db.answer = { data: { result: 'stale' }, error: null }
    const result = await saveSignatories({}, form())
    expect(db.calls).toEqual([['save_promotion_signatories', {
      p_rows: [{ role_label: 'Prepared By', name: 'Sample Officer Two', title: 'Operations Manager' }],
      p_expected: listed,
    }]])
    expect(result.error).toMatch(/changed since you opened the page/)
  })
})
