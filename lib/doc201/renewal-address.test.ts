import { describe, it, expect, vi } from 'vitest'
import {
  isAddressDoc,
  isAddressDocType,
  parseApproverCheck,
  approverCheckLabel,
  selectionKey,
  ADDRESS_CHECK_REQUIRED,
  ADDRESS_CHECK_NEEDS_SCAN,
  ADDRESS_NONE_ON_FILE,
  ADDRESS_SAME_AS_ON_FILE_APPROVER,
  ADDRESS_RELOAD,
  normalizeAddress,
  validateProposedAddress,
  ADDRESS_CITY_REQUIRED,
  ADDRESS_BAD_CHARS,
  ADDRESS_TOO_LONG,
} from '@/lib/doc201/renewal-address'

const loadEmployeePii = vi.fn()
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: (...a: unknown[]) => loadEmployeePii(...a) }))
import { addressSnapshot, loadAddressOnFile } from '@/lib/doc201/renewal-address-server'

describe('isAddressDoc', () => {
  it('is true for the three clearances and the licence upload key, false for the others', () => {
    // A medical or drug-test renewal must never be asked for an address (it would block the upload on a question that does not apply).
    for (const k of ['nbi_clearance', 'barangay_clearance', 'police_clearance', 'lesc']) expect(isAddressDoc(k)).toBe(true)
    for (const k of ['medical_cert', 'drug_test', 'neuro_psych', 'chest_xray', 'security_license']) expect(isAddressDoc(k)).toBe(false)
  })
})

describe('addressSnapshot', () => {
  const a = { street: '12 Mabini St', barangay: 'San Roque', city: 'Pasig', province: 'Metro Manila' }
  it('is stable across whitespace and blank-vs-null, so an unchanged address never reads as changed', () => {
    const same = addressSnapshot('e1', { street: '  12   Mabini\tSt ', barangay: 'San Roque ', city: ' Pasig', province: 'Metro  Manila' })
    expect(same).toBe(addressSnapshot('e1', a))
    expect(addressSnapshot('e1', { ...a, barangay: '   ' })).toBe(addressSnapshot('e1', { ...a, barangay: null }))
    expect(addressSnapshot('e1', a)).toMatch(/^[0-9a-f]{64}$/)
  })
  it('changes when any line, the spelling, or the employee changes', () => {
    const base = addressSnapshot('e1', a)
    expect(addressSnapshot('e1', { ...a, street: '13 Mabini St' })).not.toBe(base)
    expect(addressSnapshot('e1', { ...a, city: 'pasig' })).not.toBe(base)
    expect(addressSnapshot('e2', a)).not.toBe(base)
    // a "|" in one field must not be able to mimic a shift into the next one (the reason the input is a JSON array)
    expect(addressSnapshot('e1', { street: 'a|b', barangay: null, city: 'c', province: null }))
      .not.toBe(addressSnapshot('e1', { street: 'a', barangay: 'b|c', city: null, province: null }))
  })
})

describe('normalizeAddress', () => {
  it('trims, collapses whitespace and maps blank to null', () => {
    expect(normalizeAddress({ street: ' 1  A\n St ', barangay: '', city: 'X', province: undefined })).toEqual({ street: '1 A St', barangay: null, city: 'X', province: null })
    expect(normalizeAddress(null)).toEqual({ street: null, barangay: null, city: null, province: null })
  })
})

describe('validateProposedAddress', () => {
  it('requires a city (NULL, blank, tab-only) so a city-less proposal never reaches the approver', () => {
    for (const city of [null, undefined, '', '   ', '\t\t']) {
      expect(validateProposedAddress({ street: '1 A St', city })).toEqual({ error: ADDRESS_CITY_REQUIRED })
    }
  })
  it('returns the normalized value when valid', () => {
    expect(validateProposedAddress({ street: ' 1  A St ', barangay: null, city: ' Pasig ', province: '' })).toEqual({
      ok: true, value: { street: '1 A St', barangay: null, city: 'Pasig', province: null },
    })
  })
  it('enforces the limits at the boundary: street 200, the others 100', () => {
    expect(validateProposedAddress({ street: 's'.repeat(200), barangay: 'b'.repeat(100), city: 'c'.repeat(100), province: 'p'.repeat(100) })).toMatchObject({ ok: true })
    for (const over of [{ street: 's'.repeat(201) }, { barangay: 'b'.repeat(101) }, { city: 'c'.repeat(101) }, { province: 'p'.repeat(101) }]) {
      expect(validateProposedAddress({ city: 'Pasig', ...over })).toEqual({ error: ADDRESS_TOO_LONG })
    }
  })
  it('counts code points like the SQL: 100 supplementary-plane characters fit, 101 do not', () => {
    const emoji = String.fromCodePoint(0x1f600) // one code point, two UTF-16 units
    expect(validateProposedAddress({ city: emoji.repeat(100) })).toMatchObject({ ok: true })
    expect(validateProposedAddress({ city: emoji.repeat(101) })).toEqual({ error: ADDRESS_TOO_LONG })
    expect(validateProposedAddress({ city: 'Pasig', street: emoji.repeat(200) })).toMatchObject({ ok: true })
  })
  it('refuses control characters but not ordinary line breaks (which collapse to a space)', () => {
    expect(validateProposedAddress({ street: 'a\u0000b', city: 'Pasig' })).toEqual({ error: ADDRESS_BAD_CHARS })
    expect(validateProposedAddress({ street: 'a\u007fb', city: 'Pasig' })).toEqual({ error: ADDRESS_BAD_CHARS })
    expect(validateProposedAddress({ street: 'a\nb', city: 'Pasig' })).toMatchObject({ ok: true, value: { street: 'a b' } })
  })
  it('refuses a non-string field instead of coercing it', () => {
    expect(validateProposedAddress({ city: 'Pasig', street: 12 as unknown as string })).toEqual({ error: ADDRESS_BAD_CHARS })
  })
})

