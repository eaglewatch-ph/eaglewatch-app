// The client rule set (R1 / R1B / R2) on the TypeScript AST: planted fixtures + the shapes a line regex gets wrong.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { CLIENT_RULES, scanClient } from '../lib/raw-error-matchers.mjs'

const fx = (f: string) => fs.readFileSync(path.join(CLIENT_RULES.fixtureDir, `${f}.fixture`), 'utf8')
const rules = (src: string, file?: string) => scanClient(src, file).map((h: { rule: string }) => h.rule)
const CLIENT = "'use client'\n"

describe('client matcher against its planted fixtures', () => {
  it('positive: every planted site is found, by rule (multi-line wrapped, inline block comment, R1B, .catch callback, instanceof-narrowed)', () => {
    const hits = scanClient(fx('positive'))
    const by = (r: string) => hits.filter((h: { rule: string }) => h.rule === r).length
    expect([by('R1'), by('R1B'), by('R2')]).toEqual([3, 2, 8])
    expect(hits).toHaveLength(13)
  })
  it('positive: a wrapped node is reported at the line it starts on', () => {
    const lines = scanClient(fx('positive')).map((h: { line: number }) => h.line)
    expect(lines).toEqual([11, 14, 20, 22, 24, 28, 30, 35, 37, 39, 42, 52, 55])
  })
  it('negative: nothing (fixed text, logging, comments, a non-catch x.message, other conditionals, un-narrowed names)', () =>
    expect(scanClient(fx('negative'))).toEqual([]))
  it('opt-out: a reasoned marker excuses (line, line above, wrapped node, block form); a bare marker, the previous statement\'s trailing marker and a marker inside a string literal do not', () =>
    expect(scanClient(fx('optout')).map((h: { rule: string }) => h.rule)).toEqual(['R1', 'R2', 'R1', 'R1']))
  it('the same text under the other directive is ignored', () => expect(scanClient(fx('wrong-directive'))).toEqual([]))
})

describe('client matcher — opt-out markers come from real comments only', () => {
  const OPT = 'raw-error-ok'
  it('a trailing marker on the PREVIOUS statement does not excuse the next line', () => {
    expect(rules(`${CLIENT}go() // ${OPT}: only this one\nconst m = e instanceof Error ? e.message : 'x'`)).toEqual(['R1B'])
  })
  it('a comment-only line directly above excuses; a blank line between does not', () => {
    expect(rules(`${CLIENT}// ${OPT}: our own parser text\nconst m = e instanceof Error ? e.message : 'x'`)).toEqual([])
    expect(rules(`${CLIENT}// ${OPT}: our own parser text\n\nconst m = e instanceof Error ? e.message : 'x'`)).toEqual(['R1B'])
  })
  it('a marker inside a string literal or template is not a comment', () => {
    expect(rules(`${CLIENT}const m = e instanceof Error ? e.message : '// ${OPT}: nope'`)).toEqual(['R1B'])
    expect(rules(`${CLIENT}const m = e instanceof Error ? e.message : \`// ${OPT}: nope\``)).toEqual(['R1B'])
  })
  it('a JSX {/* marker */} comment on its own line above excuses', () => {
    expect(rules(`${CLIENT}const el = (\n  <div>\n    {/* ${OPT}: ours */}\n    {toast.error(e.message)}\n  </div>\n)`.replace('const el', 'try {} catch (e) { const el').concat('}'))).toEqual([])
  })
})

