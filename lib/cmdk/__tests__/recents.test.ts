/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readRecentRefs, writeRecent, resolveRecents, toRecentRef, clearRecents, MAX_RECENTS, LEGACY_RECENTS_KEY } from '../recents'
import type { PalettePage, PaletteCommand } from '../types'

beforeEach(() => localStorage.clear())
const pages: PalettePage[] = [{ label: 'Guard Home', href: '/dashboard/reports/guard', sectionKey: null, group: 'Guard' }]
const commands: PaletteCommand[] = [{ id: 'help.shortcuts', label: 'Keyboard shortcuts', kind: 'universal' }]

describe('recents — per user', () => {
  it('two users never see each other', () => {
    writeRecent('u1', { kind: 'page', id: '/dashboard/reports/guard', timestamp: 1 })
    expect(readRecentRefs('u2')).toEqual([])
    expect(readRecentRefs('u1')).toHaveLength(1)
  })
  it('deletes the legacy device-wide key on first read, without migrating it', () => {
    localStorage.setItem(LEGACY_RECENTS_KEY, JSON.stringify([{ id: 'x', label: 'Someone else', kind: 'employee', href: '/e/x', timestamp: 1 }]))
    expect(readRecentRefs('u1')).toEqual([])
    expect(localStorage.getItem(LEGACY_RECENTS_KEY)).toBeNull()
  })
  it('dedupes by kind+id, newest first, capped', () => {
    for (let i = 0; i < MAX_RECENTS + 2; i++) writeRecent('u1', { kind: 'page', id: `/p/${i}`, timestamp: i })
    writeRecent('u1', { kind: 'page', id: '/p/5', timestamp: 99 })
    const ids = readRecentRefs('u1').map((r) => r.id)
    expect(ids[0]).toBe('/p/5')
    expect(ids).toHaveLength(MAX_RECENTS)
    expect(new Set(ids).size).toBe(ids.length)
  })
  it('a blocked storage accessor gives empty recents, never a throw', () => {
    const spy = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new DOMException('denied', 'SecurityError') })
    expect(readRecentRefs('u1')).toEqual([])
    expect(() => writeRecent('u1', { kind: 'page', id: '/x', timestamp: 1 })).not.toThrow()
    spy.mockRestore()
  })
  it('clearRecents removes only that user', () => {
    writeRecent('u1', { kind: 'page', id: '/a', timestamp: 1 })
    writeRecent('u2', { kind: 'page', id: '/a', timestamp: 1 })
    clearRecents('u1')
    expect(readRecentRefs('u1')).toEqual([])
    expect(readRecentRefs('u2')).toHaveLength(1)
  })
})

describe('toRecentRef / resolveRecents', () => {
  it('pages and commands store only kind/id/timestamp', () => {
    expect(toRecentRef({ id: '/dashboard/reports/guard', label: 'X', kind: 'page', href: '/dashboard/reports/guard' }, 5))
      .toEqual({ kind: 'page', id: '/dashboard/reports/guard', timestamp: 5 })
    expect(toRecentRef({ id: 'help.shortcuts', label: 'Keyboard shortcuts', kind: 'command' }, 5))
      .toEqual({ kind: 'command', id: 'help.shortcuts', timestamp: 5 })
  })
  it('resolves label/href from the current registry; drops what no longer resolves', () => {
    const out = resolveRecents([
      { kind: 'page', id: '/dashboard/reports/guard', timestamp: 3 },
      { kind: 'page', id: '/gone', timestamp: 2 },
      { kind: 'command', id: 'help.shortcuts', timestamp: 1 },
      { kind: 'command', id: 'gm.file', timestamp: 0 },
    ], { pages, commands, entities: false })
    expect(out.map((r) => [r.kind, r.id, r.label])).toEqual([
      ['page', '/dashboard/reports/guard', 'Guard Home'],
      ['command', 'help.shortcuts', 'Keyboard shortcuts'],
    ])
  })
  it('entity hits are kept only when entities are allowed', () => {
    const ref = { kind: 'employee' as const, id: 'e1', label: 'Juan', href: '/dashboard/admin/human-resources/employees/e1', timestamp: 1 }
    expect(resolveRecents([ref], { pages, commands, entities: false })).toEqual([])
    expect(resolveRecents([ref], { pages, commands, entities: true })[0]).toMatchObject({ id: 'e1', label: 'Juan' })
  })
  it('tolerates old-shape entries (extra fields) and junk', () => {
    localStorage.setItem('cmdk:recents:u1', JSON.stringify([
      { id: '/dashboard/reports/guard', label: 'Old label', kind: 'page', href: '/dashboard/reports/guard', timestamp: 1 },
      null, 42, { kind: 'page' }, { id: 'x', kind: 'nope', timestamp: 1 },
    ]))
    expect(resolveRecents(readRecentRefs('u1'), { pages, commands, entities: false }).map((r) => r.label)).toEqual(['Guard Home'])
  })
})
