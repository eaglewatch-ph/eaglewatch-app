// The Unlinked table's possible-match lookup. The fake below applies PostgREST's own filter semantics
// (`.in` is exact; `.or` of quoted `ilike` terms is case-insensitive, `\` escapes, `*` and `%` are wildcards)
// so a lookup that is not really case-insensitive, or builds a filter a code can break, fails here.
import { describe, it, expect } from 'vitest'
import { findEmployeesByClaimedCodes } from '../match-lookup'

type Emp = { id: string; guard_code: string | null; full_name: string }

function fakeSupabase(emps: Emp[], urls: string[] = [], failWith?: { message: string }) {
  const likeToRe = (p: string) => {
    let out = ''
    for (let i = 0; i < p.length; i++) {
      const c = p[i]
      if (c === '\\') out += (p[++i] ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      else if (c === '%' || c === '*') out += '.*'
      else if (c === '_') out += '.'
      else out += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
    return new RegExp(`^${out}$`, 'i')
  }
  // Splits `guard_code.ilike."v1",guard_code.ilike."v2"` on top-level commas, unescaping the quoted values.
  const parseOr = (s: string) => {
    const vals: string[] = []
    let i = 0
    while (i < s.length) {
      const prefix = 'guard_code.ilike."'
      if (!s.startsWith(prefix, i)) throw new Error(`malformed filter at ${i}: ${s}`)
      i += prefix.length
      let v = ''
      while (s[i] !== '"') {
        if (i >= s.length) throw new Error(`unterminated quote: ${s}`)
        if (s[i] === '\\') i++
        v += s[i++]
      }
      i++
      vals.push(v)
      if (i < s.length) { if (s[i] !== ',') throw new Error(`junk after term: ${s}`); i++ }
    }
    return vals
  }
  return {
    from: () => {
      let pick: (e: Emp) => boolean = () => true
      const b: any = {
        select: () => b,
        in: (_c: string, vals: string[]) => { urls.push(vals.join(',')); pick = (e) => vals.includes(e.guard_code ?? ''); return b },
        or: (s: string) => { urls.push(s); const res = parseOr(s).map(likeToRe); pick = (e) => res.some((r) => r.test(e.guard_code ?? '')); return b },
        then: (ok: (v: unknown) => unknown) => Promise.resolve(failWith ? { data: null, error: failWith } : { data: emps.filter(pick).slice(0, 1000) }).then(ok), // PostgREST's 1,000-row reply cap
      }
      return b
    },
  }
}

const emps: Emp[] = [
  { id: 'e1', guard_code: 'GC-001', full_name: 'Test Guard' },
  { id: 'e2', guard_code: 'GC-002', full_name: 'Other Guard' },
  { id: 'e3', guard_code: 'A,B)"\\x', full_name: 'Odd Code' },
]
const ids = async (codes: string[], list = emps) => (await findEmployeesByClaimedCodes(fakeSupabase(list), codes)).map((r) => r.id).sort()

describe('findEmployeesByClaimedCodes', () => {
  // Sign-up typed "gc-001" for employee "GC-001": the cell said "No employee with this code" while Manage → Link found them (#2914).
  it('finds the employee when the typed code differs only in case', async () => {
    expect(await ids(['gc-001', 'Gc-002'])).toEqual(['e1', 'e2'])
  })

  // A typed `%`, `_` or `*` must not turn the lookup into a wildcard that suggests someone else's account.
  it('does not let wildcard characters in a typed code match other employees', async () => {
    expect(await ids(['GC-%', 'gc-_01', 'gc-*'])).toEqual([])
  })

  // A typed code holding filter syntax must neither break the whole lookup (every match lost) nor widen it.
  it('treats commas, parentheses, quotes and backslashes in a typed code as plain text', async () => {
    expect(await ids(['a,b)"\\X', 'GC-001'])).toEqual(['e1', 'e3'])
  })

  // A sign-up typing "*" (PostgREST's wildcard) made its chunk match the whole table; the reply is cut at 1,000 rows, hiding other sign-ups' matches.
  it('a claimed code with "*" cannot hide the matches of other claimed codes', async () => {
    const filler = Array.from({ length: 1200 }, (_, i): Emp => ({ id: `f${i}`, guard_code: `ZZ-${i}`, full_name: 'Filler' }))
    expect(await ids(['*', 'gc-001'], [...filler, ...emps])).toContain('e1')
  })

  // The URL-length guard of the old `.in` chunking must survive: many codes, each request stays small.
  it('splits a long code list into several short requests', async () => {
    const urls: string[] = []
    const codes = Array.from({ length: 120 }, (_, i) => `gc-${String(i).padStart(3, '0')}`)
    const rows = await findEmployeesByClaimedCodes(fakeSupabase(emps, urls), codes)
    expect(rows.map((r) => r.id)).toContain('e1')
    expect(urls.length).toBeGreaterThan(3)
    expect(Math.max(...urls.map((u) => u.length))).toBeLessThan(1500)
  })

  // One sign-up typing tens of KB as its "guard code" made its chunk's request fail on every load, switching off the match column for every row.
  it('leaves an implausibly long claimed code out of the request, so the other codes still match', async () => {
    const urls: string[] = []
    const rows = await findEmployeesByClaimedCodes(fakeSupabase(emps, urls), ['x'.repeat(50_000), 'gc-001'])
    expect(rows.map((r) => r.id)).toEqual(['e1'])
    expect(Math.max(...urls.map((u) => u.length))).toBeLessThan(1500)
  })

  // A failed read of the claimed-code matches came back as [] and every Unlinked row read "No employee with this code".
  it("rejects when a chunk's read fails, instead of reading as no match", async () => {
    await expect(findEmployeesByClaimedCodes(fakeSupabase(emps, [], { message: 'boom' }), ['gc-001'])).rejects.toThrow()
  })
})
