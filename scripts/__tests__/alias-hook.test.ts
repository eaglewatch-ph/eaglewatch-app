// scripts/alias-hook.mjs lets a bare-node script import the app's real helpers
// through the `@/*` alias. Its first version accepted any EXISTING path, and
// `lib/employees/` (a directory) sits beside `lib/employees.ts` — so
// `import('@/lib/employees')` resolved to the directory and died with EISDIR.
// tsc resolves the file; these pin that the hook does too.
import { describe, it, expect } from 'vitest'
import { join } from 'node:path'
import { resolveAlias, resolve } from '../alias-hook.mjs'

const ROOT = join(__dirname, '..', '..')

describe('alias-hook resolveAlias (real tree)', () => {
  it('picks lib/employees.ts, not the lib/employees/ directory beside it', () => {
    expect(resolveAlias('@/lib/employees')).toBe(join(ROOT, 'lib/employees.ts'))
  })

  it('resolves a module inside that same directory', () => {
    expect(resolveAlias('@/lib/employees/bulk-movements')).toBe(join(ROOT, 'lib/employees/bulk-movements.ts'))
  })

  it('accepts an explicit extension', () => {
    expect(resolveAlias('@/lib/employees.ts')).toBe(join(ROOT, 'lib/employees.ts'))
  })

  it('throws on a path that does not exist rather than guessing', () => {
    expect(() => resolveAlias('@/lib/definitely-not-a-module')).toThrow(/cannot resolve/)
  })
})

describe('alias-hook resolveAlias (synthetic tree)', () => {
  const files = (list: string[]) => (p: string) => list.includes(p)

  it('falls back to a directory index when no sibling file exists', () => {
    expect(resolveAlias('@/lib/x', '/r', files(['/r/lib/x/index.ts']))).toBe('/r/lib/x/index.ts')
  })

  it('prefers the sibling file over the directory index, as tsc does', () => {
    expect(resolveAlias('@/lib/x', '/r', files(['/r/lib/x.ts', '/r/lib/x/index.ts']))).toBe('/r/lib/x.ts')
  })

  it('prefers .ts over .js', () => {
    expect(resolveAlias('@/lib/x', '/r', files(['/r/lib/x.js', '/r/lib/x.ts']))).toBe('/r/lib/x.ts')
  })
})

describe('alias-hook resolve (the registered hook)', () => {
  it('short-circuits an @/ specifier to a file URL', () => {
    const out = resolve('@/lib/employees', {}, () => { throw new Error('next() must not run') })
    expect(out.shortCircuit).toBe(true)
    expect(out.url).toMatch(/\/lib\/employees\.ts$/)
  })

  it('hands every other specifier to the next resolver untouched', () => {
    const seen: string[] = []
    resolve('node:fs', { parentURL: 'x' }, (s: string) => { seen.push(s); return { url: 'node:fs' } })
    expect(seen).toEqual(['node:fs'])
  })
})
