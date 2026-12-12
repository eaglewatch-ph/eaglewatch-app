import { describe, expect, it } from 'vitest'
import { kindOptedOut, optedOutKinds, readOptedOutUserIds } from '../kind-opt-out'

describe('kindOptedOut', () => {
  it('true only for an optional kind whose pref is exactly false', () => {
    expect(kindOptedOut({ 'sa_payroll.period_digest': false }, 'sa_payroll.period_digest')).toBe(true)
  })
  it('a mandatory kind is never opted out, whatever the blob says', () => {
    expect(kindOptedOut({ 'dar.deadline_missed': false }, 'dar.deadline_missed')).toBe(false)
  })
  it('true, missing, null, undefined and non-boolean values are not opt-outs', () => {
    expect(kindOptedOut({ 'sa_payroll.period_digest': true }, 'sa_payroll.period_digest')).toBe(false)
    expect(kindOptedOut({}, 'sa_payroll.period_digest')).toBe(false)
    expect(kindOptedOut(null, 'sa_payroll.period_digest')).toBe(false)
    expect(kindOptedOut(undefined, 'sa_payroll.period_digest')).toBe(false)
    expect(kindOptedOut({ 'sa_payroll.period_digest': 'false' }, 'sa_payroll.period_digest')).toBe(false)
  })
  it('an unknown kind is not an opt-out', () => {
    expect(kindOptedOut({ 'not.a.kind': false }, 'not.a.kind')).toBe(false)
  })
})

describe('optedOutKinds', () => {
  it('lists only optional kinds switched off', () => {
    expect(optedOutKinds({ 'sa_payroll.period_digest': false, 'dar.deadline_missed': false, 'idof.accounting_notice': true }))
      .toEqual(['sa_payroll.period_digest'])
    expect(optedOutKinds(null)).toEqual([])
  })
})

describe('readOptedOutUserIds (strict)', () => {
  type Res = { data: unknown; error?: unknown; status?: number }
  // `in` receives the requested ids and answers only for them (a mock that ignores the ids would hide chunking bugs)
  const client = (rows: { user_id: string; prefs: unknown }[], override?: (ids: string[]) => Promise<Res>) => ({
    from: () => ({ select: () => ({ in: async (_col: string, ids: string[]) =>
      override ? override(ids) : ({ data: rows.filter((r) => ids.includes(r.user_id)), error: null } as Res) }) }),
  })
  const KIND = 'training.invite_sent'

  it('returns the users whose prefs switch the optional kind off, as a KNOWN set', async () => {
    const c = client([
      { user_id: 'a', prefs: { [KIND]: false } },
      { user_id: 'b', prefs: {} },
      { user_id: 'c', prefs: null },
    ])
    const r = await readOptedOutUserIds(c, ['a', 'b', 'c'], KIND)
    expect(r).toEqual({ known: true, ids: new Set(['a']) })
  })
  it('a user with no prefs row at all is simply not opted out (a missing row is a real answer)', async () => {
    const r = await readOptedOutUserIds(client([]), ['a'], KIND)
    expect(r).toEqual({ known: true, ids: new Set() })
  })
  it('a mandatory kind never reads the table and is a known empty set', async () => {
    let reads = 0
    const c = { from: () => { reads++; return { select: () => ({ in: async () => ({ data: [], error: null }) }) } } }
    expect(await readOptedOutUserIds(c, ['a'], 'dar.deadline_missed')).toEqual({ known: true, ids: new Set() })
    expect(reads).toBe(0)
  })
  it.each([
    ['a returned error', () => Promise.resolve({ data: null, error: { code: 'XX000', message: 'boom' } })],
    ['a status-0 network failure', () => Promise.resolve({ data: null, error: { message: 'fetch failed' }, status: 0 })],
    ['status 0 without an error object', () => Promise.resolve({ data: null, error: null, status: 0 })],
    ['no data and no error', () => Promise.resolve({ data: null, error: null })],
    ['a rejected request', () => Promise.reject(new Error('boom'))],
    ['a synchronously thrown error', () => { throw new Error('boom') }],
  ])('%s is UNKNOWN, not "nobody opted out"', async (_name, fail) => {
    expect(await readOptedOutUserIds(client([], fail as () => Promise<Res>), ['a'], KIND)).toEqual({ known: false })
  })
  it('one failed chunk among several makes the whole read unknown (never a partial set)', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `u${i}`)
    let call = 0
    const c = client([], async (chunk) => (++call === 2
      ? { data: null, error: { code: 'XX000' } }
      : { data: chunk.map((u) => ({ user_id: u, prefs: { [KIND]: false } })), error: null }))
    expect(await readOptedOutUserIds(c, ids, KIND)).toEqual({ known: false })
  })
  it('more than one chunk of ids is read in chunks of at most 50 (h12) and every id is covered', async () => {
    const sizes: number[] = []
    const c = client([], async (chunk) => { sizes.push(chunk.length); return { data: [], error: null } })
    const r = await readOptedOutUserIds(c, Array.from({ length: 120 }, (_, i) => `u${i}`), KIND)
    expect(r).toEqual({ known: true, ids: new Set() })
    expect(Math.max(...sizes)).toBeLessThanOrEqual(50)
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(120)
  })
})
