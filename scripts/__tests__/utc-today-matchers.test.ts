import { describe, it, expect } from 'vitest'
import { findUtcTodayViolations } from '../lib/utc-today-matchers.mjs'

const scan = (src: string) => findUtcTodayViolations(src).map((v) => v.rule)

describe('utc-today matchers', () => {
  it('U1: direct no-arg Date sliced to a date', () => {
    expect(scan(`const t = new Date().toISOString().slice(0, 10)`)).toEqual(['U1'])
    expect(scan(`const t = new Date().toISOString().split('T')[0]`)).toEqual(['U1'])
    expect(scan(`const t = new Date().toISOString().split("T")[0]`)).toEqual(['U1'])
    expect(scan(`const t = new Date().toISOString().substring(0,10)`)).toEqual(['U1'])
    expect(scan(`const t = new Date(Date.now()).toJSON().slice(0, 10)`)).toEqual(['U1'])
  })
  it('U1: reports the 1-based line and the trimmed text', () => {
    expect(findUtcTodayViolations(`const a = 1\n  const t = new Date().toISOString().slice(0, 10)`)).toEqual([
      { line: 2, rule: 'U1', text: 'const t = new Date().toISOString().slice(0, 10)' },
    ])
  })
  it('U1: a full ISO timestamp (no date slice) is NOT flagged', () => {
    expect(scan(`const at = new Date().toISOString()`)).toEqual([])
    expect(scan(`const hm = new Date().toISOString().slice(11, 16)`)).toEqual([])
  })
  it('U2: shifted Date.now() without the PHT +8h offset', () => {
    expect(scan(`const c = new Date(Date.now() - 31 * 864e5).toISOString().slice(0, 10)`)).toEqual(['U2'])
    expect(scan(`const c = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)`)).toEqual(['U2'])
  })
  it('U2: every slice spelling, incl. split (capture-collision negative control)', () => {
    expect(scan(`const c = new Date(Date.now() - 30 * 864e5).toISOString().split('T')[0]`)).toEqual(['U2'])
    expect(scan(`const c = new Date(Date.now() - 30 * 864e5).toISOString().substring(0, 10)`)).toEqual(['U2'])
  })
  it('U2: a PHT word elsewhere on the line does NOT exempt', () => {
    expect(scan(`const c = new Date(Date.now() - 864e5).toISOString().slice(0, 10) // PHT_OFFSET`)).toEqual(['U2'])
  })
  it('U2: the +8h term must LEAD the arithmetic to exempt', () => {
    expect(scan(`new Date(Date.now() - 864e5 + 8 * 3600 * 1000).toISOString().slice(0, 10)`)).toEqual(['U2'])
  })
  it('U2: the PHT +8h idiom is NOT flagged, incl. PHT-yesterday', () => {
    expect(scan(`return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)`)).toEqual([])
    expect(scan(`new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)`)).toEqual([])
    expect(scan(`new Date(Date.now() + 8 * 3600 * 1000 - 864e5).toISOString().split('T')[0]`)).toEqual([])
    expect(scan(`new Date(Date.now() + PHT_OFFSET_MS).toISOString().slice(0, 10)`)).toEqual([])
  })
  it('U3: two-step — a now-Date local later sliced to a date', () => {
    const src = [`const d = new Date()`, `d.setDate(d.getDate() + 7)`, `return d.toISOString().slice(0, 10)`].join('\n')
    expect(scan(src)).toEqual(['U3'])
  })
  it('U3: follows a COPY of a now-Date (the decision-support.ts shape)', () => {
    const src = [
      `const today = new Date()`,
      `const cutoffs = [3, 6].map((m) => {`,
      `  const d = new Date(today); d.setMonth(d.getMonth() - m); return d.toISOString().slice(0, 10)`,
      `})`,
    ].join('\n')
    expect(scan(src)).toEqual(['U3'])
    expect(scan(`const a = new Date()\nlet b = new Date(a.getTime())\nconst c = new Date(b)\nc.toISOString().slice(0, 10)`)).toEqual(['U3'])
  })
  it('U3: var declarations count too', () => {
    expect(scan(`var d = new Date()\nreturn d.toISOString().slice(0, 10)`)).toEqual(['U3'])
  })
  it('U3: a copy of a STORED date is NOT flagged', () => {
    expect(scan(`const s = new Date(row.at)\nconst d = new Date(s)\nd.toISOString().slice(0, 10)`)).toEqual([])
  })
  it('U3: a local initialised from a stored value is NOT flagged', () => {
    const src = [`const d = new Date(row.created_at)`, `return d.toISOString().slice(0, 10)`].join('\n')
    expect(scan(src)).toEqual([])
  })
  it('U3: the variable name is matched on a word boundary', () => {
    const src = [`const d = new Date()`, `return created.toISOString().slice(0, 10)`].join('\n')
    expect(scan(src)).toEqual([])
  })
  it('U4: a calendar piece read off a now-Date (host zone = UTC on Vercel)', () => {
    expect(scan(`const y = new Date().getFullYear()`)).toEqual(['U4'])
    expect(scan(`const y = new Date().getUTCFullYear()`)).toEqual(['U4'])
    expect(scan(`const h = new Date(Date.now()).getHours()`)).toEqual(['U4'])
    const src = [`const now = new Date()`, `let y = now.getFullYear()`, `let m = now.getMonth() + 1`, `const dow = now.getDay()`].join('\n')
    expect(scan(src)).toEqual(['U4', 'U4', 'U4'])
  })
  it('U4: follows copies, like U3', () => {
    expect(scan(`const a = new Date()\nconst b = new Date(a)\nconst d = b.getDate()`)).toEqual(['U4'])
  })
  it('U4: self-arithmetic (v.setDate(v.getDate() - n)) is an INSTANT shift, NOT flagged', () => {
    expect(scan(`const since = new Date()\nsince.setDate(since.getDate() - 30)\nq.gte('created_at', since.toISOString())`)).toEqual([])
    expect(scan(`const d = new Date()\nd.setMonth(d.getMonth() - 3)`)).toEqual([])
    // …but a DIFFERENT piece on the same line is still a calendar read
    expect(scan(`const d = new Date()\nd.setDate(d.getDate() - (d.getDay() || 7))`)).toEqual(['U4'])
  })
  it('U4: a SHIFTED now-Date read off the host/UTC calendar', () => {
    expect(scan(`const y = new Date(Date.now() - 8 * 3600 * 1000).getUTCFullYear()`)).toEqual(['U4'])
    expect(scan(`const d = new Date(Date.now() - 864e5).getDate()`)).toEqual(['U4'])
    // +8h then a HOST-zone getter is only right when the host happens to be UTC
    expect(scan(`const h = new Date(Date.now() + 8 * 3600 * 1000).getHours()`)).toEqual(['U4'])
    // the correct idiom: +8h leading, then a UTC getter
    expect(scan(`const h = new Date(Date.now() + 8 * 3600 * 1000).getUTCHours()`)).toEqual([])
    expect(scan(`const dow = new Date(Date.now() + 8 * 3600 * 1000 - 864e5).getUTCDay()`)).toEqual([])
  })
  it('U4: pieces of a STORED or PHT-shifted date are NOT flagged', () => {
    expect(scan(`const b = new Date(pii.birth_date)\nconst y = b.getFullYear()`)).toEqual([])
    expect(scan(`const p = new Date(Date.now() + 8 * 3600 * 1000)\nconst h = p.getUTCHours()`)).toEqual([])
    expect(scan(`new Date(\`\${d}T12:00:00Z\`).getUTCDay()`)).toEqual([])
    expect(scan(`const t = new Date().getTime()`)).toEqual([])
  })
  it('stored timestamps and noon anchors are NOT flagged', () => {
    expect(scan(`new Date(row.created_at).toISOString().slice(0, 10)`)).toEqual([])
    expect(scan(`new Date(\`\${d}T12:00:00Z\`).toISOString().slice(0, 10)`)).toEqual([])
  })
  it('a commented-out site is NOT flagged', () => {
    expect(scan(`// const t = new Date().toISOString().slice(0, 10)`)).toEqual([])
    expect(scan(` * e.g. new Date().toISOString().slice(0, 10) is UTC`)).toEqual([])
  })
  it('opt-out needs a reason, same line or comment line above', () => {
    expect(scan(`new Date().toISOString().slice(0, 10) // utc-today-ok: UTC by contract (S3 key)`)).toEqual([])
    expect(scan(`// utc-today-ok: UTC by contract\nnew Date().toISOString().slice(0, 10)`)).toEqual([])
    expect(scan(`new Date().toISOString().slice(0, 10) // utc-today-ok:`)).toEqual(['U1'])
  })
  it('a reasonless opt-out is not rescued by the NEXT line (no newline in the reason gap)', () => {
    expect(scan(`// utc-today-ok:\n// some other comment\nnew Date().toISOString().slice(0, 10)`)).toEqual(['U1'])
    expect(scan(`// utc-today-ok:\nnew Date().toISOString().slice(0, 10)`)).toEqual(['U1'])
  })
  it('an opt-out on a NON-comment line above does not carry down', () => {
    expect(scan(`foo() // utc-today-ok: unrelated\nnew Date().toISOString().slice(0, 10)`)).toEqual(['U1'])
  })
  // Server pages read the clock through getRequestNow() (lib/datetime/request-now.ts,
  // lint:request-now). A Date built from it is still a now-Date in UTC — moving
  // 172 pages onto the helper must not move them out of this guard's sight.
  it('new Date(getRequestNow()) is a now-Date for U1, U3 and U4', () => {
    expect(scan(`const t = new Date(getRequestNow()).toISOString().slice(0, 10)`)).toEqual(['U1'])
    expect(scan(`const now = new Date(getRequestNow())\nconst t = now.toISOString().split('T')[0]`)).toEqual(['U3'])
    expect(scan(`const now = new Date(getRequestNow())\nconst y = now.getFullYear()`)).toEqual(['U4'])
    expect(scan(`const y = new Date(getRequestNow()).getMonth()`)).toEqual(['U4'])
  })
  it('a shifted getRequestNow() is judged like a shifted Date.now()', () => {
    expect(scan(`new Date(getRequestNow() - 30 * 864e5).toISOString().slice(0, 10)`)).toEqual(['U2'])
    expect(scan(`new Date(getRequestNow() + 8 * 3600 * 1000).toISOString().slice(0, 10)`)).toEqual([])
    expect(scan(`new Date(getRequestNow() - 864e5).getDate()`)).toEqual(['U4'])
  })
  it('a full ISO instant off getRequestNow() is NOT flagged', () => {
    expect(scan(`const nowIso = new Date(getRequestNow()).toISOString()`)).toEqual([])
  })
})

