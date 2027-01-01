import { describe, expect, it, vi } from 'vitest'
import { loadProfileNames, profileName } from '../profile-names'

// A minimal thenable stand-in for the PostgREST builder: select().in().order().range() -> { data, error }.
function fakeSupabase(rowsFor: (chunk: string[]) => unknown[], error: unknown = null) {
  const inCalls: string[][] = []
  const from = vi.fn(() => {
    let chunk: string[] = []
    let cols: string[] = []
    const b: Record<string, unknown> = {}
    b.select = (list: string) => { cols = list.split(',').map((c) => c.trim()); return b }
    b.in = (_col: string, ids: string[]) => { chunk = ids; inCalls.push(ids); return b }
    b.order = () => b
    b.range = () => b
    b.then = (res: (v: unknown) => unknown) => res({
      data: error ? null : (rowsFor(chunk) as Record<string, unknown>[]).map((r) => Object.fromEntries(cols.map((c) => [c, r[c] ?? null]))),
      error,
    })
    return b
  })
  return { client: { from }, from, inCalls }
}

describe('loadProfileNames', () => {
  it('maps ids to full_name, dedupes ids and ignores null/undefined', async () => {
    const { client, inCalls } = fakeSupabase((c) => c.map((id) => ({ id, full_name: id === 'u2' ? null : `Name ${id}` })))
    const map = await loadProfileNames(client, ['u1', 'u2', 'u1', null, undefined])
    expect(map.get('u1')).toBe('Name u1')
    expect(map.get('u2')).toBeNull()
    expect(map.has('u3')).toBe(false)
    expect(inCalls).toEqual([['u1', 'u2']])
  })

  it('shows first + last for a profile with no full_name, and null only when there is no name at all', async () => {
    const rows = [
      { id: 'u1', full_name: 'Full Name', first_name: 'Other', last_name: 'Parts' },
      { id: 'u2', full_name: null, first_name: 'Sample', last_name: 'Person' },
      { id: 'u3', full_name: '  ', first_name: null, last_name: null },
    ]
    const { client } = fakeSupabase(() => rows)
    const map = await loadProfileNames(client, ['u1', 'u2', 'u3'])
    expect([...map]).toEqual([['u1', 'Full Name'], ['u2', 'Sample Person'], ['u3', null]])
  })

  it('does not query for an empty id list', async () => {
    const { client, from } = fakeSupabase(() => [])
    expect((await loadProfileNames(client, [null])).size).toBe(0)
    expect(from).not.toHaveBeenCalled()
  })

  it('chunks 120 ids so no request carries 100+ of them', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `u${i}`)
    const { client, inCalls } = fakeSupabase((c) => c.map((id) => ({ id, full_name: id })))
    const map = await loadProfileNames(client, ids)
    expect(map.size).toBe(120)
    expect(Math.max(...inCalls.map((c) => c.length))).toBeLessThan(100)
  })

  it('logs and returns an empty map when the read fails', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = fakeSupabase(() => [], { message: 'boom', code: 'X' })
    const map = await loadProfileNames(client, ['u1'])
    expect(map.size).toBe(0)
    expect(spy).toHaveBeenCalledTimes(1)
    spy.mockRestore()
  })
})

describe('profileName', () => {
  it('composes first and last name when full_name is missing or blank', () => {
    expect(profileName({ full_name: null, first_name: ' Sample ', last_name: 'Person' })).toBe('Sample Person')
    expect(profileName({ full_name: '  ', first_name: null, last_name: 'Person' })).toBe('Person')
  })

  it('keeps full_name ahead of the name parts', () => {
    expect(profileName({ full_name: 'Shown Name', first_name: 'Sample', last_name: 'Person' })).toBe('Shown Name')
  })

  it('answers null when there is no name at all, so each screen keeps its own fallback', () => {
    expect(profileName({ full_name: null, first_name: ' ', last_name: null })).toBeNull()
    expect(profileName(undefined)).toBeNull()
  })
})
