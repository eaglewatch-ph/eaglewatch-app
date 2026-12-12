// PR B §6.2 oracle: each deleted wrapper (its recorded source, transpiled with the real
// helper in scope) prints exactly what the direct call that replaced it prints.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { formatPhtDateTime } from '../pht-datetime'
import { RENAME_B } from '../../../scripts/lib/pht-datetime-cases.mjs'

type W = { id: string; name: string; source: string; paramType: string; guard: 'falsy' | 'nullish' | 'none'; preset: Parameters<typeof formatPhtDateTime>[1]; overrides: { hour12?: false; timeZone?: 'UTC' }; fallback: string | null }
const man = JSON.parse(readFileSync(fileURLToPath(new URL('../../../scripts/codemods/datetime-wrappers.manifest.json', import.meta.url)), 'utf8')) as { count: number; wrappers: W[] }
const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('./pht-datetime.fixtures.json', import.meta.url)), 'utf8')) as { instants: { iso: string }[] }

// PR B §6.1 retired some presets the recorded wrapper sources name (e.g. 'mediumPadded'): both sides
// map them through RENAME_B so the B2 oracle still proves byte-exact inlining (manifest stays historical).
const renamed = (p: string) => ((RENAME_B as Record<string, string>)[p] ?? p) as Parameters<typeof formatPhtDateTime>[1]
const shim = (v: Parameters<typeof formatPhtDateTime>[0], p: string, o?: Parameters<typeof formatPhtDateTime>[2]) => formatPhtDateTime(v, renamed(p), o)

function oldWrapper(w: W): (v: unknown) => string {
  const js = ts.transpileModule(w.source.replace(/^export\s+/, ''), { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None } }).outputText
  return new Function('formatPhtDateTime', `${js}\nreturn ${w.name}`)(shim)
}
const inputsFor = (t: string) => {
  const xs: unknown[] = []
  if (/\bstring\b/.test(t)) xs.push(...fixture.instants.map((i) => i.iso), 'x')
  if (/\bDate\b/.test(t)) xs.push(...fixture.instants.map((i) => new Date(i.iso)), new Date('x'))
  if (/\bnull\b/.test(t)) xs.push(null)
  if (/\bundefined\b/.test(t) || /\?/.test(t)) xs.push(undefined)
  return xs
}

describe('deleted wrappers ≡ direct formatPhtDateTime calls', () => {
  it('manifest is non-empty and counted', () => {
    expect(man.wrappers.length).toBe(man.count)
    expect(man.wrappers.length).toBeGreaterThan(0)
  })
  it('byte-exact for every typed input', () => {
    const bad: string[] = []
    for (const w of man.wrappers) {
      const old = oldWrapper(w)
      const opts = { ...w.overrides, ...(w.fallback === null ? {} : { fallback: w.fallback }) }
      const xs = inputsFor(w.paramType)
      if (!xs.length) bad.push(`${w.id}: no inputs for type ${w.paramType}`)
      for (const x of xs) {
        const a = old(x)
        const b = formatPhtDateTime(x as string, renamed(w.preset), opts)
        if (a !== b) bad.push(`${w.id} ${String(x)}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`)
      }
    }
    expect(bad).toEqual([])
  })
  it('documented change: "" printed "Invalid Date" through a non-falsy-guarded wrapper, now prints the fallback', () => {
    for (const w of man.wrappers.filter((w) => w.guard !== 'falsy' && /\bstring\b/.test(w.paramType))) {
      expect(oldWrapper(w)('')).toBe('Invalid Date')
      expect(formatPhtDateTime('', renamed(w.preset), { ...w.overrides, ...(w.fallback === null ? {} : { fallback: w.fallback }) })).toBe(w.fallback ?? '—')
    }
  })
})
