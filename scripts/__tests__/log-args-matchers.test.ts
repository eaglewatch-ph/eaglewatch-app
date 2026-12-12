import { describe, it, expect } from 'vitest'
import { applyOptOuts, findLogArgViolations, scanLogCalls, unaccountedCalls } from '../lib/log-args-matchers.mjs'

const rules = (src: string) => findLogArgViolations(src).map((v) => v.rule)

describe('log-args matchers', () => {
  it('L1: a template literal with ${…} as the first argument', () => {
    expect(rules('console.error(`[x] failed for ${name}`)')).toEqual(['L1'])
    expect(rules('console.warn(`[x] failed for ${a.b({ c: `${d}` })}`, e)')).toEqual(['L1'])
    expect(rules('console.error(\n  `[x] ${id}`,\n  err,\n)')).toEqual(['L1'])
    expect(rules('console.error(`[${action}] write failed:`, error.message)')).toEqual(['L1'])
  })

  it('L2: string concatenation as the first argument', () => {
    expect(rules("console.error('[x] failed for ' + name)")).toEqual(['L2'])
    expect(rules('console.warn("[x] " + a + b, err)')).toEqual(['L2'])
    expect(rules('console.error(\n  \'[x] failed \' +\n  id,\n)')).toEqual(['L2'])
  })

  it('L3: a non-literal first argument (error text is free-form)', () => {
    expect(rules('console.error(error.message)')).toEqual(['L3'])
    expect(rules('console.error(err)')).toEqual(['L3'])
    expect(rules('console.error(tag, ...detail)')).toEqual(['L3'])
    expect(rules("console.warn('[x] ' .concat(name))")).toEqual(['L3'])
  })


  it('L4: a console format placeholder in the constant (Sentry then skips the template and scrubLog sees the formatted text)', () => {
    expect(rules("console.error('[x] failed %o', { name })")).toEqual(['L4'])
    expect(rules("console.error('[x] %s failed', who)")).toEqual(['L4'])
    expect(rules('console.warn("[x] %d of %i", a, b)')).toEqual(['L4'])
    expect(rules('console.error(`[x] %c styled`, css)')).toEqual(['L4'])
    expect(rules("console.error('[x] %j', obj)")).toEqual(['L4'])
    expect(rules("console.error('[x] %O', obj)")).toEqual(['L4'])
  })

  it('L4: a literal percent that is not a placeholder is fine', () => {
    expect(rules("console.error('[x] 100%% done', { id })")).toEqual([])
    expect(rules("console.error('[x] failed at 50% of batch', { id })")).toEqual([])
    expect(rules("console.error('[x] failed', { pct: '%s' })")).toEqual([])
  })

  it('B: a console call inside a template interpolation is inspected, nested too', () => {
    expect(rules('const s = `x ${console.error(err.message)}`')).toEqual(['L3'])
    expect(rules('const s = `a ${f(`b ${console.warn(`c ${d}`)}`)}`')).toEqual(['L1'])
    expect(rules("const s = `a ${ok ? 'x' : console.error('[x] fine', { id })}`")).toEqual([])
    expect(rules('const s = `a ${{ k: 1 }.k} ${console.error(e)}`')).toEqual(['L3'])
    // template TEXT that merely looks like a call stays text, and code after the template is still seen
    expect(rules('const s = `console.error(err) ${1}`; console.error(e)')).toEqual(['L3'])
  })

  it('L5: a positional string after the constant (scrubLog drops it: the id never reaches Sentry)', () => {
    expect(rules("console.error('[x] failed', b.id, err)")).toEqual(['L5'])
    expect(rules("console.error('[x] failed', batchId)")).toEqual(['L5'])
    expect(rules("console.error('[x] failed', row.guardId, err)")).toEqual(['L5'])
    expect(rules("console.error('[x] failed', row?.employee_id)")).toEqual(['L5'])
    expect(rules("console.error('[x] failed', c.id)")).toEqual(['L5'])
    expect(rules("console.error('[x] failed', err.message)")).toEqual(['L5'])
    expect(rules("console.error('[x] failed', (e as Error)?.message)")).toEqual(['L5'])
    expect(rules("console.error('[x] failed', e instanceof Error ? e.message : e)")).toEqual(['L5'])
    expect(rules("console.error('[x] failed', 'ci', id)")).toEqual(['L5'])
    expect(rules('console.error(\'[x] failed\', `${a}:${b}`)')).toEqual(['L5'])
    expect(rules("console.error(\n  '[x] failed',\n  detachmentId,\n  err,\n)")).toEqual(['L5'])
  })

  it('L5: structured and Error-object second arguments pass', () => {
    expect(rules("console.error('[x] failed', { batchId: b.id, error: err })")).toEqual([])
    expect(rules("console.error('[x] failed', err)")).toEqual([])
    expect(rules("console.error('[x] failed', error, { id })")).toEqual([])
    expect(rules("console.error('[x] failed', { error: e instanceof Error ? e.message : e })")).toEqual([])
    expect(rules("console.error('[x] failed', count, valid)")).toEqual([])
    expect(rules("console.error('[x] failed', paid, hid, ident)")).toEqual([]) // names that merely end in "id"
  })

  it('L5 cannot see (pinned so a change is deliberate): a positional string stored under a non-Id name, and .message inside an object', () => {
    expect(rules("console.error('[x] failed', name)")).toEqual([])
    expect(rules("console.error('[x] failed', { error: err.message })")).toEqual([])
  })

  it('C: reports every call it reached, with offsets', () => {
    const src = "console.error('[a] x')\nconst s = `${console.warn('[b] y')}`\n// console.error(c)\nconsole.error('[d] z')"
    const { calls } = scanLogCalls(src)
    expect(calls).toHaveLength(3)
    expect(calls.map((i) => src.slice(i, i + 13))).toEqual(['console.error', 'console.warn(', 'console.error'])
  })

  const lost = (src: string) => unaccountedCalls(src, scanLogCalls(src))

  it('C: a regex hit is explained on a comment line, after //, or on another object', () => {
    expect(lost("// console.error(e)\n * console.error(y)\nconst k = 1 // console.warn(q)\nfoo.console.error(q)")).toEqual([])
    expect(lost("console.error('[a] x')\nconsole.warn('[b] y')")).toEqual([])
  })

  it('C: text inside a MULTI-LINE template or block comment that mentions a console call is explained (tokenizer clean)', () => {
    expect(lost("const doc = `\nUse it like:\n  console.error(error.message)\nthen retry\n`\nconsole.error('[a] x')")).toEqual([])
    expect(lost("/*\n  never write console.error(err.message)\n*/\nconst s = 'console.error(z)'\nconst r = /console\\.error\\(/")).toEqual([])
    // a template with an interpolation: the TEXT parts are excused, the ${…} code is walked and reached
    expect(lost("const s = `a console.error(x) ${1} b\n console.warn(y) `; console.error('[ok] z')")).toEqual([])
  })

  it('C: an unterminated template swallows the rest of the file — every unreached hit is reported', () => {
    const src = "const a = 1 `\nconsole.error(`bad ${x}`)\n"
    const scan = scanLogCalls(src)
    expect(scan.calls).toEqual([])
    expect(scan.clean).toBe(false)
    expect(unaccountedCalls(src, scan).length).toBe(1)
  })

  it('C: a lone backtick mid-file flips quote parity — the calls after it are not excused as template text', () => {
    // 5 backticks: the tokenizer re-pairs them off by one and ends inside a template.
    const src = "const a = `\nconsole.error(`x ${y}`)\nconst b = `ok`\nconsole.warn('[z] w')\n"
    const scan = scanLogCalls(src)
    expect(scan.clean).toBe(false)
    expect(unaccountedCalls(src, scan).length).toBeGreaterThan(0)
  })

  it('C: an unterminated block comment or string is not clean, so it excuses nothing', () => {
    const open = "/* never closed\nconsole.error(e)\n"
    expect(scanLogCalls(open).clean).toBe(false)
    expect(unaccountedCalls("const x = 'abc\nconst y = 1\nconsole.error(`q ${a}`)\n", scanLogCalls("const x = 'abc\nconst y = 1\nconsole.error(`q ${a}`)\n")).length).toBe(0) // the call is still REACHED after the line-bounded string
    expect(scanLogCalls("const x = 'abc\nconst y = 1\n").clean).toBe(false)
  })

  it('C: a clean file with no stray constructs reports clean', () => {
    expect(scanLogCalls("const a = `x ${b} y`\n/* c */ const r = /a'b/g // d\nconsole.error('[a] x')\n").clean).toBe(true)
  })

  it('C KNOWN GAP (documented in unaccountedCalls): two compensating stray backticks enclosing a real call end clean, so that call reads as template text', () => {
    // Pinned so a change is deliberate — a real parser would be needed to tell this from valid code.
    expect(lost("const a = `\nconsole.error(e)\nconst b = `")).toEqual([])
  })

  it('passes a constant first argument, with or without a structured second', () => {
    expect(rules("console.error('[ci-status] update failed')")).toEqual([])
    expect(rules("console.error('[ci-status] update failed', { ciId, code: error.code, error })")).toEqual([])
    expect(rules('console.warn("[x] y", err)')).toEqual([])
    expect(rules('console.error(`[x] static template`, err)')).toEqual([])
    expect(rules('console.error(\n  `[x] static`,\n  { id },\n)')).toEqual([])
    expect(rules("console.error('it\\'s ' , x)")).toEqual([])
    expect(rules('console.error()')).toEqual([])
  })

  it('an interpolation or concatenation in a LATER argument is a positional string too (L5)', () => {
    expect(rules("console.error('[x] failed', `for ${name}`)")).toEqual(['L5'])
    expect(rules("console.error('[x] failed', 'a' + b)")).toEqual(['L5'])
  })

  it('ignores calls inside comments, strings, template text and regex literals', () => {
    expect(rules('// console.error(`x ${y}`)\nconst a = 1')).toEqual([])
    expect(rules('/* console.error(err) */ const a = 1')).toEqual([])
    expect(rules("const s = 'console.error(err)'")).toEqual([])
    expect(rules('const s = `console.error(err) ${1}`')).toEqual([])
    expect(rules("const re = /['\"]console.error\\(err\\)/g; console.error('[x] ok')")).toEqual([])
  })

  it('does not match other receivers or longer identifiers', () => {
    expect(rules('logger.error(err)')).toEqual([])
    expect(rules('myconsole.error(err)')).toEqual([])
    expect(rules('console.log(`x ${y}`)')).toEqual([])
    expect(rules('this.console.error(err)')).toEqual([])
  })

  it('finds every call and reports the 1-based line and trimmed text', () => {
    const src = ["const a = 1", "  console.error('[x] ok')", '  console.warn(`[x] ${a}`)', 'console.error(e)'].join('\n')
    expect(findLogArgViolations(src).map(({ index: _i, ...v }) => v)).toEqual([
      { line: 3, rule: 'L1', call: 'console.warn', text: 'console.warn(`[x] ${a}`)' },
      { line: 4, rule: 'L3', call: 'console.error', text: 'console.error(e)' },
    ])
  })

  it('still finds a call after a string, a template and a regex that contain quotes', () => {
    const src = ["const q = \"it's\"", 'const t = `a ${"`"} b`', "const r = /'/", 'console.error(`bad ${x}`)'].join('\n')
    expect(rules(src)).toEqual(['L1'])
  })

  it('opt-out needs a reason, on the call line or the comment line directly above', () => {
    const f = (src: string) => applyOptOuts(src, findLogArgViolations(src)).length
    expect(f('console.error(err) // log-args-ok: constant tag by contract')).toBe(0)
    expect(f('// log-args-ok: constant tag by contract\nconsole.error(err)')).toBe(0)
    expect(f('console.error(err) // log-args-ok:')).toBe(1)
    expect(f('// log-args-ok: reason\n\nconsole.error(err)')).toBe(1)
    expect(f('const x = 1 // log-args-ok: reason\nconsole.error(err)')).toBe(1)
  })
})
