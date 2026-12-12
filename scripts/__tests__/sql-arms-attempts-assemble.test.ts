import { describe, expect, it } from 'vitest'
import { assembleArms, canonicalJson, executionHash } from '../lib/sql-arms-attempts.mjs'

const spec = {
  fixture: 'F;',
  payload: 'P;',
  check: 'C;',
  arms: [
    { name: 'plain', expect: 'pass' },
    { name: 'own', setup: 'S;', payload: 'P2;', inject: 'I;', check: 'C2;', expectError: 'boom', alsoExpect: ['x'] },
    { name: 'race', setup: 'S;', race: { s1: 'R1;', s2: 'R2;' }, expect: 'pass' },
  ],
}

describe('assembleArms', () => {
  it('builds exactly the statement order the runner executes', () => {
    const a = assembleArms(spec, 'P;')
    expect(a.image).toBe('postgres:17-alpine')
    expect(a.roles).toEqual(['anon', 'authenticated', 'service_role'])
    expect(a.arms[0]).toEqual({ name: 'plain', expect: 'pass', kind: 'single', sql: ['F;', '', 'P;', '', 'C;'].join('\n') })
    expect(a.arms[1]).toMatchObject({ kind: 'single', sql: ['F;', 'S;', 'P2;', 'I;', 'C2;'].join('\n'), expectError: 'boom', alsoExpect: ['x'] })
    expect(a.arms[2]).toEqual({
      name: 'race', expect: 'pass', kind: 'race', race: { s1: 'R1;', s2: 'R2;' },
      pre: ['F;', 'S;', 'P;', ''].join('\n'), check: 'C;',
    })
  })
  it('honours spec.image and spec.roles', () => {
    const a = assembleArms({ ...spec, image: 'postgres:16', roles: ['a'] }, 'P;')
    expect(a.image).toBe('postgres:16')
    expect(a.roles).toEqual(['a'])
  })
  it('reads each arm field exactly once (a getter cannot answer twice)', () => {
    let reads = 0
    const arm = { name: 'g', expect: 'pass', get setup() { reads++; return reads === 1 ? 'A;' : 'B;' } }
    const a = assembleArms({ ...spec, arms: [arm] }, 'P;')
    expect(reads).toBe(1)
    expect(a.arms[0]).toMatchObject({ sql: expect.stringContaining('A;') })
  })
})

describe('assembleArms with spec.template', () => {
  const tspec = {
    ...spec,
    template: 'T;',
    arms: [
      { name: 'plain', expect: 'pass' },
      { name: 'own', setup: 'S;', inject: 'I;', expectError: 'boom' },
      { name: 'race', race: { s1: 'R1;', s2: 'R2;' }, expect: 'pass' },
      { name: 'bare', fromTemplate: false, setup: 'S;', expectError: 'stray' },
    ],
  }
  it('builds fixture + template once and drops the fixture from every arm that starts from the copy', () => {
    const a = assembleArms(tspec, 'P;')
    expect(a.template).toBe('F;\nT;')
    expect(a.arms[0]).toEqual({ name: 'plain', expect: 'pass', fromTemplate: true, kind: 'single', sql: ['', 'P;', '', 'C;'].join('\n') })
    expect(a.arms[1]).toMatchObject({ fromTemplate: true, sql: ['S;', 'P;', 'I;', 'C;'].join('\n') })
    expect(a.arms[2]).toMatchObject({ fromTemplate: true, kind: 'race', pre: ['', 'P;', ''].join('\n'), check: 'C;' })
  })
  it('an arm with fromTemplate: false still runs the fixture (and never the template)', () => {
    const a = assembleArms(tspec, 'P;')
    expect(a.arms[3]).toMatchObject({ fromTemplate: false, sql: ['F;', 'S;', 'P;', '', 'C;'].join('\n') })
    expect(JSON.stringify(a.arms[3])).not.toContain('T;')
  })
  it('a spec without template assembles exactly as before (no new keys, same hash)', () => {
    const a = assembleArms(spec, 'P;')
    expect(Object.keys(a)).toEqual(['image', 'roles', 'arms'])
    for (const arm of a.arms) expect(arm).not.toHaveProperty('fromTemplate')
  })
  it('the template is part of the execution hash', () => {
    expect(executionHash(assembleArms(tspec, 'P;'))).not.toBe(executionHash(assembleArms({ ...tspec, template: 'T2;' }, 'P;')))
  })
  it('refuses a malformed template or fromTemplate', () => {
    expect(() => assembleArms({ ...tspec, template: '  ' }, 'P;')).toThrow(/non-empty/)
    expect(() => assembleArms({ ...tspec, template: 1 }, 'P;')).toThrow(/non-empty/)
    expect(() => assembleArms({ ...spec, arms: [{ name: 'x', fromTemplate: false, expect: 'pass' }] }, 'P;')).toThrow(/needs spec.template/)
    expect(() => assembleArms({ ...tspec, arms: [{ name: 'x', fromTemplate: 'no', expect: 'pass' }] }, 'P;')).toThrow(/true or false/)
  })
})

describe('executionHash / canonicalJson', () => {
  it('is key-order independent and 64-hex', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}')
    const h = executionHash(assembleArms(spec, 'P;'))
    expect(h).toMatch(/^[0-9a-f]{64}$/)
    expect(executionHash(assembleArms(spec, 'P;'))).toBe(h)
  })
  it('changes when any assembled byte changes', () => {
    const h = executionHash(assembleArms(spec, 'P;'))
    expect(executionHash(assembleArms(spec, 'P; '))).not.toBe(h)
    expect(executionHash(assembleArms({ ...spec, image: 'postgres:16' }, 'P;'))).not.toBe(h)
  })
})
