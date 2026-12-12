// The supervisor-only sections live in guard-guide.ts. The client-reachable
// files must not value-import it (only `import type`), or those sections would
// ship in every guard's browser bundle. Every file under components/guard-guide is checked, not only the 'use client'
// ones: GuideBlocks and the blocks render in the browser too (the saved offline copy), whatever their directive.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..', '..', '..')
/** Client-reachable files outside components/guard-guide (no 'use client' of their own, but imported by client code). */
const EXTRA_FILES = [
  'lib/guard-guide/template-engine.ts',
  'lib/guard-guide/contacts.ts',
  'lib/guard-guide/search.ts',
  'lib/guard-guide/groups.ts',
  'lib/guard-guide/version.ts',
  'lib/guard-guide/audience.ts',
  'lib/guard-guide/app-links.ts',
  // The saved offline copy's client side: none of it may value-import the server-only guide content.
  'components/offline/OfflineGuideCard.tsx',
  'components/offline/OfflineGuideReader.tsx',
  'components/offline/GuideOfflineSeeder.tsx',
  'lib/offline/guide-store.ts',
  'lib/offline/use-saved-guide.ts',
  'app/offline/guide/page.tsx',
]

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === '__tests__') return []
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return walk(p)
    return /\.(ts|tsx)$/.test(name) ? [p] : []
  })
}
const USE_CLIENT = /^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/.*\n\s*)*['"]use client['"]/
/** Every file under components/guard-guide with a 'use client' directive, as repo-relative paths. */
const USE_CLIENT_FILES = walk(join(ROOT, 'components/guard-guide'))
  .filter((p) => USE_CLIENT.test(readFileSync(p, 'utf8')))
  .map((p) => relative(ROOT, p).split(sep).join('/'))
  .sort()
/** Every .ts/.tsx under components/guard-guide, directive or not. */
const CLIENT_FILES = walk(join(ROOT, 'components/guard-guide'))
  .map((p) => relative(ROOT, p).split(sep).join('/'))
  .sort()
const FILES = [...EXTRA_FILES, ...CLIENT_FILES]

/** Import/export-from statements, joined across lines, that are not type-only. */
function valueImportsOfGuide(src: string): string[] {
  const stmts = src.match(/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s*['"][^'"]+['"]/g) ?? []
  const bare = src.match(/(?:^|\n)\s*import\s*['"][^'"]+['"]/g) ?? []
  return [...stmts, ...bare].filter((s) => {
    const spec = /['"]([^'"]+)['"]\s*$/.exec(s)?.[1] ?? ''
    if (!/(^|\/)(guard-guide|offline-payload)$/.test(spec)) return false
    return !/^\s*(?:import|export)\s+type\b/.test(s)
  })
}

describe('client-reachable guide files keep guard-guide.ts out of the bundle', () => {
  it('finds the client files (anti-blindness: a broken scan must not pass with none)', () => {
    expect(USE_CLIENT_FILES).toContain('components/guard-guide/TemplateCard.tsx')
    expect(USE_CLIENT_FILES).toContain('components/guard-guide/blocks/Checklist.tsx')
    expect(FILES).toContain('components/guard-guide/GuideBlocks.tsx')
    expect(FILES).toContain('components/guard-guide/blocks/ContactsBlock.tsx')
  })

  it('detects a use client directive after a comment block', () => {
    expect(USE_CLIENT.test('// header\n// more\n"use client";\nimport x from "y"')).toBe(true)
    expect(USE_CLIENT.test('/** doc */\n"use client"')).toBe(true)
    expect(USE_CLIENT.test('import x from "y"\n// "use client"')).toBe(false)
  })

  it.each(FILES)('%s has no non-type import of guard-guide', (file) => {
    const src = readFileSync(join(ROOT, file), 'utf8')
    expect(valueImportsOfGuide(src)).toEqual([])
  })

  it('the check itself catches a value import', () => {
    expect(valueImportsOfGuide('import { SECTIONS } from "./guard-guide";')).toHaveLength(1)
    expect(valueImportsOfGuide('import {\n  a,\n  type B,\n} from "@/lib/guard-guide/guard-guide";')).toHaveLength(1)
    expect(valueImportsOfGuide('import type { Template } from "./guard-guide";')).toHaveLength(0)
  })
})

// ── The public offline reader must not reach the bundled contact directory (R1-B2) ─────────────────────────────
// /offline/guide is precached for everyone, signed in or not. The names and phone numbers in lib/guard-guide/contacts.ts come from
// inlined NEXT_PUBLIC env values, so anything the reader imports that reaches them puts the directory in a precached chunk that
// clearing the phone's IndexedDB copy does not remove. The reader renders contacts ONLY from the saved record's own directory.
const DIRECTORY_MODULES = ['lib/guard-guide/contacts.ts', 'lib/guard-guide/directory-names.ts', 'lib/guard-guide/directory-phones.ts']
const IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s+(type\s+)?({[^}]*}|\*(?:\s+as\s+\w+)?|\w+(?:\s*,\s*{[^}]*})?)\s*from\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g

