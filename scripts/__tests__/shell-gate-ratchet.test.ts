// Ratchet (A8.1): every cold-open form page renders its form INSIDE <ShellOwnerGate userId=...>.
// A cached shell is baked for one user; without the gate the next person on a shared phone
// would see that user's form (and, through it, that user's draft). Parsed with the TypeScript
// compiler API, so a gate that merely sits beside the form (or a form outside the gate) fails.
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { COLD_OPEN_FORM_PATHS } from '@/lib/offline/cold-open-forms'

const ROOT = join(__dirname, '..', '..')

// path -> the client form component the page renders. Explicit on purpose: a new cold-open path
// fails the completeness test until it is mapped here AND wrapped.
const FORM_COMPONENT: Record<string, string> = {
  '/dashboard/reports/guard/uir/new': 'GuardUirNewForm',
  '/dashboard/reports/guard/soundoff/new': 'NewGuardSoundoffForm',
  '/dashboard/reports/securityassistant/inspection/det/new': 'SAInspectionDetForm',
  '/dashboard/reports/securityassistant/planet-sports/inspection/det/new': 'SAInspectionDetForm',
  '/dashboard/reports/securityassistant/inspection/other/new': 'OtherActivityForm',
  '/dashboard/reports/securityassistant/critical-incident/new': 'SACriticalIncidentForm',
  '/dashboard/reports/securityassistant/soundoff/new': 'NewSASoundoffForm',
  '/dashboard/reports/securityassistant/mcdonalds/inspection/new': 'SAInspectionSPForm',
  '/dashboard/reports/securityassistant/planet-sports/inspection/new': 'SAInspectionSPForm',
  '/dashboard/supervisors-portal/daily-reports/augmentation/new': 'AugmentationForm',
  '/dashboard/supervisors-portal/daily-reports/beyond-12-hours/new': 'Beyond12Form',
}

const BUILT_PATHS = COLD_OPEN_FORM_PATHS

const GATE = 'ShellOwnerGate'

