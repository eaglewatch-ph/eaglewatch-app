import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CACHE_SHARED_INPUTS, commentStrippedPrint, fingerprintFiles } from '../lib/sql-arms-cache.mjs'

// The comment-stripped fingerprint of a shared .mjs input (docs/superpowers/specs/2026-10-19-sql-arms-cache-followups-design.md,
// item 4b): comment-only edits at TOP LEVEL keep it; anything inside a statement, and anything it cannot be sure of, does not.

const REPO_ROOT = resolve(__dirname, '..', '..')
const raw = (s: string) => createHash('sha256').update(Buffer.from(s)).digest('hex')
const print = (s: string, o: Record<string, unknown> = {}) => commentStrippedPrint(Buffer.from(s), o as never)
const strippedOf = (s: string) => print(s) as string

describe('commentStrippedPrint: edits that keep the print', () => {
  const base = `// header\nimport fs from 'node:fs'\n\n/** doc */\nexport function f(a) {\n  return a + 1\n}\n// tail\n`
  it('is a cs1 print, not the raw sha', () => {
    expect(strippedOf(base)).toMatch(/^[0-9a-f]{64}$/)
    expect(strippedOf(base)).not.toBe(raw(base))
  })
  it('a top-level comment edited, added or removed keeps it (line count preserved)', () => {
    const p = strippedOf(base)
    expect(strippedOf(base.replace('// header', '// a different header'))).toBe(p)
    expect(strippedOf(base.replace('/** doc */', '/** a much longer doc */'))).toBe(p)
    expect(strippedOf(base.replace('// tail', '// tail with more words'))).toBe(p)
    expect(strippedOf(base.replace('// tail\n', ''))).not.toBe(p) // removing a whole comment line moves the line count
    expect(strippedOf(base.replace('// tail\n', '// tail\n// and one more\n'))).not.toBe(p)
  })
  it('whitespace inside a top-level comment keeps it', () => {
    const p = strippedOf(base)
    expect(strippedOf(base.replace('// header', '//    header   '))).toBe(p)
    expect(strippedOf(base.replace('/** doc */', '/**   doc\t */'))).toBe(p)
  })
  it('a multi-line block comment keeps its line count: same newlines, any text', () => {
    const a = `/*\n one\n two\n*/\nexport const x = 1\n`
    const b = `/*\nxxxxxxxxxx\n   y\n*/\nexport const x = 1\n`
    expect(strippedOf(a)).toBe(strippedOf(b))
    expect(strippedOf(a)).not.toBe(strippedOf(`/*\n one\n*/\nexport const x = 1\n`))
  })
})

describe('commentStrippedPrint: hashbang', () => {
  const base = '#!/usr/bin/env node\n// header\nexport const a = 1\n// tail\n'
  it('a comment-only edit after a hashbang keeps the print; it is not the raw sha', () => {
    expect(strippedOf(base.replace('// header', '// other words'))).toBe(strippedOf(base))
    expect(strippedOf(base)).not.toBe(raw(base))
  })
  it('a changed hashbang line changes the print', () => {
    expect(strippedOf(base.replace('node', 'bun'))).not.toBe(strippedOf(base))
    expect(strippedOf(base.replace('#!/usr/bin/env node\n', '#!/usr/bin/env node  \n'))).not.toBe(strippedOf(base))
    expect(strippedOf(base.replace('#!/usr/bin/env node\n', ''))).not.toBe(strippedOf(base))
  })
  it('a hashbang-only file and a CRLF hashbang are handled', () => {
    expect(print('#!/usr/bin/env node')).not.toBeNull()
    expect(strippedOf(base.replace(/\n/g, '\r\n').replace('// header', '// x'))).toBe(strippedOf(base.replace(/\n/g, '\r\n')))
  })
  it('the real runner entry points (both start with a hashbang) now strip', () => {
    for (const p of ['scripts/verify-sql-arms.mjs', 'scripts/verify-sql-arms-cached.mjs']) {
      const text = readFileSync(join(REPO_ROOT, p), 'utf8')
      expect(text.startsWith('#!'), p).toBe(true)
      expect(print(text), p).not.toBeNull()
      expect(print(text), p).not.toBe(raw(text))
      const edited = text.replace(/^(\/\/ )/m, '$1edited: ')
      expect(edited, p).not.toBe(text)
      expect(print(edited), p).toBe(print(text))
    }
  })
})

