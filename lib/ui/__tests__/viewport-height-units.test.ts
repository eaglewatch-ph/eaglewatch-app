// lib/ui/__tests__/viewport-height-units.test.ts
//
// Heights tied to the viewport use the dynamic unit (dvh), never vh /
// `h-screen`. Phones size 100vh as if their toolbar were hidden, so anything
// sized to it runs behind the toolbar while it shows: on 2026-10-08 the links
// under Security Assistant (the last group of the phone nav drawer) couldn't
// be reached — scrolling to them snapped back. The same bites every dialog
// capped at `max-h-[85vh]`: its bottom (often the Save button) sits under the
// toolbar.
//
// A source-text scan, like the other placement tests: the bug only exists on
// a real phone, so no render in jsdom or desktop Chromium can catch it.
// Comments are skipped. A genuine need (print, a desktop-only fixed layout)
// opts out in place with `vh-ok: <why>` on the line or the line above.
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const REPO = join(__dirname, '../../..')
const ROOTS = ['app', 'components', 'lib']

const BANNED = [
  /(?<![\w-])(?:min-|max-)?h-screen\b/, // Tailwind 100vh
  /(?<![\w-])(?:min-|max-)?h-\[[^\]\s]*\d(?:\.\d+)?vh\b[^\]\s]*\]/, // h-[85vh], max-h-[calc(100vh-4rem)]
]

function isComment(line: string): boolean {
  const t = line.trim()
  return t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('{/*')
}

/** `file:line  text` for every banned class outside comments and opt-outs. */
function findViewportHeightClasses(source: string, file: string): string[] {
  const lines = source.split('\n')
  const out: string[] = []
  lines.forEach((line, i) => {
    if (isComment(line)) return
    if (!BANNED.some((re) => re.test(line))) return
    if (line.includes('vh-ok:') || (lines[i - 1] ?? '').includes('vh-ok:')) return
    out.push(`${file}:${i + 1}  ${line.trim().slice(0, 120)}`)
  })
  return out
}

function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '__tests__' || e.name.startsWith('.')) continue
    const p = join(dir, e.name)
    if (e.isDirectory()) sourceFiles(p, acc)
    else if (/\.(tsx?|css)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) acc.push(p)
  }
  return acc
}

describe('viewport heights use dvh', () => {
  it('the matcher flags each banned shape and passes the dynamic ones', () => {
    for (const bad of ['h-screen', 'min-h-screen', 'md:max-h-screen', 'max-h-[85vh]', 'h-[72vh]', 'max-h-[calc(100vh-220px)]']) {
      expect(findViewportHeightClasses(`<div className="${bad}" />`, 'x.tsx'), bad).toHaveLength(1)
    }
    for (const ok of ['h-dvh', 'min-h-dvh', 'max-h-[85dvh]', 'max-h-[calc(100dvh-220px)]', 'w-screen', 'max-h-[85svh]']) {
      expect(findViewportHeightClasses(`<div className="${ok}" />`, 'x.tsx'), ok).toEqual([])
    }
    expect(findViewportHeightClasses('// h-screen in a comment', 'x.tsx')).toEqual([])
    expect(findViewportHeightClasses('// vh-ok: print layout\n<div className="h-screen" />', 'x.tsx')).toEqual([])
  })

  // A synchronous read of all of app/, components/ and lib/: ~0.27s alone, 7.6s in the load-55
  // full run of 2026-10-08 — disk + CPU contention, not this test's own work. Same reasoning
  // and limit as SCAN_TIMEOUT_MS in __tests__/rate-limit-enforcement.test.ts: only a hang
  // should fail it.
  it('no app / components / lib source sizes anything to vh', { timeout: 60_000 }, () => {
    const files = ROOTS.flatMap((r) => sourceFiles(join(REPO, r)))
    // Not blind: the walk really reached the source tree.
    expect(files.length).toBeGreaterThan(1000)
    const hits = files.flatMap((f) => findViewportHeightClasses(readFileSync(f, 'utf8'), relative(REPO, f)))
    expect(hits, 'use h-dvh / max-h-[NNdvh] (or mark `vh-ok: <why>`)').toEqual([])
  })
})
