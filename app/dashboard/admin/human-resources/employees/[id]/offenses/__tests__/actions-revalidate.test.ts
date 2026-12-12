import { beforeEach, describe, expect, it, vi } from 'vitest'
import { analyzeFile } from '@/__tests__/helpers/action-calls'

// create/update are only ever called by OffenseForm, which awaits the action and then
// router.push()es to ?tab=offenses, with no refresh on success. On Next 16 a push-only caller
// leaves Back/Forward on pre-action data unless the action revalidated something, so both
// revalidate the employee page. delete is called by DeleteOffenseButton, which neither
// refreshes nor navigates, so its revalidatePath is the only thing that repaints the list.

const FILE = 'app/dashboard/admin/human-resources/employees/[id]/offenses/actions.ts'

describe('offense actions — structural', () => {
  const m = analyzeFile(FILE)
  it('exports exactly the known actions', () =>
    expect([...m.actions].sort()).toEqual(['createEmployeeOffense', 'deleteEmployeeOffense', 'updateEmployeeOffense']))
  it('createEmployeeOffense reaches revalidatePath (its caller only pushes)', () =>
    expect(m.reaches('createEmployeeOffense', 'revalidatePath')).toBe(true))
  it('updateEmployeeOffense reaches revalidatePath (its caller only pushes)', () =>
    expect(m.reaches('updateEmployeeOffense', 'revalidatePath')).toBe(true))
  it('deleteEmployeeOffense KEEPS revalidatePath (DeleteOffenseButton neither refreshes nor navigates)', () =>
    expect(m.reaches('deleteEmployeeOffense', 'revalidatePath')).toBe(true))
})

// ── Behavioural: drive the real write paths, assert success FIRST, then the spy ──

const mocks = vi.hoisted(() => ({ revalidatePath: vi.fn() }))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'admin-1' } })),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  // Proxy-of-Proxy: any AUDIT_ACTIONS.<group>.<name> lookup resolves to a string, so the mock needs no enumerated keys.
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }),
}))

// Chainable, thenable query builder: every method returns the builder; awaiting it
// (or .single()) resolves to a successful write.
function makeClient() {
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'insert', 'update', 'delete', 'eq']) q[m] = () => q
  q.single = async () => ({ data: { id: 'off-1' }, error: null })
  q.then = (resolve: (v: unknown) => unknown) => resolve({ data: null, error: null })
  return { from: () => q }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))

import { createEmployeeOffense, updateEmployeeOffense, deleteEmployeeOffense } from '../actions'

function form(fields: Record<string, string>) {
  const fd = new FormData()
  for (const [k, v] of Object.entries(fields)) fd.set(k, v)
  return fd
}

beforeEach(() => {
  mocks.revalidatePath.mockClear()
})

describe('offense actions — behavioural', () => {
  it('createEmployeeOffense succeeds and revalidates the employee page once', async () => {
    const res = await createEmployeeOffense(form({ employee_id: 'emp-1', kind: 'offense', deviation: 'AWOL' }))
    expect(res).toEqual({ ok: true, id: 'off-1' })
    expect(mocks.revalidatePath).toHaveBeenCalledTimes(1)
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/human-resources/employees/emp-1')
  })

  it('updateEmployeeOffense succeeds and revalidates the employee page once', async () => {
    const res = await updateEmployeeOffense(form({ id: 'off-1', employee_id: 'emp-1', kind: 'warning', deviation: 'Tardiness' }))
    expect(res).toEqual({ ok: true, id: 'off-1' })
    expect(mocks.revalidatePath).toHaveBeenCalledTimes(1)
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/human-resources/employees/emp-1')
  })

  it('a refused write (validation error) does not revalidate', async () => {
    const res = await createEmployeeOffense(form({ employee_id: 'emp-1', kind: 'bogus', deviation: 'AWOL' }))
    expect(res).toEqual({ ok: false, error: 'Invalid kind' })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('deleteEmployeeOffense succeeds and revalidates the employee page', async () => {
    const res = await deleteEmployeeOffense(form({ id: 'off-1', employee_id: 'emp-1' }))
    expect(res).toEqual({ ok: true, id: 'off-1' })
    expect(mocks.revalidatePath).toHaveBeenCalledTimes(1)
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/human-resources/employees/emp-1')
  })
})
