// lint:signed-out-catch (#2066 part 4) on the TypeScript AST: planted fixtures + the shapes a line regex gets wrong.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { SIGNED_OUT_CATCH_RULES, scan } from '../lib/signed-out-catch-matchers.mjs'

const fx = (f: string) => fs.readFileSync(path.join(SIGNED_OUT_CATCH_RULES.fixtureDir, `${f}.fixture`), 'utf8')
const rules = (src: string, file?: string) => scan(src, file).map((h: { rule: string }) => h.rule)
const HEAD = `'use client'
import { failedText, maybeDoneText, loadFailedText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
const REJECTED = maybeDoneText('Save', 'saved')
`
const body = (inner: string, head = HEAD) => `${head}export function C() {\n  const safeRefresh = useSafeRefresh()\n  async function f() {\n${inner}\n  }\n}`

describe('matcher against its planted fixtures', () => {
  it('positive: every planted site is found, by rule (catch {}, .catch(() => …), module const, string const in a setter, flag-guarded re-read after the try, nested callbacks, wrong variable)', () => {
    const hits = scan(fx('positive'))
    const by = (r: string) => hits.filter((h: { rule: string }) => h.rule === r).length
    expect([by('A1'), by('A2'), by('A3'), by('B1'), by('B2')]).toEqual([8, 1, 7, 8, 5])
    expect(hits).toHaveLength(29)
  })
  it('negative: nothing (wrapped fallbacks, guarded re-reads, shadowed names, other receivers, comments, strings, own-variable nesting, string consts that are not shown, flags the catch records as signed-out)', () =>
    expect(scan(fx('negative'))).toEqual([]))
  it('opt-out: a reasoned marker excuses; a bare marker, the previous statement\'s marker and a marker in a string do not', () =>
    expect(scan(fx('optout'))).toHaveLength(5))
  it('a server action module is out of scope even with the same text', () => expect(scan(fx('wrong-directive'))).toEqual([]))
})

describe('scope', () => {
  const SRC = body("    try { await save() } catch (e) { setError(failedText('Save')); safeRefresh() }")
  it('a client module is judged', () => expect(rules(SRC)).toEqual(['A1', 'B1']))
  it("`import 'server-only'` skips the file", () => expect(rules(SRC.replace("'use client'", "import 'server-only'"))).toEqual([]))
  it('a page / layout / route without use client is a server component and is skipped; with use client it is judged', () => {
    const server = SRC.replace("'use client'\n", '')
    expect(rules(server, 'app/dashboard/x/page.tsx')).toEqual([])
    expect(rules(server, 'app/dashboard/x/route.ts')).toEqual([])
    expect(rules(SRC, 'app/dashboard/x/page.tsx')).toEqual(['A1', 'B1'])
    expect(rules(server, 'components/x/Panel.tsx')).toEqual(['A1', 'B1'])
  })
})

