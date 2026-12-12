import { describe, it, expect } from 'vitest'
import {
  classifyNeverFiled,
  type NeverFiledCandidate,
  type NeverFiledRoster,
} from '../never-filed-attendance'

function det(over: Partial<NeverFiledCandidate> = {}): NeverFiledCandidate {
  return { id: 'd1', name: 'Alpha Site', ...over }
}

function roster(over: Partial<NeverFiledRoster> = {}): NeverFiledRoster {
  return { activeGuards: 5, withAccounts: 0, ...over }
}

describe('classifyNeverFiled', () => {
  it('drops sites with no active guards — a shell record is not a gap', () => {
    // Bucket A: the "(Unguarded)" / "ADHOC" placeholder rows. They correctly
    // never file, and must never appear in the worklist.
    const out = classifyNeverFiled(
      [det({ id: 'shell' })],
      new Map([['shell', roster({ activeGuards: 0, withAccounts: 0 })]]),
    )
    expect(out).toEqual([])
  })

  it('drops sites absent from the roster map entirely', () => {
    expect(classifyNeverFiled([det({ id: 'nope' })], new Map())).toEqual([])
  })

  it('flags a site whose guards HAVE accounts as danger — they can file and do not', () => {
    const [item] = classifyNeverFiled(
      [det({ id: 'd1', name: 'Omega Ortigas' })],
      new Map([['d1', roster({ activeGuards: 25, withAccounts: 3 })]]),
    )
    expect(item.severity).toBe('danger')
    expect(item.name).toBe('Omega Ortigas')
    expect(item.subText).toContain('25 guards')
    expect(item.subText).toContain('3 with app accounts')
  })

  it('flags a site with no accounts as warn — blocked on provisioning first', () => {
    const [item] = classifyNeverFiled(
      [det({ id: 'd1' })],
      new Map([['d1', roster({ activeGuards: 4, withAccounts: 0 })]]),
    )
    expect(item.severity).toBe('warn')
    expect(item.subText).toContain('no app accounts yet')
  })

  it('singularises one guard', () => {
    const [item] = classifyNeverFiled(
      [det({ id: 'd1' })],
      new Map([['d1', roster({ activeGuards: 1, withAccounts: 0 })]]),
    )
    expect(item.subText).toContain('1 guard,')
    expect(item.subText).not.toContain('1 guards')
  })

  it('sorts worst-first: danger before warn, then by headcount desc', () => {
    const out = classifyNeverFiled(
      [
        det({ id: 'small-danger', name: 'Small Danger' }),
        det({ id: 'big-warn', name: 'Big Warn' }),
        det({ id: 'big-danger', name: 'Big Danger' }),
      ],
      new Map([
        ['small-danger', roster({ activeGuards: 2, withAccounts: 1 })],
        ['big-warn', roster({ activeGuards: 90, withAccounts: 0 })],
        ['big-danger', roster({ activeGuards: 30, withAccounts: 10 })],
      ]),
    )
    expect(out.map((i) => i.id)).toEqual(['big-danger', 'small-danger', 'big-warn'])
  })

  it('carries a map deep-link so the site can be found on the workforce map', () => {
    const [item] = classifyNeverFiled(
      [det({ id: 'abc' })],
      new Map([['abc', roster()]]),
    )
    expect(item.mapHref).toContain('focus=abc')
    expect(item.href).toContain('abc')
  })
})
