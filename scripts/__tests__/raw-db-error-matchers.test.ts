// The server rule set (S1) on the TypeScript AST: planted fixtures + the shapes a line regex gets wrong.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { SERVER_RULES, scanServer } from '../lib/raw-error-matchers.mjs'
import { blindScan, measure } from '../lib/error-ratchet.mjs'

const fx = (f: string) => fs.readFileSync(path.join(SERVER_RULES.fixtureDir, `${f}.fixture`), 'utf8')
const lines = (src: string, file?: string) => scanServer(src, file).map((h: { line: number }) => h.line)
const SERVER = "'use server'\n"

describe('server matcher against its planted fixtures', () => {
  it('positive: all ten planted sites (plain, ?./??, wrapped ||, inline block comment, quoted key + cast, template literal, <a>.error.message chain, ternary whenTrue / whenFalse / inside a template span), at the line each starts on', () =>
    expect(lines(fx('positive'))).toEqual([4, 5, 9, 16, 17, 18, 19, 20, 21, 22]))
  it('negative: nothing (redacted, fixed text, error.code, a gate message, a call .message, other keys, a code-only template, comments)', () => expect(scanServer(fx('negative'))).toEqual([]))
  it('opt-out: a reasoned marker excuses (line above, same line, wrapped node); a bare marker, the previous statement\'s trailing marker and a marker inside a template literal do not', () => expect(lines(fx('optout'))).toEqual([11, 12, 14, 15]))
  it('the same text under the other directive is ignored', () => expect(scanServer(fx('wrong-directive'))).toEqual([]))
})

describe('server matcher — opt-out markers come from real comments only', () => {
  const OPT = 'raw-db-error-ok'
  it('a trailing marker on the PREVIOUS statement does not excuse the next line', () => {
    expect(lines(`${SERVER}a() // ${OPT}: only this one\nconst r = { error: error.message }`)).toEqual([3])
  })
  it('a comment-only line directly above excuses; a blank line between does not', () => {
    expect(lines(`${SERVER}// ${OPT}: user text\nconst r = { error: error.message }`)).toEqual([])
    expect(lines(`${SERVER}// ${OPT}: user text\n\nconst r = { error: error.message }`)).toEqual([4])
  })
  it('a marker inside a string literal is not a comment', () => {
    expect(lines(`${SERVER}const r = { error: error.message, note: '// ${OPT}: nope' }`)).toEqual([2])
    expect(lines(`${SERVER}const s = '// ${OPT}: nope'\nconst r = { error: error.message }`)).toEqual([3])
  })
})

describe('server matcher — shapes that distinguish an AST from a line regex', () => {
  it('error and message on different lines', () => expect(lines(`${SERVER}const r = {\n  error:\n    insertErr\n      ?.message,\n}`)).toEqual([3]))
  it('the binding filter: *Err / *Error / err / e / error match; a gate result or any other name does not', () => {
    for (const id of ['error', 'err', 'e', 'insertErr', 'upsertError', 'rpcErr']) expect(lines(`${SERVER}const r = { error: ${id}.message }`)).toEqual([2])
    for (const id of ['gated', 'result', 'res', 'validation']) expect(lines(`${SERVER}const r = { error: ${id}.message }`)).toEqual([])
  })
  it('only the `error` key counts, and shorthand `{ error }` is not a .message read', () => {
    expect(lines(`${SERVER}const r = { err: error.message, message: error.message, error }`)).toEqual([])
  })
})

describe('S1 ternary spelling — `cond ? e.message : …` leaks on either arm', () => {
  it('either arm, nested, under ??, in a ${} span, and with a cast or parentheses', () => {
    for (const v of [
      "e instanceof Error ? e.message : 'x'",
      'isOneDayOffViolation(error) ? ONE_DAY_OFF_MESSAGE : error.message',
      "a ? (b ? 'x' : err.message) : 'y'",
      "(c ? e.message : null) ?? 'z'",
      "`Could not: ${c ? 'x' : insertErr.message}`",
      "c ? (e as Error).message : 'x'",
    ]) expect(lines(`${SERVER}const r = { error: ${v} }`), v).toEqual([2])
  })
  it('a ternary with no database-error read is not a hit (constants, a non-binding, a gate sentence, a call)', () => {
    for (const v of ["c ? 'a' : 'b'", "c ? userText : 'x'", 'c ? gated.message : "y"', "c ? userFacingDbError(error, 'x') : 'y'", 'error ? 1 : 2'])
      expect(lines(`${SERVER}const r = { error: ${v} }`), v).toEqual([])
  })
  it('only the arms are read, never the condition', () => expect(lines(`${SERVER}const r = { error: error.message ? 'x' : 'y' }`)).toEqual([]))
})

describe('R15 — template literals and <a>.error.message chains are the same leak', () => {
  it('a template literal with a database error’s .message in any ${…} span, on one line or wrapped', () => {
    expect(lines(`${SERVER}const r = { error: \`Could not save: \${error.message}\` }`)).toEqual([2])
    expect(lines(`${SERVER}const r = { error: \`\${a} then \${insertErr?.message ?? 'x'}\` }`)).toEqual([2])
    expect(lines(`${SERVER}const r = {\n  error: \`Could not save:\n    \${e.message}\`,\n}`)).toEqual([3])
    expect(lines(`${SERVER}const r = { error: (\`x \${(err as Error).message}\`) }`)).toEqual([2])
  })
  it('a template that does not read a database error’s message is clean (code, gate sentence, plain text)', () => {
    expect(lines(`${SERVER}const r = { error: \`Could not save (\${error.code})\` }`)).toEqual([])
    expect(lines(`${SERVER}const r = { error: \`\${gated.message}\` }`)).toEqual([])
    expect(lines(`${SERVER}const r = { error: \`Not found\` }`)).toEqual([])
  })
  it('<a>.error.message / ?. chains, also under ?? / ||; but not a chain that does not end in an error binding', () => {
    for (const v of ['res.error.message', 'insertRes.error?.message', 'r?.error?.message', "res.error.message ?? 'x'", "out.upsertErr.message || 'x'"])
      expect(lines(`${SERVER}const r = { error: ${v} }`), v).toEqual([2])
    for (const v of ['res.data.message', 'res.error.code', 'res.result.message']) expect(lines(`${SERVER}const r = { error: ${v} }`), v).toEqual([])
  })
  it('a template or a chain under the wrong key or directive is ignored', () => {
    expect(lines(`${SERVER}const r = { message: \`x \${error.message}\`, detail: res.error.message }`)).toEqual([])
    expect(lines(`'use client'\nconst r = { error: \`x \${error.message}\` }`)).toEqual([])
  })
})