describe('rule A: failure text in a catch', () => {
  it('only the fallback (2nd) argument of actionFailureText(<caught>, …) is clean, at any depth', () => {
    expect(rules(body("    try { await save() } catch (e) { setError(actionFailureText(e, failedText('Save'))) }"))).toEqual([])
    expect(rules(body("    try { await save() } catch (e) { setError(actionFailureText(e, ok ? failedText('A') : `${loadFailedText('B')} x`)) }"))).toEqual([])
    expect(rules(body("    try { await save() } catch (e) { setError(actionFailureText(e, 'fixed') + failedText('Save')) }"))).toEqual(['A1'])
    expect(rules(body("    try { await save() } catch (e) { setError(actionFailureText(failedText('Save'), 'fixed')) }"))).toEqual(['A1'])
  })
  it('the first argument must be the caught variable (a cast is fine, another name is not)', () => {
    expect(rules(body("    try { await save() } catch (e) { setError(actionFailureText(e as unknown, failedText('Save'))) }"))).toEqual([])
    expect(rules(body("    try { await save() } catch (e) { setError(actionFailureText(err, failedText('Save'))) }"))).toEqual(['A1'])
  })
  it('catch {} and .catch(() => …) have no variable to name, so any helper call there is flagged', () => {
    expect(rules(body("    try { await save() } catch { setError(failedText('Save')) }"))).toEqual(['A1'])
    expect(rules(body("    save().catch(() => setError(failedText('Save')))"))).toEqual(['A1'])
    expect(rules(body("    save().then(ok, () => setError(failedText('Save')))"))).toEqual(['A1'])
    expect(rules(body("    save().catch((e) => setError(actionFailureText(e, failedText('Save'))))"))).toEqual([])
  })
  it('outside a catch the helpers are free (try block, result branch, .then success handler)', () => {
    expect(rules(body("    try { const r = await save(); if (!r.ok) setError(failedText('Save')) } catch (e) { setError(actionFailureText(e, failedText('Save'))) }"))).toEqual([])
    expect(rules(body("    save().then(() => setError(failedText('Save')))"))).toEqual([])
  })
  it('a nested function in a catch is part of the catch; an inner catch has its own variable', () => {
    expect(rules(body("    try { await save() } catch (e) { setTimeout(() => setError(failedText('Save')), 0) }"))).toEqual(['A1'])
    expect(rules(body("    try { await save() } catch (e) { setTimeout(() => setError(actionFailureText(e, failedText('Save'))), 0) }"))).toEqual([])
    expect(rules(body("    try { await a() } catch (o) { retry().catch((i) => setError(actionFailureText(o, failedText('X')))) }"))).toEqual(['A1'])
    expect(rules(body("    try { await a() } catch (o) { retry().catch((i) => setError(actionFailureText(i, failedText('X')))) }"))).toEqual([])
  })
  it('a module const built from a helper is a use of the helper; shadowing or a property key is not', () => {
    expect(rules(body('    try { await save() } catch (e) { setError(REJECTED) }'))).toEqual(['A2'])
    expect(rules(body('    try { await save() } catch (e) { setError(actionFailureText(e, REJECTED)) }'))).toEqual([])
    expect(rules(body("    try { await save() } catch (e) { const REJECTED = pick(); setError(REJECTED) }"))).toEqual([])
    expect(rules(body('    try { await save() } catch (e) { log({ REJECTED: 1 }) }'))).toEqual([])
  })
  it('an aliased import and a namespace import still count', () => {
    const alias = HEAD.replace('failedText,', 'failedText as ft,')
    expect(rules(body("    try { await save() } catch (e) { setError(ft('Save')) }", alias))).toEqual(['A1'])
    const ns = "'use client'\nimport * as w from '@/lib/ui/failure-text'\n"
    expect(rules(body("    try { await save() } catch (e) { setError(w.failedText('Save')) }", ns))).toEqual(['A1'])
    expect(rules(body("    try { await save() } catch (e) { setError(w.actionFailureText(e, w.failedText('Save'))) }", ns))).toEqual([])
  })
})

describe('rule B: a page re-read in a catch', () => {
  const REREADS = ['await safeRefresh()', 'router.refresh()', 'window.location.reload()', 'location.reload()', 'document.location.reload()']
  it.each(REREADS)('%s needs isSignedOutRejection(<caught>) earlier in the same catch', (call) => {
    const head = `${HEAD}import { useRouter } from 'next/navigation'\nconst router = useRouter()\n`
    expect(rules(body(`    try { await save() } catch (e) { ${call} }`, head))).toEqual(['B1'])
    expect(rules(body(`    try { await save() } catch (e) { if (!isSignedOutRejection(e)) ${call} }`, head))).toEqual([])
    expect(rules(body(`    try { await save() } catch (e) { if (isSignedOutRejection(e)) return; ${call} }`, head))).toEqual([])
  })
  it('the test must come BEFORE the re-read, name the caught variable, and sit in the same catch', () => {
    expect(rules(body('    try { await save() } catch (e) { await safeRefresh(); if (isSignedOutRejection(e)) return }'))).toEqual(['B1'])
    expect(rules(body('    try { await save() } catch (e) { if (isSignedOutRejection(other)) return; await safeRefresh() }'))).toEqual(['B1'])
    expect(rules(body('    try { if (isSignedOutRejection(e)) return; await save() } catch { await safeRefresh() }'))).toEqual(['B1'])
    expect(rules(body('    save().catch(() => safeRefresh())'))).toEqual(['B1'])
    expect(rules(body('    save().catch((e) => { if (!isSignedOutRejection(e)) void safeRefresh() })'))).toEqual([])
  })
  it('a check of a REDECLARED binding in a nested catch / callback does not satisfy the outer catch', () => {
    expect(rules(body('    try { await save() } catch (e) { try { await audit() } catch (e) { if (isSignedOutRejection(e)) return } await safeRefresh() }'))).toEqual(['B1'])
    expect(rules(body('    try { await save() } catch (e) { audit().catch((e) => { if (isSignedOutRejection(e)) return }); await safeRefresh() }'))).toEqual(['B1'])
    expect(rules(body('    try { await save() } catch (e) { rows.forEach((e) => isSignedOutRejection(e)); await safeRefresh() }'))).toEqual(['B1'])
    // a nested scope that does NOT redeclare it still counts (the outer variable is in its lexical scope)
    expect(rules(body('    try { await save() } catch (e) { rows.forEach((r) => isSignedOutRejection(e)); await safeRefresh() }'))).toEqual([])
  })
  it('a re-read in a nested callback of the catch counts; one outside any catch does not', () => {
    expect(rules(body('    try { await save() } catch (e) { setTimeout(() => safeRefresh(), 500) }'))).toEqual(['B1'])
    expect(rules(body('    try { await save(); await safeRefresh() } catch (e) { setError(actionFailureText(e, failedText("x"))) }'))).toEqual([])
  })
  it('other receivers are not a page re-read', () => {
    expect(rules(body('    try { await save() } catch (e) { table.refresh(); player.reload(); router.push("/x") }'))).toEqual([])
  })
})

