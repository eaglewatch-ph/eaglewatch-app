// lint:safe-refresh on the TypeScript AST: planted fixtures + the shapes a line regex gets wrong.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { SAFE_REFRESH_RULES, scan } from '../lib/safe-refresh-matchers.mjs'

const fx = (f: string) => fs.readFileSync(path.join(SAFE_REFRESH_RULES.fixtureDir, `${f}.fixture`), 'utf8')
const rules = (src: string, file?: string) => scan(src, file).map((h: { rule: string }) => h.rule)
const HEAD = "'use client'\nimport { useRouter } from 'next/navigation'\n"
const hook = (body: string) => `${HEAD}export function C(props: any) {\n  const router = useRouter()\n${body}\n}`

describe('matcher against its planted fixtures', () => {
  it('positive: every planted site is found, by rule', () => {
    const hits = scan(fx('positive'))
    const by = (r: string) => hits.filter((h: { rule: string }) => h.rule === r).length
    expect([by('R1'), by('R2'), by('R3'), by('R4')]).toEqual([9, 2, 3, 14])
    expect(hits).toHaveLength(28)
  })
  it('positive: a wrapped call is reported at the line it starts on', () => {
    expect(scan(fx('positive')).map((h: { line: number }) => h.line)).toEqual([14, 20, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 33, 35, 36, 37, 38, 42, 43, 48, 49, 50, 51, 56, 57, 58, 59, 60])
  })
  it('negative: nothing (other receivers, shadowed names, args, dependency arrays, comments, strings, push/replace)', () => expect(scan(fx('negative'))).toEqual([]))
  it('opt-out: a reasoned marker excuses (line, line above, wrapped call, block form); a bare marker, the previous statement\'s trailing marker and a marker in a string do not', () =>
    expect(scan(fx('optout'))).toHaveLength(4))
})

describe('the repaint-flag pattern', () => {
  it('a refresh after a catch behind a flag is flagged like any other', () => {
    expect(rules(hook('  let repaint = false\n  async function f() { try { await go() } catch { repaint = true } if (repaint) router.refresh() }'))).toEqual(['R1'])
  })
})

describe('lexical resolution of the receiver', () => {
  it('useRouter result, alias, direct call, aliased and namespace imports', () => {
    expect(rules(`${HEAD}function a() { useRouter().refresh() }`)).toEqual(['R1'])
    expect(rules(hook('  const r = router\n  r.refresh()'))).toEqual(['R1'])
    expect(rules("import { useRouter as useR } from 'next/navigation'\nfunction a() { const x = useR(); x.refresh() }")).toEqual(['R1'])
    expect(rules("import * as nav from 'next/navigation'\nfunction a() { const x = nav.useRouter(); x.refresh() }")).toEqual(['R1'])
  })
  it('a useRouter from another module is not the router (its receiver is not named router either)', () => {
    expect(rules("import { useRouter } from './my-router'\nfunction a() { const x = useRouter(); x.refresh() }")).toEqual([])
  })
  it('destructured refresh and method aliases are followed; a shadowing local is not', () => {
    expect(rules(hook('  const { refresh } = router\n  refresh()'))).toEqual(['R3'])
    expect(rules(hook('  const { refresh: again } = useRouter()\n  again()'))).toEqual(['R3'])
    expect(rules(hook('  const { push } = useRouter()\n  push("/x")'))).toEqual([])
    expect(rules(`${HEAD}function a() { const { refresh } = useRouter(); function b() { const refresh = () => 1; refresh() } }`)).toEqual([])
    expect(rules(hook('  function f(router: Foo) { return router.other() }'))).toEqual([])
  })
  it('a router typed AppRouterInstance or kept in a ref is followed under any name', () => {
    expect(rules("function a(nav: AppRouterInstance) { nav.refresh() }")).toEqual(['R1'])
    expect(rules(hook('  const ref = useRef(router)\n  ref.current.refresh()'))).toEqual(['R1'])
    expect(rules('function a() { const ref = useRef(null); ref.current.refresh() }')).toEqual([])
  })
  it('any receiver NAMED router counts: a prop, a parameter, a chain', () => {
    expect(rules('function a(router) { router.refresh() }')).toEqual(['R2'])
    expect(rules('function a(props) { props.router.refresh() }')).toEqual(['R2'])
    expect(rules('function a(props) { props.nav.refresh(); cache.refresh(); other.refresh() }')).toEqual([])
  })
  it('optional call, element access and a parenthesised receiver are the same call', () => {
    expect(rules(hook('  router?.refresh()\n  router["refresh"]()\n  ;(router).refresh()'))).toEqual(['R1', 'R1', 'R1'])
  })
})

