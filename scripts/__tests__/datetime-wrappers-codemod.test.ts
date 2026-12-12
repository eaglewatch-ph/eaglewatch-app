import { describe, it, expect } from 'vitest'
import ts from 'typescript'
import { planWrappers, applyPlan } from '../codemods/datetime-wrappers.mjs'

function programOf(files: Record<string, string>) {
  const opts: ts.CompilerOptions = { strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve, noEmit: true, baseUrl: '.', paths: { '@/*': ['./*'] } }
  const host = ts.createCompilerHost(opts)
  host.getSourceFile = (name, lv) => (files[name] !== undefined ? ts.createSourceFile(name, files[name], lv, true) : undefined)
  host.fileExists = (n) => files[n] !== undefined
  host.readFile = (n) => files[n]
  return ts.createProgram(Object.keys(files), opts, host)
}
const HELPER = `export type PhtDateTimePreset = 'medium' | 'mediumPadded' | 'numeric'\nexport function formatPhtDateTime(v: Date | number | string | null | undefined, p: PhtDateTimePreset, o?: { hour12?: boolean; timeZone?: 'Asia/Manila' | 'UTC'; fallback?: string }): string { return '' }\n`
const IMP = `import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'\n`
const run = (files: Record<string, string>) => {
  const all = { 'lib/datetime/pht-datetime.ts': HELPER, ...files }
  const plan = planWrappers(programOf(all), Object.keys(files))
  return { plan, out: applyPlan(plan, (f: string) => all[f as keyof typeof all]) as Record<string, string | undefined> }
}

