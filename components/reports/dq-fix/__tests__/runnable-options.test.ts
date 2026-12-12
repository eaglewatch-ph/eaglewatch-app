import { describe, expect, it } from 'vitest'
import { runnableOptions } from '../runnable-options'
import type { DqFix } from '@/lib/store-shifts/dq-fix-suggest'

const fix: DqFix = {
  key: 'n:day:window_no_idof', detId: 'n', store: 'S', shift: 'day',
  primary: { action: 'terminate', label: 'T', shift: 'day', section: 'clients', endDate: '2026-09-14', slotCount: 2 },
  alternatives: [{ action: 'clear_window', label: 'C', shift: 'day', section: 'master-lists' }],
  evidence: [], warnings: [], saNote: null,
}

const can = (masterLists: boolean, clients: boolean, viewDetachments = true) => ({ masterLists, clients, viewDetachments })

describe('runnableOptions', () => {
  it('keeps primary first and drops options the viewer cannot run', () => {
    expect(runnableOptions(fix, can(true, true)).map((o) => o.action)).toEqual(['terminate', 'clear_window'])
    expect(runnableOptions(fix, can(true, false)).map((o) => o.action)).toEqual(['clear_window'])
    expect(runnableOptions(fix, can(false, true)).map((o) => o.action)).toEqual(['terminate'])
    expect(runnableOptions(fix, can(false, false))).toEqual([])
  })

  it('a terminate that clears slots needs master-lists too; without it the slot clear is dropped, not the terminate', () => {
    const [t] = runnableOptions(fix, can(false, true))
    expect(t.action).toBe('terminate')
    expect(t.slotCount).toBe(0)
    const [kept] = runnableOptions(fix, can(true, true))
    expect(kept.slotCount).toBe(2)
  })

  it('switches on the action, not the section: IDOF options need clients edit, fill/resolve_drift need master-lists', () => {
    const f: DqFix = {
      ...fix,
      primary: { action: 'fill_window', label: 'F', shift: 'day', section: 'master-lists', window: { start: '06:00', end: '18:00' } },
      alternatives: [
        { action: 'file_idof_increase', label: 'I', shift: 'day', section: 'clients', href: '/x' },
        { action: 'file_idof_decrease', label: 'D', shift: 'day', section: 'clients', href: '/y' },
        { action: 'resolve_drift', label: 'R', shift: 'day', section: 'master-lists' },
      ],
    }
    expect(runnableOptions(f, can(true, false)).map((o) => o.action)).toEqual(['fill_window', 'resolve_drift'])
    expect(runnableOptions(f, can(false, true)).map((o) => o.action)).toEqual(['file_idof_increase', 'file_idof_decrease'])
  })

  it('open_link needs only view access to detachments', () => {
    const f: DqFix = {
      ...fix,
      primary: { action: 'open_link', label: 'Open store', shift: 'day', section: 'clients', href: '/s' },
      alternatives: [],
    }
    expect(runnableOptions(f, can(true, false, true)).map((o) => o.action)).toEqual(['open_link'])
    expect(runnableOptions(f, can(true, true, false))).toEqual([])
  })
})