describe('commentStrippedPrint: edits that change the print', () => {
  const differs = (a: string, b: string) => {
    expect(print(a)).not.toBeNull()
    expect(print(b)).not.toBeNull()
    expect(print(a)).not.toBe(print(b))
  }
  it('a comment inside a function body', () => {
    differs(`export function f() {\n  // one\n  return 1\n}\n`, `export function f() {\n  // two\n  return 1\n}\n`)
  })
  it('a block comment inside an object literal', () => {
    differs(`export const o = { a: /*x*/ 1 }\n`, `export const o = { a: /*y*/ 1 }\n`)
  })
  it('a function whose toString() is observed (marker probe)', () => {
    differs(`export const marker = function () { /* p */ }\nconsole.log(marker.toString())\n`, `export const marker = function () { /* q */ }\nconsole.log(marker.toString())\n`)
  })
  it('a class body comment', () => {
    differs(`export class C {\n  // a\n  m() {}\n}\n`, `export class C {\n  // b\n  m() {}\n}\n`)
  })
  it('a regex containing //', () => {
    differs(`export const re = /a\\/\\/b/\n`, `export const re = /a\\/\\/c/\n`)
    differs(`export const re = /https?:\\/\\/x/ // note\n`, `export const re = /https?:\\/\\/y/ // note\n`)
  })
  it('a trailing comment on a code line (not leading trivia of a statement)', () => {
    differs(`export const a = 1 // one\n`, `export const a = 1 // two\n`)
  })
  it('an ASI-sensitive edit', () => {
    differs(`const a = f\n(b)\n`, `const a = f;(b)\n`)
    differs(`const a = f\n// one\n(b)\n`, `const a = f\n// two\n(b)\n`) // the comment is inside one statement
  })
  it('a template literal', () => {
    differs('export const t = `a // b\n${1}`\n', 'export const t = `a // c\n${1}`\n')
  })
  it('a string', () => {
    differs(`export const s = '/* a */'\n`, `export const s = '/* b */'\n`)
  })
})

describe('commentStrippedPrint: fail closed to raw bytes (null here, raw sha in fingerprintFiles)', () => {
  it('typescript cannot load', () => {
    expect(print('export const a = 1\n', { loadTs: () => null })).toBeNull()
    expect(print('export const a = 1\n', { loadTs: () => { throw new Error('nope') } })).toBeNull()
  })
  it('a parse error', () => {
    expect(print('// c\nexport const = = 1\n')).toBeNull()
  })
  it('code after a top-level block comment on the same line', () => {
    expect(print('/* c */ export const a = 1\n')).toBeNull()
    expect(print('export const a = 1\n/*\n multi\n*/ export const b = 2\n')).toBeNull()
  })
  it('a source directive inside the hashbang line', () => {
    expect(print('#!/usr/bin/env node //# sourceURL=x\nexport const a = 1\n')).toBeNull()
  })
  it('code after a block comment that follows a hashbang', () => {
    expect(print('#!/usr/bin/env node\n/* c */ export const a = 1\n')).toBeNull()
  })
  it('a source-URL or source-mapping directive in any comment, inside or outside a statement', () => {
    expect(print('export const a = 1\n//# sourceURL=x.js\n')).toBeNull()
    expect(print('export const a = 1\n//@ sourceURL=x.js\n')).toBeNull()
    expect(print('export const a = 1\n//# sourceMappingURL=x.map\n')).toBeNull()
    expect(print('export function f() {\n  /*# sourceURL = y.js */\n}\n')).toBeNull()
  })
  it('bytes that are not valid UTF-8', () => {
    expect(commentStrippedPrint(Uint8Array.from([0x2f, 0x2f, 0xff, 0x0a]))).toBeNull()
  })
})