describe('datetime-wrappers codemod', () => {
  it('inlines an unguarded wrapper and deletes it', () => {
    const { plan, out } = run({ 'app/a.tsx': `${IMP}function fmt(iso: string) {\n  return formatPhtDateTime(new Date(iso), 'medium')\n}\nexport const x = (r: { at: string }) => fmt(r.at)\n` })
    expect(plan.wrappers.map((w: { name: string; guard?: string }) => [w.name, w.guard])).toEqual([['fmt', 'none']])
    expect(out['app/a.tsx']).toBe(`${IMP}export const x = (r: { at: string }) => formatPhtDateTime(r.at, 'medium')\n`)
  })
  it('passes the wrapper literal as fallback (falsy guard, "" literal)', () => {
    const { out } = run({ 'app/a.tsx': `${IMP}const fmt = (iso: string | null): string => {\n  if (!iso) return ''\n  return formatPhtDateTime(new Date(iso), 'mediumPadded', { hour12: false })\n}\nexport const y = fmt(null)\n` })
    expect(out['app/a.tsx']).toContain(`export const y = formatPhtDateTime(null, 'mediumPadded', { hour12: false, fallback: '' })`)
    expect(out['app/a.tsx']).not.toContain('const fmt')
  })
  it('omits fallback when the literal is "—" (conditional form)', () => {
    const { out } = run({ 'app/a.tsx': `${IMP}function f(v: string | null) { return v ? formatPhtDateTime(v, 'medium') : '—' }\nexport const z = f('2026-10-04T12:05:09Z')\n` })
    expect(out['app/a.tsx']).toContain(`export const z = formatPhtDateTime('2026-10-04T12:05:09Z', 'medium')`)
  })
  it('rewrites cross-file callers and their imports (exported wrapper)', () => {
    const { out } = run({
      'lib/movements/format.ts': `${IMP}export function fmtDateTime(iso: string): string {\n  return formatPhtDateTime(new Date(iso), 'mediumPadded')\n}\nexport const other = 1\n`,
      'app/b.tsx': `import { fmtDateTime, other } from '@/lib/movements/format'\nexport const s = fmtDateTime('x') + other\n`,
      'app/c.tsx': `import { fmtDateTime } from '@/lib/movements/format'\nexport const t = fmtDateTime('y')\n`,
    })
    expect(out['lib/movements/format.ts']).not.toContain('fmtDateTime')
    expect(out['app/b.tsx']).toBe(`import { other } from '@/lib/movements/format'\nimport { formatPhtDateTime } from '@/lib/datetime/pht-datetime'\nexport const s = formatPhtDateTime('x', 'mediumPadded') + other\n`)
    expect(out['app/c.tsx']).toBe(`import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'\nexport const t = formatPhtDateTime('y', 'mediumPadded')\n`)
  })
  it('keeps a wrapper used as a value', () => {
    const { plan, out } = run({ 'app/a.tsx': `${IMP}function fmt(iso: string) { return formatPhtDateTime(iso, 'medium') }\nexport const xs = ['a'].map(fmt)\n` })
    expect(plan.kept).toEqual([expect.objectContaining({ reason: expect.stringMatching(/used as a value/) })])
    expect(out['app/a.tsx']).toBeUndefined()
  })
  it('refuses a falsy guard on a number param', () => {
    const { plan } = run({ 'app/a.tsx': `${IMP}function fmt(ms: number | null) { if (!ms) return '—'; return formatPhtDateTime(ms, 'medium') }\nexport const a = fmt(0)\n` })
    expect(plan.kept[0].reason).toMatch(/number/)
  })
  it('keeps anything that does more than guard + format', () => {
    const { plan } = run({ 'app/a.tsx': `${IMP}function fmt(iso: string) { const d = new Date(iso); if (isNaN(d.getTime())) return '—'; return formatPhtDateTime(d, 'medium') }\nexport const a = fmt('x')\n` })
    expect(plan.wrappers).toEqual([])
    expect(plan.kept[0].reason).toMatch(/guard/)
  })
  it('keeps an unguarded wrapper whose param admits null (output for null would change)', () => {
    const { plan } = run({ 'app/a.tsx': `${IMP}function fmt(iso: string | null) { return formatPhtDateTime(new Date(iso as string), 'medium') }\nexport const a = fmt(null)\n` })
    expect(plan.wrappers).toEqual([])
    expect(plan.kept[0].reason).toMatch(/nullable/)
  })
  it('never touches lib/datetime/ helpers', () => {
    const { plan } = run({ 'lib/datetime/pht.ts': `import { formatPhtDateTime } from './pht-datetime'\nexport function phtIso2(v: string) { return formatPhtDateTime(v, 'numeric', { hour12: false }) }\nexport const q = phtIso2('a')\n` })
    expect(plan.wrappers).toEqual([])
  })
  it('keeps a UTC-pinned wrapper (the pin documents a pre-shifted wall-clock input)', () => {
    const { plan, out } = run({ 'app/a.tsx': `${IMP}function fmtShifted(iso: string) { return formatPhtDateTime(iso, 'medium', { timeZone: 'UTC' }) }\nexport const a = fmtShifted('2026-10-04T12:05:09Z')\n` })
    expect(plan.wrappers).toEqual([])
    expect(plan.kept).toEqual([expect.objectContaining({ reason: expect.stringMatching(/UTC pin/) })])
    expect(out['app/a.tsx']).toBeUndefined()
  })
  it('keeps a wrapper imported under an alias (callers would be missed)', () => {
    const { plan } = run({
      'lib/f.ts': `${IMP}export function fmt(iso: string) { return formatPhtDateTime(iso, 'medium') }\n`,
      'app/a.tsx': `import { fmt as f } from '@/lib/f'\nexport const a = f('x')\n`,
    })
    expect(plan.wrappers).toEqual([])
    expect(plan.kept[0].reason).toMatch(/alias/)
  })
  it('removes only the wrapper from a multi-name import and keeps the rest intact', () => {
    const { out } = run({
      'lib/f.ts': `${IMP}export function fmt(iso: string) { return formatPhtDateTime(iso, 'medium') }\nexport function gmt(iso: string) { return formatPhtDateTime(iso, 'numeric') }\n`,
      'app/a.tsx': `import { fmt, gmt, other } from '@/lib/f'\nexport const a = fmt('x') + gmt('y') + other\n`,
    })
    expect(out['app/a.tsx']).toBe(`import { other } from '@/lib/f'\nimport { formatPhtDateTime } from '@/lib/datetime/pht-datetime'\nexport const a = formatPhtDateTime('x', 'medium') + formatPhtDateTime('y', 'numeric') + other\n`)
  })
})
