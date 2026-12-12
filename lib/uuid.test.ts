import { describe, it, expect } from 'vitest'
import { UUID_RE, isUuid } from './uuid'

const LOWER = '5b936ff9-5475-4c72-b3dd-f163e6c865f2'

describe('isUuid', () => {
  it('accepts lower, upper and mixed case', () => {
    expect(isUuid(LOWER)).toBe(true)
    expect(isUuid(LOWER.toUpperCase())).toBe(true)
    expect(isUuid('5B936ff9-5475-4C72-b3dd-F163e6c865f2')).toBe(true)
  })

  it('accepts the nil uuid and ids with any version/variant nibble (Postgres does)', () => {
    expect(isUuid('00000000-0000-0000-0000-000000000000')).toBe(true)
    expect(isUuid('ffffffff-ffff-ffff-ffff-ffffffffffff')).toBe(true)
    expect(isUuid('3d490a70-94ce-11e2-9e96-0800200c9a66')).toBe(true)
  })

  it('rejects wrong lengths', () => {
    expect(isUuid(LOWER.slice(0, -1))).toBe(false)
    expect(isUuid(`${LOWER}0`)).toBe(false)
    expect(isUuid('')).toBe(false)
  })

  it('rejects a missing hyphen, misplaced hyphens and a 36-char hex/hyphen soup', () => {
    expect(isUuid(LOWER.replace(/-/g, ''))).toBe(false)
    expect(isUuid(LOWER.replace('-', ''))).toBe(false)
    expect(isUuid('5b936ff95-475-4c72-b3dd-f163e6c865f2')).toBe(false)
    expect(isUuid('-'.repeat(36))).toBe(false)
    expect(isUuid('a'.repeat(36))).toBe(false)
  })

  it('rejects non-hex characters', () => {
    expect(isUuid('5b936ff9-5475-4c72-b3dd-f163e6c865fg')).toBe(false)
    expect(isUuid('zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz')).toBe(false)
  })

  it('rejects anything with text around a valid uuid (anchors)', () => {
    expect(isUuid(` ${LOWER}`)).toBe(false)
    expect(isUuid(`${LOWER} `)).toBe(false)
    expect(isUuid(`${LOWER}\n`)).toBe(false)
    expect(isUuid(`x${LOWER}`)).toBe(false)
    expect(isUuid(`${LOWER}/x`)).toBe(false)
    expect(isUuid(`${LOWER}\n${LOWER}`)).toBe(false)
  })

  it('rejects non-strings', () => {
    for (const v of [undefined, null, 0, 1, true, {}, [], [LOWER], { toString: () => LOWER }]) {
      expect(isUuid(v)).toBe(false)
    }
  })

  it('rejects path-traversal-ish strings', () => {
    for (const v of ['../x', '../../etc/passwd', 'abc', `../${LOWER}`, `${LOWER}/../x`, '%2e%2e%2f']) {
      expect(isUuid(v)).toBe(false)
    }
  })

  it('narrows unknown to string', () => {
    const v: unknown = LOWER
    if (isUuid(v)) expect(v.length).toBe(36)
    else throw new Error('expected a uuid')
  })
})

describe('UUID_RE', () => {
  it('is not global/sticky, so repeated .test calls are stable', () => {
    expect(UUID_RE.flags).not.toMatch(/[gy]/)
    expect([UUID_RE.test(LOWER), UUID_RE.test(LOWER), UUID_RE.test(LOWER)]).toEqual([true, true, true])
  })
})