describe('client matcher — shapes that distinguish an AST from a line regex', () => {
  it('R1 spelled over several lines with a comment inside', () => {
    expect(rules(`${CLIENT}const m =\n  e instanceof Error &&\n  // careful\n  e.message\n    ? e.message\n    : 'x'`)).toEqual(['R1'])
  })
  it('R1 with the guard inside parentheses and a cast', () => {
    expect(rules(`${CLIENT}const m = ((e instanceof Error) && (e as Error).message) ? (e as Error).message : 'x'`)).toEqual(['R1'])
  })
  it('R1B: the &&-less spelling is a hit; a different whenTrue is not', () => {
    expect(rules(`${CLIENT}const m = e instanceof Error ? e.message : 'x'`)).toEqual(['R1B'])
    expect(rules(`${CLIENT}const m = e instanceof Error ? e.name : 'x'`)).toEqual([])
    expect(rules(`${CLIENT}const m = e instanceof Error ? other.message : 'x'`)).toEqual([])
  })
  it('text inside comments and strings is not code', () => {
    expect(rules(`${CLIENT}// const m = e instanceof Error ? e.message : 'x'\n/* toast.error(e.message) */\nconst s = "e instanceof Error ? e.message : ''"`)).toEqual([])
  })
  it('R2 needs a catch binding: catch clause and .catch callback count, .then success callback and parameters do not', () => {
    expect(rules(`${CLIENT}try {} catch (e) { toast.error(e.message) }`)).toEqual(['R2'])
    expect(rules(`${CLIENT}p.catch((err) => setError(err?.message ?? 'x'))`)).toEqual(['R2'])
    expect(rules(`${CLIENT}p.then((r) => setError(r.message))`)).toEqual([])
    expect(rules(`${CLIENT}function f(x) { setError(x.message) }`)).toEqual([])
    expect(rules(`${CLIENT}try {} catch (e) {}\nsetError(e.message)`)).toEqual([])
  })
  it('R2 sees through ??, ||, +, template spans and toast options, but only for toast / setError / setMessage', () => {
    expect(rules(`${CLIENT}try {} catch (e) { setMessage('Failed: ' + e.message) }`)).toEqual(['R2'])
    expect(rules(`${CLIENT}try {} catch (e) { toast.error(\`x \${e.message}\`) }`)).toEqual(['R2'])
    expect(rules(`${CLIENT}try {} catch (e) { toast.error('x', { description: e.message }) }`)).toEqual(['R2'])
    expect(rules(`${CLIENT}try {} catch (e) { console.error(e.message); logger.warn(e.message) }`)).toEqual([])
  })
  it('the directive must be the prologue — not a later statement, not a comment', () => {
    expect(rules(`const a = 1\n'use client'\ntoast.error('x'); try {} catch (e) { toast.error(e.message) }`)).toEqual([])
    expect(rules(`// 'use client'\ntry {} catch (e) { toast.error(e.message) }`)).toEqual([])
  })
  it('a .ts file with type assertions and generic arrows parses (TS, not TSX)', () => {
    expect(rules(`${CLIENT}const f = <T,>(x: T) => x\nconst g = <string>y\ntry {} catch (e) { toast.error(e.message) }`, 'a.ts')).toEqual(['R2'])
  })
})

describe('client matcher — R16: an instanceof-narrowed name is as good as a catch binding', () => {
  it('if (x instanceof Error) <sink>(x.message), statement and block form', () => {
    expect(rules(`${CLIENT}if (x instanceof Error) setError(x.message)`)).toEqual(['R2'])
    expect(rules(`${CLIENT}if (x instanceof Error) { toast.error(x.message ?? 'Failed') }`)).toEqual(['R2'])
  })
  it('extra conjuncts, a ternary and an && short-circuit narrow the same way', () => {
    expect(rules(`${CLIENT}if (ready && x instanceof Error) setMessage(x.message)`)).toEqual(['R2'])
    expect(rules(`${CLIENT}x instanceof Error ? setError(x.message) : setError('Failed')`)).toEqual(['R2'])
    expect(rules(`${CLIENT}x instanceof Error && toast.error(x.message)`)).toEqual(['R2'])
  })
  it('nested inside a catch it is still one site, not two', () => {
    expect(rules(`${CLIENT}try {} catch (e) { if (e instanceof Error) setError(e.message) }`)).toEqual(['R2'])
  })
  it('does not narrow: another class, another identifier, the else branch, after the if, a non-sink', () => {
    expect(rules(`${CLIENT}if (x instanceof Date) setError(x.message)`)).toEqual([])
    expect(rules(`${CLIENT}if (x instanceof Error) setError(y.message)`)).toEqual([])
    expect(rules(`${CLIENT}if (x instanceof Error) {} else setError(x.message)`)).toEqual([])
    expect(rules(`${CLIENT}if (x instanceof Error) {}\nsetError(x.message)`)).toEqual([])
    expect(rules(`${CLIENT}if (x instanceof Error) console.error(x.message)`)).toEqual([])
    expect(rules(`${CLIENT}if (x instanceof Error || ok) setError(x.message)`)).toEqual([])
  })
})
