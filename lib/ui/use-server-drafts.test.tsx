import { describe, expect, it } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useServerDrafts } from './use-server-drafts'

type S = { a: string; b: string }
const run = (server: S, token = 't1') => renderHook((p: { server: S; token: string }) => useServerDrafts(p.server, p.token), {
  initialProps: { server, token },
})

describe('useServerDrafts', () => {
  it('seeds the draft from the server', () => {
    const { result } = run({ a: '1', b: '2' })
    expect(result.current.draft).toEqual({ a: '1', b: '2' })
  })

  it('a field that matches the previous server value follows a new server value', () => {
    const { result, rerender } = run({ a: '1', b: '2' })
    rerender({ server: { a: '9', b: '2' }, token: 't2' })
    expect(result.current.draft).toEqual({ a: '9', b: '2' })
  })

  it('a dirty field keeps the draft while the others follow', async () => {
    const { result, rerender } = run({ a: '1', b: '2' })
    await act(async () => { result.current.setField('a', 'mine') })
    rerender({ server: { a: '9', b: '8' }, token: 't2' })
    expect(result.current.draft).toEqual({ a: 'mine', b: '8' })
  })

  it('an unchanged server keeps every draft (a new object with the same values is not a change)', async () => {
    const { result, rerender } = run({ a: '1', b: '2' })
    await act(async () => { result.current.setField('a', 'mine') })
    rerender({ server: { a: '1', b: '2' }, token: 't1' })
    expect(result.current.draft.a).toBe('mine')
  })

  it('after armReseed the next server config re-seeds every field, dirty or not, then returns to per-field', async () => {
    const { result, rerender } = run({ a: '1', b: '2' })
    await act(async () => { result.current.setField('a', 'mine'); result.current.setField('b', 'mine2') })
    await act(async () => { result.current.armReseed() })
    rerender({ server: { a: '1', b: '2' }, token: 't2' })   // only the token moved
    expect(result.current.draft).toEqual({ a: '1', b: '2' })
    await act(async () => { result.current.setField('a', 'again') })
    rerender({ server: { a: '5', b: '6' }, token: 't3' })
    expect(result.current.draft).toEqual({ a: 'again', b: '6' })
  })

  it('compares structured values (array of rows) by content', async () => {
    const { result, rerender } = renderHook((p: { rows: Array<{ n: number }> }) => useServerDrafts({ rows: p.rows }), {
      initialProps: { rows: [{ n: 1 }] },
    })
    rerender({ rows: [{ n: 1 }] })
    await act(async () => { result.current.setField('rows', [{ n: 7 }]) })
    rerender({ rows: [{ n: 1 }] })
    expect(result.current.draft.rows).toEqual([{ n: 7 }])
    rerender({ rows: [{ n: 2 }] })
    expect(result.current.draft.rows).toEqual([{ n: 7 }])
  })
})