/** Module specifiers a file keeps at run time: type-only imports (whole or every named member) are erased by the compiler. */
function runtimeSpecifiers(src: string): string[] {
  const out: string[] = []
  for (const m of src.matchAll(IMPORT_RE)) {
    const [, typeOnly, clause, spec, bare, dynamic] = m
    if (typeOnly) continue
    if (clause?.startsWith('{') && clause.slice(1, -1).split(',').map((p) => p.trim()).filter(Boolean).every((p) => p.startsWith('type '))) continue
    out.push(spec ?? bare ?? dynamic)
  }
  return out
}

function resolveModule(from: string, spec: string): string | null {
  const base = spec.startsWith('@/') ? join(ROOT, spec.slice(2)) : spec.startsWith('.') ? join(ROOT, from, '..', spec) : null
  if (base === null) return null // a package
  for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx'), base]) {
    try {
      if (statSync(candidate).isFile()) return relative(ROOT, candidate).split(sep).join('/')
    } catch {
      /* not this one */
    }
  }
  return null
}

/** Every repo file reachable from `entry` through run-time imports, with the importer chain that first reached it. */
function reachable(entry: string): Map<string, string[]> {
  const seen = new Map<string, string[]>([[entry, [entry]]])
  const queue = [entry]
  while (queue.length > 0) {
    const file = queue.shift()!
    for (const spec of runtimeSpecifiers(readFileSync(join(ROOT, file), 'utf8'))) {
      const next = resolveModule(file, spec)
      if (next === null || seen.has(next)) continue
      seen.set(next, [...seen.get(file)!, next])
      queue.push(next)
    }
  }
  return seen
}

describe('the public offline guide reader keeps the bundled contact directory out of its import graph', () => {
  const graph = reachable('app/offline/guide/page.tsx')

  it('walks the real graph (anti-blindness: a broken walker must not pass with an empty graph)', () => {
    expect(graph.has('components/offline/OfflineGuideReader.tsx')).toBe(true)
    expect(graph.has('components/guard-guide/blocks/ContactsBlock.tsx')).toBe(true)
    expect(graph.has('lib/guard-guide/template-engine.ts')).toBe(true)
    expect(graph.has('lib/guard-guide/guard-guide.ts')).toBe(false)
  })

  it.each(DIRECTORY_MODULES)('does not reach %s', (mod) => {
    expect(graph.has(mod) ? graph.get(mod)!.join(' -> ') : null).toBeNull()
  })

  it('the walker follows a value import and ignores a type-only one', () => {
    expect(runtimeSpecifiers(`import { A } from './a'\nimport type { B } from './b'\nimport { type C } from './c'`)).toEqual(['./a'])
    expect(runtimeSpecifiers(`export { x } from "./d";\nconst m = await import('./e')`)).toEqual(['./d', './e'])
  })
})
