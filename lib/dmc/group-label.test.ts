import { describe, it, expect, vi } from 'vitest'
import { dmcGroupNo } from './group-label'

function fakeSupabase(result: { data: unknown; error: unknown }) {
  return { rpc: vi.fn(async () => result), from: vi.fn() }
}

describe('dmcGroupNo — "Group No." value on a (re)generated DMC', () => {
  it('number + current name, from ONE statement (never two reads a renumber could split)', async () => {
    const s = fakeSupabase({ data: { store_group: 22, name: 'Iloilo' }, error: null })
    expect(await dmcGroupNo(s, 'd1')).toBe('22 (Iloilo)')
    expect(s.rpc).toHaveBeenCalledWith('store_group_label_for', { p_detachment_id: 'd1' })
    expect(s.from).not.toHaveBeenCalled()
  })
  it('number only when unnamed', async () => {
    expect(await dmcGroupNo(fakeSupabase({ data: { store_group: 22, name: null }, error: null }), 'd1')).toBe('22')
  })
  it('a failed read prints the number the branch row already gave, never a name (never blocks a DMC)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await dmcGroupNo(fakeSupabase({ data: null, error: { message: 'boom' } }), 'd1', 22)).toBe('22')
    expect(await dmcGroupNo(fakeSupabase({ data: null, error: { message: 'boom' } }), 'd1', null)).toBe('')
    expect(warn).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })
  it('a NULL result with no error (row missing or unreadable) also falls back to the passed number', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await dmcGroupNo(fakeSupabase({ data: null, error: null }), 'd1', 22)).toBe('22')
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
  it('blank when ungrouped or unknown', async () => {
    expect(await dmcGroupNo(fakeSupabase({ data: { store_group: null, name: null }, error: null }), 'd1')).toBe('')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await dmcGroupNo(fakeSupabase({ data: null, error: null }), 'd1')).toBe('')
    warn.mockRestore()
    const s = fakeSupabase({ data: null, error: null })
    expect(await dmcGroupNo(s, null)).toBe('')
    expect(s.rpc).not.toHaveBeenCalled()
  })
})