describe('loadAddressOnFile', () => {
  it('returns the normalized address, and null when the employee row is missing', async () => {
    loadEmployeePii.mockResolvedValueOnce(new Map([['e1', { street: ' 1  A St', barangay: null, city: 'Pasig', province: '' }]]))
    expect(await loadAddressOnFile('e1', 'test')).toEqual({ street: '1 A St', barangay: null, city: 'Pasig', province: null })
    expect(loadEmployeePii).toHaveBeenCalledWith(['e1'], ['street', 'barangay', 'city', 'province'], 'test')
    loadEmployeePii.mockResolvedValueOnce(new Map())
    expect(await loadAddressOnFile('gone', 'test')).toBeNull()
  })
})

describe('isAddressDocType', () => {
  it('maps the stored licence key to the address check, which the upload-key list alone never matches', () => {
    // A licence renewal (document_types.key security_license) skipping the approver check because only the upload key lesc matched.
    expect(isAddressDocType('security_license')).toBe(true)
    expect(isAddressDocType('nbi_clearance')).toBe(true)
    expect(isAddressDocType('medical_cert')).toBe(false)
    expect(isAddressDoc('security_license')).toBe(false)
  })
})

describe('parseApproverCheck', () => {
  const onFile = { street: '12 Example St', barangay: 'Test Brgy', city: 'Pasig', province: null }
  it('refuses a missing kind, an unread scan, a malformed baseline and nothing on file with fixed sentences', () => {
    // An approve that slips through without any check, or that stores a tick made on a scan nobody opened.
    expect(parseApproverCheck(undefined)).toEqual({ error: ADDRESS_CHECK_REQUIRED })
    expect(parseApproverCheck({ kind: 'nope' } as never)).toEqual({ error: ADDRESS_CHECK_REQUIRED })
    expect(parseApproverCheck({ kind: 'matches', expected: onFile, scanChecked: false })).toEqual({ error: ADDRESS_CHECK_NEEDS_SCAN })
    expect(parseApproverCheck({ kind: 'matches', expected: { street: 1 } as never, scanChecked: true })).toEqual({ error: ADDRESS_RELOAD })
    expect(parseApproverCheck({ kind: 'matches', expected: { street: null, barangay: ' ', city: null, province: null }, scanChecked: true }))
      .toEqual({ error: ADDRESS_NONE_ON_FILE })
  })
  it('accepts a tick and a different typed address, and refuses a typed address equal to the one on file ignoring spacing', () => {
    expect(parseApproverCheck({ kind: 'matches', expected: onFile, scanChecked: true })).toEqual({ ok: true, value: { kind: 'matches', expected: onFile } })
    const typed = parseApproverCheck({ kind: 'corrected', value: { ...onFile, city: 'Makati' }, expected: onFile, scanChecked: true })
    expect(typed).toEqual({ ok: true, value: { kind: 'corrected', value: { ...onFile, city: 'Makati' }, expected: onFile } })
    // typing the on-file address again is a tick, not a correction (it would store a no-op "correction" in the History)
    expect(parseApproverCheck({ kind: 'corrected', value: { street: ' 12   Example St', barangay: 'Test Brgy', city: 'Pasig ', province: '' }, expected: onFile, scanChecked: true }))
      .toEqual({ error: ADDRESS_SAME_AS_ON_FILE_APPROVER })
    expect(parseApproverCheck({ kind: 'corrected', value: { street: 'x' }, expected: onFile, scanChecked: true })).toEqual({ error: ADDRESS_CITY_REQUIRED })
  })
})

describe('approverCheckLabel / selectionKey', () => {
  it('reads checked / corrected with the name, and (unknown) without one', () => {
    expect(approverCheckLabel('matches', 'Ana Test', '01 Dec 2026')).toBe('Address checked by Ana Test · 01 Dec 2026')
    expect(approverCheckLabel('corrected', null, '01 Dec 2026')).toBe('Address corrected by (unknown) · 01 Dec 2026')
  })
  it('keys a selection the same whatever its order, so only a real change of the set unticks the bulk box', () => {
    expect(selectionKey(['b', 'a'])).toBe(selectionKey(['a', 'b']))
    expect(selectionKey(['a'])).not.toBe(selectionKey(['a', 'b']))
  })
})
