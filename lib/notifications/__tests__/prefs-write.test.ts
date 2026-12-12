// lib/notifications/__tests__/prefs-write.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeNotificationPrefsMerged, type StoredPrefsRow } from '../prefs-write'

type Row = StoredPrefsRow & { updated_at: string }
const rowA: Row = { prefs: { a: false }, channel_email: true, phone_number: null, updated_at: '2026-11-12T01:00:00.000+00:00' }
const rowB: Row = { prefs: { a: false, b: false }, channel_email: true, phone_number: null, updated_at: '2026-11-12T01:00:05.000+00:00' }

// A scripted client: each read pops the next answer; each write pops the next answer and records its filters.
function makeClient(reads: unknown[], writes: unknown[]) {
  const calls = { update: [] as unknown[], insert: [] as unknown[], eq: [] as [string, unknown][] }
  const sb = {
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => { const r = reads.shift(); if (r instanceof Error) throw r; return r } }) }),
      update: (cols: unknown) => {
        calls.update.push(cols)
        const chain = {
          eq: (col: string, v: unknown) => { calls.eq.push([col, v]); return chain },
          select: async () => writes.shift(),
        }
        return chain
      },
      insert: async (cols: unknown) => { calls.insert.push(cols); return writes.shift() },
    }),
  }
  return { sb, calls }
}

const build = (stored: StoredPrefsRow | null) => ({ prefs: { ...(stored?.prefs as Record<string, boolean> | undefined), c: false } })

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => { vi.useRealTimers() })

describe('writeNotificationPrefsMerged', () => {
  it('update path: writes only against the version it read', async () => {
    const { sb, calls } = makeClient([{ data: rowA, error: null }], [{ data: [{ user_id: 'u1' }], error: null }])
    const res = await writeNotificationPrefsMerged(sb, 'u1', build)
    expect(res).toEqual({ ok: true })
    expect(calls.eq).toEqual([['user_id', 'u1'], ['updated_at', rowA.updated_at]])
    expect((calls.update[0] as { prefs: unknown }).prefs).toEqual({ a: false, c: false })
    expect(typeof (calls.update[0] as { updated_at: unknown }).updated_at).toBe('string')
    expect(calls.insert).toEqual([])
  })

  it('a 0-row update is a conflict: re-reads, and the retry merges onto the NEWER stored row', async () => {
    const { sb, calls } = makeClient(
      [{ data: rowA, error: null }, { data: rowB, error: null }],
      [{ data: [], error: null }, { data: [{ user_id: 'u1' }], error: null }],
    )
    const res = await writeNotificationPrefsMerged(sb, 'u1', build)
    expect(res).toEqual({ ok: true })
    expect(calls.update).toHaveLength(2)
    expect((calls.update[0] as { prefs: unknown }).prefs).toEqual({ a: false, c: false })
    expect((calls.update[1] as { prefs: unknown }).prefs).toEqual({ a: false, b: false, c: false })
    expect(calls.eq[3]).toEqual(['updated_at', rowB.updated_at])
  })

  it('insert path when there is no row yet', async () => {
    const { sb, calls } = makeClient([{ data: null, error: null }], [{ error: null }])
    const res = await writeNotificationPrefsMerged(sb, 'u1', build)
    expect(res).toEqual({ ok: true })
    expect(calls.insert).toHaveLength(1)
    expect(calls.insert[0]).toMatchObject({ user_id: 'u1', prefs: { c: false } })
    expect(calls.update).toEqual([])
  })

  it('a 23505 on insert is a conflict: re-reads the row the other writer made and updates it', async () => {
    const { sb, calls } = makeClient(
      [{ data: null, error: null }, { data: rowA, error: null }],
      [{ error: { code: '23505' } }, { data: [{ user_id: 'u1' }], error: null }],
    )
    const res = await writeNotificationPrefsMerged(sb, 'u1', build)
    expect(res).toEqual({ ok: true })
    expect(calls.insert).toHaveLength(1)
    expect((calls.update[0] as { prefs: unknown }).prefs).toEqual({ a: false, c: false })
  })

  it.each([
    ['a returned error', { data: null, error: { message: 'boom-secret' } }],
    ['a status-0 failure', { data: null, error: null, status: 0 }],
    ['a rejected request', new Error('boom-secret')],
  ])('%s on the read: reason read, nothing written, build never runs', async (_n, read) => {
    const { sb, calls } = makeClient([read], [])
    const b = vi.fn(build)
    const res = await writeNotificationPrefsMerged(sb, 'u1', b)
    expect(res).toEqual({ ok: false, reason: 'read' })
    expect(b).not.toHaveBeenCalled()
    expect(calls.update).toEqual([])
    expect(calls.insert).toEqual([])
    expect(JSON.stringify((console.error as unknown as { mock: { calls: unknown[] } }).mock.calls)).not.toContain('boom-secret')
  })

  it('gives up with reason conflict after the attempts are used up', async () => {
    const { sb, calls } = makeClient(
      [{ data: rowA, error: null }, { data: rowA, error: null }, { data: rowA, error: null }],
      [{ data: [], error: null }, { data: [], error: null }, { data: [], error: null }],
    )
    const res = await writeNotificationPrefsMerged(sb, 'u1', build)
    expect(res).toEqual({ ok: false, reason: 'conflict' })
    expect(calls.update).toHaveLength(3)
  })

  it('honours a custom attempts count', async () => {
    const { sb, calls } = makeClient([{ data: rowA, error: null }], [{ data: [], error: null }])
    expect(await writeNotificationPrefsMerged(sb, 'u1', build, { attempts: 1 })).toEqual({ ok: false, reason: 'conflict' })
    expect(calls.update).toHaveLength(1)
  })

  it('any other write error is reason write, with the error handed back and no retry', async () => {
    const err = { code: '42501', message: 'denied' }
    const { sb, calls } = makeClient([{ data: rowA, error: null }], [{ data: null, error: err }])
    const res = await writeNotificationPrefsMerged(sb, 'u1', build)
    expect(res).toEqual({ ok: false, reason: 'write', error: err })
    expect(calls.update).toHaveLength(1)
  })

  it('a non-23505 insert error is reason write', async () => {
    const err = { code: '42501' }
    const { sb } = makeClient([{ data: null, error: null }], [{ error: err }])
    expect(await writeNotificationPrefsMerged(sb, 'u1', build)).toEqual({ ok: false, reason: 'write', error: err })
  })

  it('build returning null refuses without writing', async () => {
    const { sb, calls } = makeClient([{ data: rowA, error: null }], [])
    expect(await writeNotificationPrefsMerged(sb, 'u1', () => null)).toEqual({ ok: false, reason: 'refused' })
    expect(calls.update).toEqual([])
  })
})