describe('utc-today matchers — a chain split across lines', () => {
  const one = (src: string) => findUtcTodayViolations(src)
  it('U1: new Date() .toISOString() .slice(0, 10) one call per line', () => {
    const src = `const t = new Date()\n  .toISOString()\n  .slice(0, 10)`
    expect(one(src)).toEqual([expect.objectContaining({ line: 1, rule: 'U1' })])
  })
  it('U1: split(\'T\')[0] and a Date(Date.now()) head, chain broken at different points', () => {
    expect(scan(`const t = new Date().toISOString()\n  .split('T')[0]`)).toEqual(['U1'])
    expect(scan(`const t = new Date(Date.now())\n  .toJSON()\n  .substring(0, 10)`)).toEqual(['U1'])
    expect(scan(`const t = new Date(\n).toISOString().slice(0, 10)`)).toEqual(['U1'])
    expect(scan(`const t = new Date().toISOString().slice(\n  0,\n  10,\n)`)).toEqual(['U1'])
  })
  it('U1: a trailing // comment between chain lines does not break the join', () => {
    expect(scan(`const t = new Date() // now\n  .toISOString()\n  .slice(0, 10)`)).toEqual(['U1'])
  })
  it('U2: a shifted Date.now() chain split across lines', () => {
    expect(scan(`const c = new Date(Date.now() - 30 * 864e5)\n  .toISOString()\n  .slice(0, 10)`)).toEqual(['U2'])
    expect(scan(`const c = new Date(Date.now() + 8 * 3600 * 1000)\n  .toISOString()\n  .slice(0, 10)`)).toEqual([])
  })
  it('U3: a tainted local sliced across lines', () => {
    expect(scan(`const now = new Date()\nconst d = now\n  .toISOString()\n  .slice(0, 10)`)).toEqual(['U3'])
  })
  it('U4: the calendar getter split from its now-Date, direct and via a local', () => {
    expect(scan(`const y = new Date()\n  .getFullYear()`)).toEqual(['U4'])
    expect(scan(`const m = new Date(Date.now())\n  .getMonth()`)).toEqual(['U4'])
    expect(scan(`const now = new Date()\nconst d = now\n  .getDate()`)).toEqual(['U4'])
    expect(scan(`const h = new Date(Date.now() + 8 * 3600 * 1000)\n  .getHours()`)).toEqual(['U4'])
  })
  it('U4: the PHT idiom split across lines is still exempt', () => {
    expect(scan(`const h = new Date(Date.now() + 8 * 3600 * 1000)\n  .getUTCHours()`)).toEqual([])
    expect(scan(`const now = new Date()\nnow\n  .setDate(now.getDate() - 7)`)).toEqual([])
  })
  it('does NOT flag noon-anchored dates or non-chains', () => {
    expect(scan(`const t = new Date(x + 'T12:00:00Z')\n  .toISOString()\n  .slice(0, 10)`)).toEqual([])
    expect(scan(`const t = new Date(iso)\n  .toISOString()\n  .slice(0, 10)`)).toEqual([])
    expect(scan(`const t = new Date(\`\${d}T12:00:00Z\`)\n  .toISOString()\n  .slice(0, 10)`)).toEqual([])
    expect(scan(`const t = new Date(Date.UTC(y, m, 1))\n  .toISOString()\n  .slice(0, 10)`)).toEqual([])
    expect(scan(`const a = new Date()\nconst b = foo\n  .toISOString()\n  .slice(0, 10)`)).toEqual([])
    expect(scan(`const at = new Date()\n  .toISOString()`)).toEqual([])
    expect(scan(`const hm = new Date()\n  .toISOString()\n  .slice(11, 16)`)).toEqual([])
  })
  it('does not glue a following statement onto a finished one', () => {
    expect(scan(`const a = new Date()\nconst s = x.toISOString().slice(0, 10)`)).toEqual([])
    expect(scan(`foo(new Date())\n.5`)).toEqual([])
  })
  it('opt-out on any line of the chain, or the comment line above its head', () => {
    expect(scan(`const t = new Date()\n  .toISOString()\n  .slice(0, 10) // utc-today-ok: log stamp`)).toEqual([])
    expect(scan(`// utc-today-ok: log stamp\nconst t = new Date()\n  .toISOString()\n  .slice(0, 10)`)).toEqual([])
    expect(scan(`const t = new Date() // utc-today-ok:\n  .toISOString()\n  .slice(0, 10)`)).toEqual(['U1'])
  })
  it('a commented-out chain is ignored', () => {
    expect(scan(`// const t = new Date()\n//   .toISOString()\n//   .slice(0, 10)`)).toEqual([])
  })
})

