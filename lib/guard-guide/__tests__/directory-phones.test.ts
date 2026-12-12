import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkDirectoryNames, parseDirectoryNames } from '../directory-names'
import { checkDirectoryPhones, parseDirectoryPhones } from '../directory-phones'

// Synthetic 0900 000 numbers only.
const A = { display: '0900 000 0901', e164: '+639000000901' }
const B = { display: '0900 000 0902', e164: '+639000000902', network: 'Globe' }
const IDS = ['alpha', 'beta']
const env = (o: unknown) => JSON.stringify(o)

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('checkDirectoryPhones (the production build gate)', () => {
  it('passes a complete, valid map', () => {
    expect(checkDirectoryPhones(env({ alpha: [A], beta: [B] }), IDS)).toEqual([])
  })

  // Failure caught: a production deploy without the env (or with a broken one) ships placeholder numbers to guards.
  it.each([
    ['missing', undefined],
    ['unparsable', '{not json'],
    ['missing one directory id', env({ alpha: [A] })],
    ['an unknown id', env({ alpha: [A], beta: [B], gamma: [A] })],
    ['a display that is a different number than e164', env({ alpha: [A], beta: [{ display: '0900 000 0903', e164: '+639000000902' }] })],
  ])('reports a problem when the env is %s', (_label, raw) => {
    expect(checkDirectoryPhones(raw, IDS).length).toBeGreaterThan(0)
  })

  it('names the id but never a number', () => {
    const problems = checkDirectoryPhones(env({ alpha: [A] }), IDS).join(' ')
    expect(problems).toContain('beta')
    expect(problems).not.toContain('0901')
  })
})

describe('parseDirectoryPhones', () => {
  // Failure caught: one bad entry leaving a half-applied map, so some guards get real numbers and others placeholders.
  it.each([
    ['a bad e164', env({ alpha: [A], beta: [{ display: '0900 000 0903', e164: '+63900' }] })],
    ['an empty array', env({ alpha: [A], beta: [] })],
    // Failure caught: a typo in one field sends guards to two numbers (the Guard Guide dials e164; licence notices use display).
    ['a display that is a different number than e164', env({ alpha: [A], beta: [{ display: '0900 000 0903', e164: '+639000000902' }] })],
  ])('rejects the whole map for %s', (_label, raw) => {
    const r = parseDirectoryPhones(raw)
    expect(r.error).not.toBeNull()
    expect(r.phones).toEqual({})
  })

  it('accepts a display with spaces or dashes when it is the same number as e164', () => {
    const dashed = { display: '0900-000-0902', e164: '+639000000902' }
    expect(parseDirectoryPhones(env({ alpha: [A], beta: [dashed] })).error).toBeNull()
  })

  // Failure caught: a display written in international form is the same number but fails the check, which fails the production build.
  it.each(['+63 900 000 0902', '63 900 000 0902'])('accepts the international display form %s for the same number', (display) => {
    expect(parseDirectoryPhones(env({ alpha: [A], beta: [{ display, e164: '+639000000902' }] })).error).toBeNull()
  })

  it('still rejects an international display that is a different number', () => {
    const other = { display: '+63 900 000 0903', e164: '+639000000902' }
    expect(parseDirectoryPhones(env({ alpha: [A], beta: [other] })).error).not.toBeNull()
  })

  it('accepts a valid map as is', () => {
    expect(parseDirectoryPhones(env({ alpha: [A], beta: [B] }))).toEqual({ phones: { alpha: [A], beta: [B] }, error: null })
  })
})

describe('directoryPhones (env value over placeholder)', () => {
  // Failure caught: the env entry ignored (guards keep seeing the placeholder), or applied to the wrong contact.
  it('a valid env entry replaces the placeholder for that id; other ids keep theirs', async () => {
    vi.resetModules()
    vi.stubEnv('NEXT_PUBLIC_GUARD_GUIDE_CONTACT_PHONES', env({ alpha: [A] }))
    const { directoryPhones } = await import('../directory-phones')
    const placeholder = [{ display: '0900 000 0001', e164: '+639000000001' }]
    expect(directoryPhones('alpha', placeholder)).toEqual([A])
    expect(directoryPhones('beta', placeholder)).toBe(placeholder)
  })
})

// The people's names: same env mechanism and production gate as the phones (NEXT_PUBLIC_GUARD_GUIDE_NAMES). Invented names only.
describe('checkDirectoryNames (the production build gate)', () => {
  it('passes a complete, valid map', () => {
    expect(checkDirectoryNames(env({ alpha: 'Test Person One', beta: 'Test Person Two' }), IDS)).toEqual([])
  })

  // Failure caught: a production deploy without the names env (or with a broken one) shows placeholder names to guards.
  it.each([
    ['missing', undefined],
    ['unparsable', '{not json'],
    ['missing one directory id', env({ alpha: 'Test Person One' })],
    ['an unknown id', env({ alpha: 'Test Person One', beta: 'Test Person Two', gamma: 'Test Person Three' })],
    ['a blank name', env({ alpha: 'Test Person One', beta: '  ' })],
  ])('reports a problem when the env is %s', (_label, raw) => {
    expect(checkDirectoryNames(raw, IDS).length).toBeGreaterThan(0)
  })

  it('names the id but never a name', () => {
    const problems = checkDirectoryNames(env({ alpha: 'Test Person One' }), IDS).join(' ')
    expect(problems).toContain('beta')
    expect(problems).not.toContain('Test Person')
  })
})

describe('parseDirectoryNames', () => {
  // Failure caught: one bad entry leaving a half-applied map, so some contacts get real names and others placeholders.
  it('rejects the whole map when one entry is not a string', () => {
    const r = parseDirectoryNames(env({ alpha: 'Test Person One', beta: 7 }))
    expect(r.error).not.toBeNull()
    expect(r.names).toEqual({})
  })

  it('accepts a valid map and trims each name', () => {
    expect(parseDirectoryNames(env({ alpha: ' Test Person One ' }))).toEqual({ names: { alpha: 'Test Person One' }, error: null })
  })
})

describe('directoryName (env value over placeholder)', () => {
  // Failure caught: the env name ignored (guards keep seeing the placeholder), or applied to the wrong contact.
  it('a valid env entry replaces the placeholder for that id; other ids keep theirs', async () => {
    vi.resetModules()
    vi.stubEnv('NEXT_PUBLIC_GUARD_GUIDE_NAMES', env({ alpha: 'Test Person One' }))
    const { directoryName } = await import('../directory-names')
    expect(directoryName('alpha', 'Placeholder One')).toBe('Test Person One')
    expect(directoryName('beta', 'Placeholder Two')).toBe('Placeholder Two')
  })
})