describe('rule A3: a string-literal const shown from a catch (misses setError(SAVE_FAILED) never showing the signed-out note, #2308)', () => {
  const CONST = "const SAVE_FAILED = \"Couldn't save the row.\"\n"
  const withConst = (inner: string) => body(inner, HEAD + CONST)
  it('a literal const handed to a setter in a catch is flagged; as the actionFailureText fallback it is clean', () => {
    expect(rules(withConst('    try { await save() } catch (e) { setError(SAVE_FAILED) }'))).toEqual(['A3'])
    expect(rules(withConst('    try { await save() } catch (e) { setError(actionFailureText(e, SAVE_FAILED)) }'))).toEqual([])
    expect(rules(withConst('    try { await save() } catch (e) { setError(actionFailureText(other, SAVE_FAILED)) }'))).toEqual(['A3'])
  })
  it('through a ternary, a template, an error|message|text property of an object argument, a props setter, a local const, catch {} and .catch', () => {
    expect(rules(withConst('    try { await save() } catch (e) { setError(busy ? SAVE_FAILED : null) }'))).toEqual(['A3'])
    expect(rules(withConst('    try { await save() } catch (e) { setError(`${SAVE_FAILED} Retry.`) }'))).toEqual(['A3'])
    expect(rules(withConst('    try { await save() } catch (e) { setState({ ok: false, error: SAVE_FAILED }) }'))).toEqual(['A3'])
    expect(rules(withConst('    try { await save() } catch (e) { setState({ phase: SAVE_FAILED }) }'))).toEqual([])
    expect(rules(withConst('    try { await save() } catch (e) { props.setError(SAVE_FAILED) }'))).toEqual(['A3'])
    expect(rules(body("    const LOCAL = 'Could not save.'\n    try { await save() } catch (e) { setError(LOCAL) }"))).toEqual(['A3'])
    expect(rules(withConst('    try { await save() } catch { setError(SAVE_FAILED) }'))).toEqual(['A3'])
    expect(rules(withConst('    save().catch(() => setError(SAVE_FAILED))'))).toEqual(['A3'])
  })
  it('a const that is not shown (log key, breadcrumb, a non-setter call), is read outside a catch, is shadowed, or is not a literal is free', () => {
    expect(rules(withConst('    try { await save() } catch (e) { log(SAVE_FAILED); addBreadcrumb(SAVE_FAILED); setError(t(SAVE_FAILED)) }'))).toEqual([])
    expect(rules(withConst('    try { await save(); setError(SAVE_FAILED) } catch (e) { setError(actionFailureText(e, "x")) }'))).toEqual([])
    expect(rules(withConst('    try { await save() } catch (e) { const SAVE_FAILED = pick(); setError(SAVE_FAILED) }'))).toEqual([])
    expect(rules(withConst('    function g(SAVE_FAILED: string) { try { save() } catch (e) { setError(SAVE_FAILED) } }'))).toEqual([])
    expect(rules(body("    try { await save() } catch (e) { setError(OTHER) }", HEAD + 'const OTHER = compute()\n'))).toEqual([])
  })
  it('an inline sentence (a string literal / plain template with a space) reaching a setter is flagged; a single word, a log line and the actionFailureText fallback are free', () => {
    expect(rules(body("    try { await save() } catch (e) { setError('Could not save.') }"))).toEqual(['A3'])
    expect(rules(body('    try { await save() } catch { setError(busy ? `Could not save.` : null) }'))).toEqual(['A3'])
    expect(rules(body("    try { await save() } catch (e) { setStage('failed'); log('Could not save.'); setError(actionFailureText(e, 'Could not save.')) }"))).toEqual([])
    expect(rules(body("    try { await save() } catch (e) {\n      // signed-out-ok: client-side parse\n      setError('Could not save.')\n    }"))).toEqual([])
  })
  it('a file whose only rejection handler is a two-argument .then(ok, fail) is still scanned (the prefilter and hints name `then`)', () => {
    const src = "'use client'\nconst SAVE_FAILED = 'Could not save.'\nexport function C() { save().then(done, () => setError(SAVE_FAILED)) }"
    expect(rules(src)).toEqual(['A3'])
    expect(SIGNED_OUT_CATCH_RULES.hints).toContain('then')
  })
  it('the reasoned opt-out excuses it', () => {
    expect(rules(withConst('    try { await save() } catch (e) {\n      // signed-out-ok: not a server action\n      setError(SAVE_FAILED)\n    }'))).toEqual([])
  })
})