describe('fingerprintFiles with stripComments', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sql-arms-fp-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  const put = (name: string, body: string) => writeFileSync(join(dir, name), body)

  it('strips shared .mjs inputs only; other files and the default stay raw bytes', () => {
    const js = '// a\nexport const a = 1\n'
    put('m.mjs', js)
    put('x.yml', '# a\nk: v\n')
    const [[, mPrint], [, yPrint]] = fingerprintFiles(dir, ['m.mjs', 'x.yml'], { stripComments: true }) as string[][]
    expect(mPrint).toBe(strippedOf(js))
    expect(yPrint).toBe(raw('# a\nk: v\n'))
    expect(fingerprintFiles(dir, ['m.mjs'])).toEqual([['m.mjs', raw(js)]])
  })
  it('falls back to the raw sha for a file it cannot be sure of', () => {
    for (const body of ['#!/usr/bin/env node\n/* c */ export const a = 1\n', '// c\nexport const = 1\n', '/* c */ export const a = 1\n', 'export const a = 1\n//# sourceURL=z\n']) {
      put('m.mjs', body)
      expect(fingerprintFiles(dir, ['m.mjs'], { stripComments: true })).toEqual([['m.mjs', raw(body)]])
    }
  })
  it('keeps the missing-file and path checks', () => {
    put('m.mjs', 'export {}\n')
    expect(fingerprintFiles(dir, ['m.mjs', 'nope.mjs'], { stripComments: true })).toBeNull()
    expect(fingerprintFiles(dir, ['../m.mjs'], { stripComments: true })).toBeNull()
    expect(fingerprintFiles(dir, ['/etc/hosts'], { stripComments: true })).toBeNull()
  })
  it('a comment-only edit keeps the stripped print of a real shared input but not its raw sha', () => {
    const p = 'scripts/lib/sql-arms-slots.mjs'
    const text = readFileSync(join(REPO_ROOT, p), 'utf8')
    put('r.mjs', text)
    const before = fingerprintFiles(dir, ['r.mjs'], { stripComments: true })
    put('r.mjs', text.replace(/^\/\/ /m, '// edited: '))
    expect(fingerprintFiles(dir, ['r.mjs'], { stripComments: true })).toEqual(before)
    expect(fingerprintFiles(dir, ['r.mjs'])).not.toEqual([['r.mjs', raw(text)]])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Soundness guard. The stripped print is only sound if no code can observe the comments it ignores. Code can read its own (or
// another shared input's) source with fs: a comment would then be an input the print does not cover. So no shared input may read
// a shared input's source text except fingerprintFiles (whose argument is a variable, never a fixed shared path).

const FS_READS = new Set(['readFileSync', 'readFile', 'createReadStream', 'openSync', 'open', 'readSync'])
const SELF_REF = /import\.meta|__filename|__dirname|\bSELF\b|process\.argv/
const sharedMjs = CACHE_SHARED_INPUTS.filter((p: string) => /\.(mjs|js)$/.test(p))
const sharedNeedles = [...new Set(sharedMjs.flatMap((p: string) => [p, p.slice(p.lastIndexOf('/') + 1)]))]

/** Source-reading fs calls in `text` whose first argument derives from the file itself or names a shared input. */
function selfReads(text: string): string[] {
  const sf = ts.createSourceFile('x.mjs', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const bad: string[] = []
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : ''
      const arg = n.arguments[0]
      if (FS_READS.has(name) && arg) {
        const src = arg.getText(sf)
        if (SELF_REF.test(src) || sharedNeedles.some((x) => src.includes(x))) bad.push(n.getText(sf))
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return bad
}

describe('guard: no shared input reads the source text of a shared input', () => {
  it.each(sharedMjs)('%s', (p: string) => {
    expect(selfReads(readFileSync(join(REPO_ROOT, p), 'utf8'))).toEqual([])
  })
  it('bites: each way of reading a shared input is flagged', () => {
    for (const probe of [
      `fs.readFileSync(fileURLToPath(import.meta.url), 'utf8')`,
      `readFileSync(__filename)`,
      `const SELF = 'x'; readFile(SELF, cb)`,
      `fs.readFileSync(new URL(import.meta.url))`,
      `fs.readFileSync('scripts/lib/sql-arms-slots.mjs')`,
      `fs.readFileSync(path.join(root, 'sql-arms-cache.mjs'))`,
      `fs.createReadStream(process.argv[1])`,
    ]) expect(selfReads(`import fs from 'node:fs'\n${probe}\n`), probe).toHaveLength(1)
    // ... and a real shared input with such a read appended is caught, not just a toy file
    for (const p of sharedMjs) {
      const text = readFileSync(join(REPO_ROOT, p), 'utf8')
      expect(selfReads(`${text}\nfs.readFileSync(fileURLToPath(import.meta.url))\n`), p).toHaveLength(1)
    }
  })
  it('does not flag the fingerprinting read itself or unrelated reads', () => {
    expect(selfReads(`fs.readFileSync(path.join(root, p))\nfs.readFileSync(lockFile, 'utf8')\n`)).toEqual([])
  })
})