/** Every JSX tag named `name`, and whether each sits inside a <ShellOwnerGate userId=...> element. */
export function jsxUsage(source: string, name: string): { total: number; outsideGate: number } {
  const sf = ts.createSourceFile('page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const tagOf = (n: ts.Node): string | null => {
    if (ts.isJsxSelfClosingElement(n)) return n.tagName.getText(sf)
    if (ts.isJsxOpeningElement(n)) return n.tagName.getText(sf)
    return null
  }
  const gateWithUserId = (n: ts.Node): boolean =>
    ts.isJsxElement(n) &&
    n.openingElement.tagName.getText(sf) === GATE &&
    n.openingElement.attributes.properties.some(
      (p) => ts.isJsxAttribute(p) && p.name.getText(sf) === 'userId',
    )
  let total = 0
  let outsideGate = 0
  const visit = (n: ts.Node) => {
    if (tagOf(n) === name) {
      total += 1
      // Start above the tag's own element (an opening tag's parent is that element).
      let p: ts.Node | undefined = ts.isJsxOpeningElement(n) ? n.parent.parent : n.parent
      let inside = false
      while (p) {
        if (gateWithUserId(p)) {
          inside = true
          break
        }
        p = p.parent
      }
      if (!inside) outsideGate += 1
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return { total, outsideGate }
}

/**
 * Every `return` in the file whose value renders JSX but is not itself a <ShellOwnerGate userId=...>
 * element (a return inside a gate's children, e.g. a .map callback, is already gated). The service worker
 * caches a cold-open page by pathname, so EVERY branch a page can render (a picker, an access-denied or
 * not-found notice) is replayed to the next account on the phone unless it sits inside the gate.
 */
export function returnsOutsideGate(source: string): number {
  const sf = ts.createSourceFile('page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const isJsx = (n: ts.Node) => ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)
  const isGate = (n: ts.Node): boolean =>
    ts.isJsxElement(n) &&
    n.openingElement.tagName.getText(sf) === GATE &&
    n.openingElement.attributes.properties.some((p) => ts.isJsxAttribute(p) && p.name.getText(sf) === 'userId')
  const containsJsx = (n: ts.Node): boolean => isJsx(n) || ts.forEachChild(n, (c) => containsJsx(c) || undefined) === true
  let bad = 0
  const visit = (n: ts.Node) => {
    if (ts.isReturnStatement(n) && n.expression) {
      let inside = false
      for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
        if (isGate(p)) {
          inside = true
          break
        }
      }
      let e: ts.Expression = n.expression
      while (ts.isParenthesizedExpression(e)) e = e.expression
      if (!inside && !isGate(e) && containsJsx(e)) bad += 1
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return bad
}

const pageOf = (path: string) => join(ROOT, 'app', path, 'page.tsx')

describe('cold-open pages are wrapped in ShellOwnerGate', () => {
  it('the form map covers exactly COLD_OPEN_FORM_PATHS (11 today)', () => {
    expect(Object.keys(FORM_COMPONENT).sort()).toEqual([...COLD_OPEN_FORM_PATHS].sort())
    expect(COLD_OPEN_FORM_PATHS).toHaveLength(11)
  })

  it.each(BUILT_PATHS)('%s: gate present, form only inside it', (path) => {
    const src = readFileSync(pageOf(path), 'utf8')
    expect(src).toContain('<ShellOwnerGate userId=')
    expect(src).toMatch(/import ShellOwnerGate from '@\/components\/offline\/ShellOwnerGate'/)
    const form = FORM_COMPONENT[path]
    const usage = jsxUsage(src, form)
    expect(usage.total, `${form} must be rendered by the page`).toBeGreaterThan(0)
    expect(usage.outsideGate, `${form} rendered outside <ShellOwnerGate>`).toBe(0)
  })

  it.each(BUILT_PATHS)('%s: every JSX return is the gate itself (no picker / denied / not-found branch outside it)', (path) => {
    expect(returnsOutsideGate(readFileSync(pageOf(path), 'utf8'))).toBe(0)
  })

  it('the checker itself: a return outside the gate is caught', () => {
    const ok = `export default function P(){ if (x) return <ShellOwnerGate userId={u}><E/></ShellOwnerGate>; return (<ShellOwnerGate userId={u}>{l.map((i) => { return <li/> })}</ShellOwnerGate>) }`
    const early = `export default function P(){ if (x) return <E/>; return <ShellOwnerGate userId={u}><F/></ShellOwnerGate> }`
    const paren = `export default function P(){ if (x) { return (<div>no</div>) } return <ShellOwnerGate userId={u}><F/></ShellOwnerGate> }`
    const cond = `export default function P(){ return x ? <E/> : <ShellOwnerGate userId={u}><F/></ShellOwnerGate> }`
    const noUser = `export default function P(){ return <ShellOwnerGate><F/></ShellOwnerGate> }`
    const redirecting = `export default function P(){ if (x) return redirect('/x'); return <ShellOwnerGate userId={u}><F/></ShellOwnerGate> }`
    expect(returnsOutsideGate(ok)).toBe(0)
    expect(returnsOutsideGate(redirecting)).toBe(0)
    expect(returnsOutsideGate(early)).toBe(1)
    expect(returnsOutsideGate(paren)).toBe(1)
    expect(returnsOutsideGate(cond)).toBe(1)
    expect(returnsOutsideGate(noUser)).toBe(1)
  })

  it('the checker itself: a form outside, or beside, the gate is caught', () => {
    const inside = `export default function P(){ return <ShellOwnerGate userId={u}><div><F a={1}/></div></ShellOwnerGate> }`
    const outside = `export default function P(){ return <><ShellOwnerGate userId={u}><div/></ShellOwnerGate><F/></> }`
    const noUser = `export default function P(){ return <ShellOwnerGate><F/></ShellOwnerGate> }`
    const early = `export default function P(){ if (x) return <F/>; return <ShellOwnerGate userId={u}><F/></ShellOwnerGate> }`
    expect(jsxUsage(inside, 'F')).toEqual({ total: 1, outsideGate: 0 })
    expect(jsxUsage(outside, 'F')).toEqual({ total: 1, outsideGate: 1 })
    expect(jsxUsage(noUser, 'F')).toEqual({ total: 1, outsideGate: 1 })
    expect(jsxUsage(early, 'F')).toEqual({ total: 2, outsideGate: 1 })
  })
})
