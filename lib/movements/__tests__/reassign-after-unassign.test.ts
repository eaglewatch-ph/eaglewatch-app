import { beforeEach, describe, expect, it, vi } from 'vitest'

// Step (b) of "Reassign to an open store" (R1-B1, R1-F3): files only against the status step (a) restored and a still-empty store, and never
// turns a restored suspended / on-leave guard On Duty.
const m = vi.hoisted(() => ({
  submit: { ok: true, id: 'mv-2', isDuplicate: false } as Record<string, unknown>,
  calls: [] as Array<{ fd: FormData; opts: Record<string, unknown> }>,
  employee: { data: { detachment_id: null }, error: null } as { data: { detachment_id: string | null } | null; error: unknown },
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-14' }))
vi.mock('@/lib/movements/submit', () => ({
  submitMovement: vi.fn(async (fd: FormData, opts: Record<string, unknown>) => { m.calls.push({ fd, opts }); return m.submit }),
}))

import { reassignAfterUnassign } from '../reassign-after-unassign'

const sb = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => m.employee }) }) }) }
const base = { guardId: 'g-1', detachmentId: 'd-open', storeName: 'Open Mall' }

beforeEach(() => {
  m.submit = { ok: true, id: 'mv-2', isDuplicate: false }
  m.calls = []
  m.employee = { data: { detachment_id: null }, error: null }
})

describe('reassignAfterUnassign', () => {
  it('R1-B1: files with the restored status as the expected status AND requireNoStore (the lock-time check lives in SQL)', async () => {
    const r = await reassignAfterUnassign(sb, { ...base, restoredStatus: 'on_duty' })
    expect(r).toMatchObject({ ok: true, outcome: 'reassigned', message: 'Reverted and reassigned to Open Mall.' })
    expect(m.calls).toHaveLength(1)
    expect(m.calls[0].opts).toMatchObject({ audience: 'admin', revalidate: false, expectedGuardStatus: 'on_duty', requireNoStore: true })
    expect(m.calls[0].fd.get('movementType')).toBe('assignment_order')
  })

  it('R1-B1: a guard changed since the undo (status moved or a store was set): fixed sentence, a link to the guard, no re-read, no retry', async () => {
    m.submit = { ok: false, error: 'whatever the mapper said', guardChanged: true }
    const r = await reassignAfterUnassign(sb, { ...base, restoredStatus: 'on_duty' })
    expect(r).toEqual({
      ok: true, outcome: 'guard_changed',
      message: 'Reverted, but the guard changed since the undo (a store was set or their status changed), so nothing was reassigned. Open the guard to reassign them.',
      link: { label: 'Open the guard', href: '/dashboard/admin/human-resources/employees/g-1' },
    })
    expect(m.calls).toHaveLength(1)
  })

  it.each(['suspended', 'on_sick_leave', 'under_investigation', 'awol_confirmed'])('R1-F3: a restored %s is NOT assignable: nothing is filed, the guard keeps the status and is sent to their page', async (status) => {
    const r = await reassignAfterUnassign(sb, { ...base, restoredStatus: status })
    expect(m.calls).toHaveLength(0)
    expect(r).toMatchObject({ ok: true, outcome: 'store_less', link: { label: 'Open the guard', href: '/dashboard/admin/human-resources/employees/g-1' } })
    expect((r as { message: string }).message).toContain('keeps their previous status')
  })

  it.each(['on_duty', 'for_interview', 'for_ojt', 'new_guard', 'reserve'])('R1-F3: the assignable set bulk apply uses (%s) is filed', async (status) => {
    await reassignAfterUnassign(sb, { ...base, restoredStatus: status })
    expect(m.calls).toHaveLength(1)
    expect(m.calls[0].opts).toMatchObject({ expectedGuardStatus: status })
  })

  it('an unknown restored status fails closed: nothing is filed', async () => {
    const r = await reassignAfterUnassign(sb, { ...base, restoredStatus: null })
    expect(m.calls).toHaveLength(0)
    expect(r).toMatchObject({ outcome: 'store_less' })
  })

  it('the other outcomes keep their meaning: a proven refusal is store_less; a lost reply is unconfirmed after ONE re-read', async () => {
    m.submit = { ok: false, error: 'closed' }
    expect(await reassignAfterUnassign(sb, { ...base, restoredStatus: 'on_duty' })).toMatchObject({ outcome: 'store_less', link: { href: '/dashboard/admin/anomalies/active-guards-no-store' } })
    m.submit = { ok: false, error: 'lost', outcomeUnknown: true }
    expect(await reassignAfterUnassign(sb, { ...base, restoredStatus: 'on_duty' })).toMatchObject({ outcome: 'unconfirmed' })
    expect(m.calls).toHaveLength(2)
  })
})