describe('writeNotificationPrefsMerged: the written version strictly advances', () => {
  // A stateful table: a read returns a snapshot of the row at call time, an update only applies when its updated_at filter equals the row's CURRENT value.
  function makeTable(initial: Row) {
    let row = { ...initial }
    const sb = {
      from: () => ({
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { ...row }, error: null }) }) }),
        update: (cols: Partial<Row>) => {
          let at: unknown
          const chain = {
            eq: (col: string, v: unknown) => { if (col === 'updated_at') at = v; return chain },
            select: async () => {
              await Promise.resolve()
              if (at !== row.updated_at) return { data: [], error: null }
              row = { ...row, ...cols } as Row
              return { data: [{ user_id: 'u1' }], error: null }
            },
          }
          return chain
        },
      }),
    }
    return { sb, get row() { return row } }
  }
  const buildKey = (key: string) => (stored: StoredPrefsRow | null) => ({ prefs: { ...(stored?.prefs as Record<string, boolean> | undefined), [key]: false } })

  it.each([
    ['the clock equals the stored version', '2026-11-12T01:00:00.000Z', '2026-11-12T01:00:00.000Z'],
    ['the clock is behind the stored version', '2026-11-12T01:00:00.000Z', '2026-11-12T00:59:50.000Z'],
  ])('two writers that read the same row both land when %s', async (_n, stored, now) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(now))
    const t = makeTable({ prefs: {}, channel_email: true, phone_number: null, updated_at: stored })
    const [a, b] = await Promise.all([
      writeNotificationPrefsMerged(t.sb, 'u1', buildKey('x')),
      writeNotificationPrefsMerged(t.sb, 'u1', buildKey('y')),
    ])
    expect(a).toEqual({ ok: true })
    expect(b).toEqual({ ok: true })
    expect(t.row.prefs).toEqual({ x: false, y: false })
    expect(Date.parse(t.row.updated_at)).toBeGreaterThan(Date.parse(stored))
  })

  it('writes a value above a stored version that carries sub-millisecond digits', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-12T01:00:00.000Z'))
    const stored = '2026-11-12T01:00:00.123456+00:00'
    const { sb, calls } = makeClient([{ data: { ...rowA, updated_at: stored }, error: null }], [{ data: [{ user_id: 'u1' }], error: null }])
    expect(await writeNotificationPrefsMerged(sb, 'u1', build)).toEqual({ ok: true })
    const written = (calls.update[0] as { updated_at: string }).updated_at
    expect(Date.parse(written)).toBe(Date.parse('2026-11-12T01:00:00.124Z'))
    expect(Date.parse(written)).toBeGreaterThan(Date.parse('2026-11-12T01:00:00.123999Z'))
  })

  it('falls back to the clock when the stored version does not parse', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-12T02:00:00.000Z'))
    const { sb, calls } = makeClient([{ data: { ...rowA, updated_at: 'not-a-date' }, error: null }], [{ data: [{ user_id: 'u1' }], error: null }])
    expect(await writeNotificationPrefsMerged(sb, 'u1', build)).toEqual({ ok: true })
    expect((calls.update[0] as { updated_at: string }).updated_at).toBe('2026-11-12T02:00:00.000Z')
  })
})

describe('writeNotificationPrefsMerged: a status-0 answer is not a saved write', () => {
  it('insert path: { error: null, status: 0 } is reason write', async () => {
    const { sb } = makeClient([{ data: null, error: null }], [{ error: null, status: 0 }])
    const res = await writeNotificationPrefsMerged(sb, 'u1', build)
    expect(res).toMatchObject({ ok: false, reason: 'write' })
  })

  it('update path: { data: null, error: null, status: 0 } is reason write, not a retried conflict', async () => {
    const { sb, calls } = makeClient([{ data: rowA, error: null }], [{ data: null, error: null, status: 0 }])
    const res = await writeNotificationPrefsMerged(sb, 'u1', build)
    expect(res).toMatchObject({ ok: false, reason: 'write' })
    expect(calls.update).toHaveLength(1)
  })

  it('update path: status 0 wins even if data is present', async () => {
    const { sb } = makeClient([{ data: rowA, error: null }], [{ data: [{ user_id: 'u1' }], error: null, status: 0 }])
    expect(await writeNotificationPrefsMerged(sb, 'u1', build)).toMatchObject({ ok: false, reason: 'write' })
  })
})