describe('what is not a bare refresh', () => {
  it('refresh with arguments, other router methods, strings and comments', () => {
    expect(rules(hook('  router.refresh(1)\n  router.push("/x")\n  router.replace("/y")\n  // router.refresh()\n  const s = "router.refresh()"'))).toEqual([])
  })
  it('a dependency array and .bind are not value uses (the bound call is R3)', () => {
    expect(rules(hook('  useEffect(() => {}, [router.refresh])'))).toEqual([])
    expect(rules(hook('  const b = router.refresh.bind(router)\n  b()'))).toEqual(['R3'])
  })
  it('a router.refresh passed as a value is flagged', () => {
    expect(rules(hook('  return <button onClick={router.refresh} />'))).toEqual(['R4'])
  })
  it('a wrapped refresh value is flagged through (…), as, !, <T>x, satisfies, .bind and .call / .apply, once each', () => {
    expect(rules(hook('  setTimeout(router.refresh.bind(router), 100)'))).toEqual(['R4'])
    expect(rules(hook('  return <button onClick={router.refresh as () => void} />'))).toEqual(['R4'])
    expect(rules(hook('  setTimeout(router.refresh!, 0)'))).toEqual(['R4'])
    expect(rules(hook('  return <button onClick={(router.refresh)} />'))).toEqual(['R4'])
    expect(rules(hook('  return <button onClick={((router.refresh as any)!).bind(router)} />'))).toEqual(['R4'])
    expect(rules(hook('  const { refresh } = router\n  go().then(refresh.bind(router))'))).toEqual(['R4'])
    expect(rules(hook('  router.refresh.call(router)\n  router.refresh.apply(router, [])'))).toEqual(['R4', 'R4'])
  })
  it('wrapped refresh values that are judged elsewhere are not counted twice (a call, a kept bind, a dependency array)', () => {
    expect(rules(hook('  ;(router.refresh)()\n  ;(router.refresh as any)()\n  router.refresh!()'))).toEqual(['R1', 'R1', 'R1'])
    expect(rules(hook('  const b = router.refresh.bind(router) as () => void\n  b()'))).toEqual(['R3'])
    expect(rules(hook('  useEffect(() => {}, [(router.refresh)])'))).toEqual([])
    expect(rules(hook('  return router.refresh.name'))).toEqual([])
  })
  it('a refresh ALIAS passed as a value is flagged; its declaration, a call, a prop name and a dependency array are not', () => {
    expect(rules(hook('  const { refresh } = useRouter()\n  return <button onClick={refresh} />'))).toEqual(['R4'])
    expect(rules(hook('  const { refresh } = router\n  setTimeout(refresh, 0)\n  go().then(refresh)'))).toEqual(['R4', 'R4'])
    expect(rules(hook('  const r = router.refresh\n  return <b onClick={r} />'))).toEqual(['R4', 'R4'])
    expect(rules(hook('  const { refresh } = router\n  refresh()\n  useEffect(() => {}, [refresh])\n  return <Foo refresh={1} other={{ refresh: 2 }} />'))).toEqual(['R3'])
    expect(rules(hook('  const { refresh } = router\n  return <Foo onX={{ refresh }} />'))).toEqual(['R4'])
  })
})

describe('opt-out markers come from real comments only', () => {
  const OPT = 'bare-refresh-ok'
  it('a trailing marker on the PREVIOUS statement does not excuse the next line', () => {
    expect(rules(hook(`  go() // ${OPT}: only this one\n  router.refresh()`))).toEqual(['R1'])
  })
  it('a comment-only line directly above excuses; a blank line between does not; the reason is mandatory', () => {
    expect(rules(hook(`  // ${OPT}: the page was just reloaded\n  router.refresh()`))).toEqual([])
    expect(rules(hook(`  // ${OPT}: the page was just reloaded\n\n  router.refresh()`))).toEqual(['R1'])
    expect(rules(hook(`  // ${OPT}:\n  router.refresh()`))).toEqual(['R1'])
  })
  it('a marker inside a string or template is not a comment', () => {
    expect(rules(hook(`  const s = '// ${OPT}: nope'; router.refresh()`))).toEqual(['R1'])
    expect(rules(hook(`  const s = \`// ${OPT}: nope\`; router.refresh()`))).toEqual(['R1'])
  })
  it("the other guards' markers do not excuse it", () => {
    expect(rules(hook('  // raw-error-ok: why\n  router.refresh()'))).toEqual(['R1'])
  })
  it('a .ts file with type assertions and generic arrows parses (TS, not TSX)', () => {
    expect(rules(`${HEAD}const f = <T,>(x: T) => x\nconst g = <string>y\nfunction a() { const r = useRouter(); r.refresh() }`, 'a.ts')).toEqual(['R1'])
  })
})