describe('utc-today matchers — chain joiner edge cases (review round)', () => {
  it('a trailing // comment holding an apostrophe/backtick does not defeat the join', () => {
    expect(scan(`const t = new Date() // today's stamp\n  .toISOString()\n  .slice(0, 10)`)).toEqual(['U1'])
    expect(scan('const t = new Date() // use `todayPHT` instead\n  .toISOString()\n  .slice(0, 10)')).toEqual(['U1'])
    expect(scan(`const t = new Date() // say "hi"\n  .toISOString()\n  .slice(0, 10)`)).toEqual(['U1'])
  })
  it('a // inside a string is not a comment (and a noon date stays clean)', () => {
    expect(scan(`const t = new Date(x + 'T12:00:00Z') // it's noon\n  .toISOString()\n  .slice(0, 10)`)).toEqual([])
    expect(scan(`const t = new Date(\`\${d}T12:00:00Z\`) // it's noon\n  .toISOString()\n  .slice(0, 10)`)).toEqual([])
    expect(scan(`const t = new Date('http://x') // it's a url\n  .toISOString()\n  .slice(0, 10)`)).toEqual([])
  })
  it('a full-line // comment between chain lines is skipped while joining', () => {
    expect(scan(`const t = new Date()\n  // UTC date\n  .toISOString()\n  // first ten chars\n  .slice(0, 10)`)).toEqual(['U1'])
    expect(scan(`const t = new Date()\n  /* why */\n  .toISOString()\n  .slice(0, 10)`)).toEqual(['U1'])
    expect(findUtcTodayViolations(`const t = new Date()\n  // note\n  .toISOString()\n  .slice(0, 10)`)).toEqual([
      expect.objectContaining({ line: 1, rule: 'U1' }),
    ])
  })
  it('a comment between statements does not glue them, and an opt-out in the gap applies', () => {
    expect(scan(`const a = new Date()\n// unrelated\nconst b = x.toISOString().slice(0, 10)`)).toEqual([])
    expect(scan(`const t = new Date(x)\n  // note\n  .toISOString()\n  .slice(0, 10)`)).toEqual([])
    expect(scan(`const t = new Date()\n  // utc-today-ok: log stamp\n  .toISOString()\n  .slice(0, 10)`)).toEqual([])
  })
  it('new Date( … ) whose argument wraps lines is joined whatever the argument holds', () => {
    expect(scan(`const c = new Date(\n  Date.now() - 30 * 864e5,\n).toISOString().slice(0, 10)`)).toEqual(['U2'])
    expect(scan(`const c = new Date(\n  Date.now() - 30 * 864e5,\n)\n  .toISOString()\n  .slice(0, 10)`)).toEqual(['U2'])
    expect(scan(`const y = new Date(\n  Date.now(),\n).getFullYear()`)).toEqual(['U4'])
  })
  it('a wrapped argument that is PHT-shifted, noon-anchored or not a now-Date stays clean', () => {
    expect(scan(`const c = new Date(\n  Date.now() + 8 * 3600 * 1000,\n).toISOString().slice(0, 10)`)).toEqual([])
    expect(scan(`const c = new Date(\n  \`\${d}T12:00:00Z\`,\n).toISOString().slice(0, 10)`)).toEqual([])
    expect(scan(`const c = foo(\n  new Date(y),\n).toISOString().slice(0, 10)`)).toEqual([])
    expect(scan(`const c = bar(\n  a,\n  b,\n)\nconst d = x.toISOString().slice(0, 10)`)).toEqual([])
  })
})