describe('rule B2: a re-read after the try that runs on a flag the catch set (misses the re-read overwriting the signed-out note, #2267 R3-F1)', () => {
  const HEAD2 = HEAD + "import { useRouter } from 'next/navigation'\nconst router = useRouter()\n"
  const b = (inner: string) => body(inner, HEAD2)
  it('the pre-fix PromotionOrderPreview shape: catch {} sets rejected, `if (rejected) await safeRefresh()` below the try', () => {
    expect(rules(b('    let rejected = false\n    try { await save() } catch { rejected = true }\n    if (rejected) await safeRefresh()\n    else router.refresh()'))).toEqual(['B2'])
  })
  it('a finally re-read, a negated flag, an early exit above the re-read, `&&`, a ternary', () => {
    expect(rules(b('    let r = false\n    try { await save() } catch (e) { r = true } finally { if (r) await safeRefresh() }'))).toEqual(['B2'])
    expect(rules(b('    let ok = true\n    try { await save() } catch (e) { ok = false }\n    if (!ok) router.refresh()'))).toEqual(['B2'])
    expect(rules(b('    let f = false\n    try { await save() } catch (e) { f = true }\n    if (!f) return\n    location.reload()'))).toEqual(['B2'])
    expect(rules(b('    let f = false\n    try { await save() } catch (e) { f = true }\n    f && safeRefresh()'))).toEqual(['B2'])
    expect(rules(b('    let f = false\n    try { await save() } catch (e) { f = true }\n    f ? safeRefresh() : null'))).toEqual(['B2'])
  })
  it('the flag value must match the branch: the re-read in the other branch, or before the try, is fine', () => {
    expect(rules(b('    let f = false\n    try { await save() } catch (e) { f = true }\n    if (f) { note() } else { router.refresh() }'))).toEqual([])
    expect(rules(b('    let f = false\n    try { await save() } catch (e) { f = true }\n    if (f) return\n    router.refresh()'))).toEqual([])
    expect(rules(b('    let f = false\n    if (f) router.refresh()\n    try { await save() } catch (e) { f = true }'))).toEqual([])
    expect(rules(b('    let f = false\n    try { await save() } catch (e) { f = true }\n    router.refresh()'))).toEqual([])
  })
  it('a catch that tests isSignedOutRejection(<caught>) is exempt, and so is a re-read behind a signed-out test of a stored error', () => {
    expect(rules(b('    let r = false\n    let so = false\n    try { await save() } catch (e) { r = true; so = isSignedOutRejection(e) }\n    if (so) return\n    if (r) await safeRefresh()'))).toEqual([])
    expect(rules(b('    let r = false\n    let err: unknown\n    try { await save() } catch (e) { r = true; err = e }\n    if (r) { if (!isSignedOutRejection(err)) void safeRefresh() }'))).toEqual([])
    expect(rules(b('    let r = false\n    let err: unknown\n    try { await save() } catch (e) { r = true; err = e }\n    if (isSignedOutRejection(err)) return\n    if (r) await safeRefresh()'))).toEqual([])
  })
  it('a re-read guarded by a nested function\'s own same-named parameter is not the catch\'s flag; a closure over the same binding is', () => {
    expect(rules(b('    let failed = false\n    try { await save() } catch { failed = true }\n    function retry(failed: boolean) { if (failed) safeRefresh() }'))).toEqual([])
    expect(rules(b('    let failed = false\n    try { await save() } catch { failed = true }\n    const retry = () => { const failed = load(); if (failed) safeRefresh() }'))).toEqual([])
    expect(rules(b('    let failed = false\n    try { await save() } catch { failed = true }\n    setTimeout(() => { if (failed) safeRefresh() }, 100)'))).toEqual(['B2'])
  })
  it('a re-read inside another catch is rule B1\'s, not counted twice; a reasoned opt-out excuses', () => {
    expect(rules(b('    let r = false\n    try { await save() } catch (e) { r = true } \n    try { await other() } catch (e) { if (r) await safeRefresh() }'))).toEqual(['B1'])
    expect(rules(b('    let r = false\n    try { await save() } catch (e) { r = true }\n    // signed-out-ok: the catch only retries a read\n    if (r) await safeRefresh()'))).toEqual([])
  })
})
