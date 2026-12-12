// A 'use client' file must not reach server-only code through its import graph. `next dev` (Turbopack) answers a page whose client
// bundle pulls in lib/supabase/server, next/headers or next/cache with HTTP 500, and neither typecheck nor a jsdom unit test sees it
// (PR 4b: BorrowedView -> return-borrowed -> status-transitions). This walks the static value-import graph from each client entry and
// fails on any reachable server module. Server-action files ('use server' first statement) are legal imports from a client file:
// the bundler swaps them for RPC stubs, so the walk does not go into them.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(__dirname, '../../..')

const CLIENT_ENTRIES = [
  'components/admin/movements/BorrowedView.tsx',
  'app/dashboard/admin/manhour/dar/[detachment_id]/[date]/ReliefCoverageDialog.tsx',
]

/** Specifiers a browser bundle must never reach. */
const FORBIDDEN = new Set(['@/lib/supabase/server', '@/lib/supabase/admin', 'server-only', 'next/headers', 'next/cache'])

const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')

/** Value import / re-export specifiers. `import type`, `export type` and `import { type A }`-only clauses are erased at build time. */
export function valueSpecifiers(source: string): string[] {
  const src = stripComments(source)
  const out: string[] = []
  for (const m of src.matchAll(/\b(import|export)\s+(type\s+)?([^'";]*?)\s*from\s*['"]([^'"]+)['"]/g)) {
    const [, , typeOnly, clause, spec] = m
    if (typeOnly) continue
    const named = /^\{([\s\S]*)\}$/.exec(clause.trim())
    if (named) {
      const items = named[1].split(',').map((s) => s.trim()).filter(Boolean)
      if (items.length > 0 && items.every((s) => s.startsWith('type '))) continue
    }
    out.push(spec)
  }
  for (const m of src.matchAll(/\bimport\s*['"]([^'"]+)['"]/g)) out.push(m[1])
  return out
}

const isServerActionFile = (source: string) => /^\s*(?:(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*['"]use server['"]/.test(source)

function resolveLocal(spec: string, fromFile: string): string | null {
  const base = spec.startsWith('@/') ? join(ROOT, spec.slice(2)) : spec.startsWith('.') ? resolve(dirname(fromFile), spec) : null
  if (!base) return null
  for (const c of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (existsSync(c) && statSync(c).isFile()) return c
  }
  return null
}

/** Every chain from `entry` to a forbidden specifier, as readable "a -> b -> spec" strings. */
export function serverTaint(entry: string): string[] {
  const findings: string[] = []
  const seen = new Set<string>()
  const walk = (file: string, chain: string[]) => {
    if (seen.has(file)) return
    seen.add(file)
    const source = readFileSync(file, 'utf8')
    if (isServerActionFile(source)) return
    const here = [...chain, relative(ROOT, file)]
    const specs = valueSpecifiers(source)
    const direct = specs.filter((spec) => FORBIDDEN.has(spec))
    // A file that imports a server module is the finding; what it reaches beyond that is noise.
    if (direct.length) {
      findings.push(...direct.map((spec) => [...here, spec].join(' -> ')))
      return
    }
    for (const spec of specs) {
      const next = resolveLocal(spec, file)
      if (next) walk(next, here)
    }
  }
  walk(join(ROOT, entry), [])
  return findings
}

describe('client import graph carries no server-only module', () => {
  it.each(CLIENT_ENTRIES)('%s', (entry) => {
    expect(serverTaint(entry)).toEqual([])
  })

  it('the walker finds a server import behind a value import, and ignores type-only ones and server-action files', () => {
    expect(valueSpecifiers(`import type { A } from 'next/headers'\nimport { type B } from 'next/cache'\nexport type { C } from 'server-only'`)).toEqual([])
    expect(valueSpecifiers(`import { a,\n b } from '@/lib/supabase/server'\nexport { x } from './y'\nimport 'server-only'`)).toEqual([
      '@/lib/supabase/server',
      './y',
      'server-only',
    ])
    expect(isServerActionFile(`'use server'\nimport 'next/cache'`)).toBe(true)
    expect(isServerActionFile(`// c\n"use server";`)).toBe(true)
    expect(isServerActionFile(`import 'x'\n'use server'`)).toBe(false)
    expect(isServerActionFile(`// a 'use server' file may export only async functions\nimport 'x'`)).toBe(false)
  })

  it('reports the chain for a known server module', () => {
    expect(serverTaint('lib/movements/status-transitions.ts')[0]).toMatch(/^lib\/movements\/status-transitions\.ts -> /)
  })
})