describe('known gaps, pinned so closing one is a visible decision', () => {
  it('function-level directive (2 page files on main) is not scanned — the rule is scoped to modules with the directive', () => {
    expect(lines(`export async function page() {\n  async function act() {\n    'use server'\n    return { error: error.message }\n  }\n}`)).toEqual([])
  })
  it('a call result’s .message (rateLimitError(…).message) is deliberately not matched', () => {
    expect(lines(`${SERVER}const r = { error: rateLimitError(limit, 'k').message }`)).toEqual([])
  })
})

describe('the module directive must be the prologue', () => {
  it('not after an import, not in a comment', () => {
    expect(lines(`import x from 'y'\n'use server'\nconst r = { error: error.message }`)).toEqual([])
    expect(lines(`// 'use server'\nconst r = { error: error.message }`)).toEqual([])
  })
})

describe('server-only modules are in scope too (a helper whose result a use-server wrapper returns verbatim)', () => {
  const SO = "import 'server-only'\n"
  const LEAK = 'const r = { error: error.message }'
  it("`import 'server-only'` (single or double quotes) puts the module in scope", () => {
    expect(lines(`${SO}${LEAK}`)).toEqual([2])
    expect(lines(`import "server-only"\n${LEAK}`)).toEqual([2])
    expect(lines(`import { x } from 'y'\nimport 'server-only'\n${LEAK}`)).toEqual([3])
  })
  it('an opt-out marker works the same way in a server-only module', () => {
    expect(lines(`${SO}// raw-db-error-ok: our own sentence\n${LEAK}`)).toEqual([])
  })
  it('a module with neither the directive nor the import is still ignored', () => {
    expect(lines(`import { x } from 'y'\n${LEAK}`)).toEqual([])
  })
  it("a named or default import of 'server-only', and the text in a comment or string, do not count", () => {
    expect(lines(`import x from 'server-only'\n${LEAK}`)).toEqual([])
    expect(lines(`// import 'server-only'\n${LEAK}`)).toEqual([])
    expect(lines(`const s = "import 'server-only'"\n${LEAK}`)).toEqual([])
  })
})

describe('anti-blindness floors — one per scanned population, plus the combined one', () => {
  const [useServer, serverOnly] = SERVER_RULES.populations
  // Sizes when the floors were set (2026-11-13): 315 'use server' + 293 server-only modules, no file in both.
  const NOW = { useServer: 315, serverOnly: 293 }
  const scan = (u: number, s: number) => blindScan(SERVER_RULES, u + s, { [useServer.label]: u, [serverOnly.label]: s })

  it('is quiet at the sizes the floors were set from, and a little below (a refactor that moves some files)', () => {
    expect(scan(NOW.useServer, NOW.serverOnly)).toBeNull()
    expect(scan(Math.round(NOW.useServer * 0.9), Math.round(NOW.serverOnly * 0.9))).toBeNull()
  })
  it("catches a 'use server' scan that lost most of its files while the server-only population keeps the total high (the old single floor was 175)", () => {
    expect(293 + 100).toBeGreaterThanOrEqual(SERVER_RULES.minFiles) // the combined floor alone would pass this
    expect(scan(100, NOW.serverOnly)).toMatch(/only 100 'use server' file\(s\) scanned \(floor 189\)/)
    expect(scan(0, NOW.serverOnly)).not.toBeNull()
  })
  it('catches a blind server-only scan the same way', () => {
    expect(315 + 100).toBeGreaterThanOrEqual(SERVER_RULES.minFiles)
    expect(scan(NOW.useServer, 100)).toMatch(/only 100 server-only file\(s\) scanned \(floor 176\)/)
    expect(scan(NOW.useServer, 0)).not.toBeNull()
  })
  it('keeps a combined floor too, and each population floor is about 60% of its size', () => {
    expect(scan(100, 100)).toMatch(/floor 365/)
    expect(useServer.minFiles / NOW.useServer).toBeGreaterThan(0.55)
    expect(useServer.minFiles / NOW.useServer).toBeLessThan(0.65)
    expect(serverOnly.minFiles / NOW.serverOnly).toBeGreaterThan(0.55)
    expect(serverOnly.minFiles / NOW.serverOnly).toBeLessThan(0.65)
  })
  it('measure() counts each population separately', () => {
    const files: Record<string, string> = {
      'a.ts': "'use server'\nconst message = 1",
      'b.ts': "'use server'\nconst message = 1",
      'c.ts': "import 'server-only'\nconst message = 1",
      'd.ts': "const message = 1",
    }
    const out = measure(SERVER_RULES, Object.keys(files), (f: string) => files[f])
    expect(out.scanned).toBe(3)
    expect(out.byPopulation).toEqual({ [useServer.label]: 2, [serverOnly.label]: 1 })
  })
})
