// `await whenStreamSettled()` must never sit lexically inside an async transition
// (`startTransition(async () => { await whenStreamSettled(); … })`, or a
// useTransition starter such as `startCohort(async …)` / `start(async …)`).
//
// React 19 keeps an async transition "pending" until its async function returns, and
// every other transition on the page is entangled with it meanwhile (react-dom
// `entangleAsyncAction`): a wait of up to 10 s freezes Next's router refreshes and
// navigations, and the component's isPending disables its controls. Wait OUTSIDE:
//   void whenStreamSettled().then(() => { if (stale) return; startTransition(async () => { … }) })
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..', '..', '..')
const DIRS = ['app', 'components', 'lib']

/** Index just past the end of the string / template / comment starting at `i`, or `i` if none starts there. */
function skipLiteral(src: string, i: number): number {
  const c = src[i]
  if (c === '/' && src[i + 1] === '/') { const n = src.indexOf('\n', i); return n < 0 ? src.length : n }
  if (c === '/' && src[i + 1] === '*') { const n = src.indexOf('*/', i + 2); return n < 0 ? src.length : n + 2 }
  if (c === "'" || c === '"') {
    let j = i + 1
    while (j < src.length && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1
    return j + 1
  }
  if (c === '`') {
    let j = i + 1
    while (j < src.length && src[j] !== '`') {
      if (src[j] === '\\') { j += 2; continue }
      if (src[j] === '$' && src[j + 1] === '{') {
        let depth = 1
        j += 2
        while (j < src.length && depth > 0) {
          const k = skipLiteral(src, j)
          if (k !== j) { j = k; continue }
          if (src[j] === '{') depth++
          else if (src[j] === '}') depth--
          j++
        }
        continue
      }
      j++
    }
    return j + 1
  }
  return i
}

/** Source with comments and string contents blanked out (same length, so offsets line up). */
function blankLiterals(src: string): string {
  let out = ''
  for (let i = 0; i < src.length;) {
    const j = skipLiteral(src, i)
    if (j === i) { out += src[i]; i++; continue }
    const lit = src.slice(i, j)
    // Keep the delimiters of strings so call shapes survive; blank the rest.
    out += lit.replace(/[^\n]/g, ' ')
    i = j
  }
  return out
}

/** Every `await whenStreamSettled(` that sits inside a `start…(async …)` call; returns 1-based lines. */
export function findAwaitInTransition(src: string): number[] {
  const code = blankLiterals(src)
  const hits: number[] = []
  const starter = /\bstart\w*\s*\(\s*async\b/g
  for (let m = starter.exec(code); m; m = starter.exec(code)) {
    const open = code.indexOf('(', m.index)
    let depth = 0
    let end = open
    for (; end < code.length; end++) {
      if (code[end] === '(') depth++
      else if (code[end] === ')' && --depth === 0) break
    }
    const body = code.slice(open, end)
    const awaitRe = /\bawait\s+whenStreamSettled\s*\(/g
    for (let a = awaitRe.exec(body); a; a = awaitRe.exec(body)) {
      hits.push(code.slice(0, open + a.index).split('\n').length)
    }
  }
  return hits
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__' || name === '.next') continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) sourceFiles(p, out)
    else if (/\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.(ts|tsx)$/.test(name)) out.push(p)
  }
  return out
}

describe('findAwaitInTransition (the detector itself)', () => {
  it('catches the bad shape inside startTransition', () => {
    const bad = `startTransition(async () => {\n  await whenStreamSettled()\n  await go()\n})`
    expect(findAwaitInTransition(bad)).toEqual([2])
  })

  it('catches a useTransition starter such as startCohort and a bare start', () => {
    expect(findAwaitInTransition(`startCohort(async () => {\n  if (x) await whenStreamSettled()\n})`)).toEqual([2])
    expect(findAwaitInTransition(`start(async () => { await whenStreamSettled(); go() })`)).toEqual([1])
  })

  it('allows the fixed shape (wait outside, transition inside)', () => {
    const good = `void whenStreamSettled().then(() => {\n  if (stale) return\n  startTransition(async () => {\n    await fetchIt()\n  })\n})`
    expect(findAwaitInTransition(good)).toEqual([])
  })

  it('ignores the words in comments and strings, and awaits after the transition closes', () => {
    const ok = `startTransition(async () => {\n  // await whenStreamSettled() lives outside\n  log('await whenStreamSettled()')\n})\nasync function f() { await whenStreamSettled() }`
    expect(findAwaitInTransition(ok)).toEqual([])
  })
})

describe('stream wait stays outside async transitions', () => {
  it('no non-test file awaits whenStreamSettled() inside start…(async …)', () => {
    const files = DIRS.flatMap((d) => sourceFiles(join(ROOT, d)))
    // Guard against a scan that silently went blind.
    expect(files.length).toBeGreaterThan(500)
    expect(files.some((f) => readFileSync(f, 'utf8').includes('whenStreamSettled'))).toBe(true)
    const offenders = files.flatMap((f) => {
      const src = readFileSync(f, 'utf8')
      if (!src.includes('whenStreamSettled')) return []
      return findAwaitInTransition(src).map((line) => `${relative(ROOT, f)}:${line}`)
    })
    expect(offenders).toEqual([])
  })
})
