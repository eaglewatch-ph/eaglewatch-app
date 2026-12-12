import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'
import {
  DDO_SIGNATORY_FIELD_SLOTS,
  SIGNATURE_SETTING_SLOTS,
  SIGNATURE_SLOTS,
  SIGNATURE_SLOT_SETTING_KEYS,
  ddoSignatoryEntries,
  isLegacyPublicSignaturePath,
  isSafeSignaturePath,
  isSignatureRef,
  isSignatureSlot,
  legacyObjectPath,
  lookupSignatureImage,
  signatureKey,
  signatureRefPath,
  toSignatureRef,
} from './slots'

describe('slots maps', () => {
  it('every slot has exactly one app_settings key, and the two maps are inverses', () => {
    expect(Object.keys(SIGNATURE_SLOT_SETTING_KEYS).sort()).toEqual([...SIGNATURE_SLOTS].sort())
    for (const [key, slot] of Object.entries(SIGNATURE_SETTING_SLOTS)) {
      expect(SIGNATURE_SLOT_SETTING_KEYS[slot as keyof typeof SIGNATURE_SLOT_SETTING_KEYS]).toBe(key)
    }
  })

  it('the DDO signatory fields cover the four DDO slots', () => {
    expect(Object.values(DDO_SIGNATORY_FIELD_SLOTS).sort()).toEqual(
      ['ddo-admin-officer', 'ddo-custodian', 'ddo-ops-manager', 'ddo-president'],
    )
  })
})

describe('sig: refs', () => {
  it('round-trips a bucket path and ignores surrounding whitespace', () => {
    expect(toSignatureRef('ddo-president/abc.png')).toBe('sig:ddo-president/abc.png')
    expect(isSignatureRef('  sig:ddo-president/abc.png ')).toBe(true)
    expect(signatureRefPath(' sig:ddo-president/abc.png ')).toBe('ddo-president/abc.png')
  })

  it.each(['', '/ddo/sample-signature.png', 'https://x.test/sig:a.png', 'SIG:a'])('%j is not a sig: ref', (ref) => {
    expect(isSignatureRef(ref)).toBe(false)
  })
})

describe('isSafeSignaturePath — a strict allowlist; a stored ref is never trusted as a path', () => {
  it.each([
    'ddo-president/3f2b8c1e-5d4a-4e7b-9c10-2a6f8d1b7e90.png', // <slot>/<uuid>.<ext> from the Settings upload
    'ao-approver/3f2b8c1e-5d4a-4e7b-9c10-2a6f8d1b7e90.jpg',
    'ddo-admin-officer/3f2b8c1e-5d4a-4e7b-9c10-2a6f8d1b7e90.webp',
    'x/y.JPEG',
    ...SIGNATURE_SLOTS.map((slot) => legacyObjectPath(slot)), // legacy/<slot>.png
    'ddo-president/abc.png',
    'a.png',
    'a.b_c-d.png',
  ])('accepts %s', (p) => {
    expect(isSafeSignaturePath(p)).toBe(true)
  })

  it.each([
    ['empty', ''],
    ['a leading slash', '/ddo-president/abc.png'],
    ['dot-dot', '../other-bucket/x.png'],
    ['nested dot-dot', 'ddo-president/../../x.png'],
    ['a dot-dot inside a name', 'a..b.png'],
    ['a backslash', 'ddo-president\\abc.png'],
    ['a NUL byte', 'ddo-president/abc.png\0.txt'],
    ['a newline', 'ddo-president/abc\n.png'],
    ['an over-long path', `${'a'.repeat(201)}.png`],
    ['percent-encoded dots', '%2e%2e/%2e%2e/other-bucket/x.png'],
    ['mixed encoded dots', '.%2e/x.png'],
    ['an encoded slash', 'ddo-president%2Fabc.png'],
    ['an encoded slash (lowercase)', 'ddo-president%2fabc.png'],
    ['dot-dot + encoded slash', '..%2fother-bucket%2fx.png'],
    ['dot-dot + encoded slash, upper', '..%2Fx.png'],
    ['an encoded backslash', 'ddo-president%5cabc.png'],
    ['a double-encoded dot', '%252e%252e/x.png'],
    ['any percent sign', 'ddo-president/a%20b.png'],
    ['a leading ./', './ddo-president/abc.png'],
    ['an inner ./', 'ddo-president/./abc.png'],
    ['a lone dot segment', '.'],
    ['a lone dot-dot segment', '..'],
    ['a trailing slash', 'ddo-president/abc.png/'],
    ['a trailing slash on a folder', 'ddo-president/'],
    ['a doubled slash', 'ddo-president//abc.png'],
    ['fullwidth dots', '\uff0e\uff0e/x.png'],
    ['a fullwidth slash', 'ddo-president\uff0fabc.png'],
    ['a dot-dot lookalike (two-dot leader)', '\u2025/x.png'],
    ['a Cyrillic lookalike letter', 'ddo-pr\u0435sident/abc.png'],
    ['a space', 'ddo-president/a b.png'],
    ['a trailing space', 'ddo-president/abc.png '],
    ['a trailing newline', 'ddo-president/abc.png\n'],
    ['a hidden file', 'ddo-president/.abc.png'],
    ['a segment starting with a dash', '-x/abc.png'],
    ['no image extension', 'ddo-president/abc'],
    ['a non-image extension', 'ddo-president/abc.svg'],
    ['an image extension that is not at the end', 'ddo-president/abc.png.exe'],
    ['an extension only', '.png'],
    ['a colon (another bucket syntax)', 'other-bucket:x.png'],
    ['a query string', 'ddo-president/abc.png?download=1'],
    ['a fragment', 'ddo-president/abc.png#x'],
  ])('refuses %s', (_label, p) => {
    expect(isSafeSignaturePath(p)).toBe(false)
  })
})

describe('the path is checked as-is and never decoded', () => {
  it('refuses a non-string without throwing', () => {
    expect(isSafeSignaturePath(undefined as unknown as string)).toBe(false)
    expect(isSafeSignaturePath(null as unknown as string)).toBe(false)
    expect(isSafeSignaturePath(42 as unknown as string)).toBe(false)
  })

  it('nothing in lib/signatures decodes a path (what is checked is exactly what is downloaded)', () => {
    for (const file of ['slots.ts', 'resolve.ts']) {
      const src = fs.readFileSync(path.join(__dirname, file), 'utf8')
      expect(src).not.toMatch(/decodeURI|unescape|decodeURIComponent/)
    }
  })
})

describe('isSignatureSlot', () => {
  it.each(SIGNATURE_SLOTS)('%s is a slot', (slot) => expect(isSignatureSlot(slot)).toBe(true))
  it.each(['', 'ddo', '../x', 'DDO-PRESIDENT', 'legacy/ddo-president', undefined, null, 7])('%j is not a slot', (v) => {
    expect(isSignatureSlot(v)).toBe(false)
  })
})

describe('isLegacyPublicSignaturePath', () => {
  it.each([
    '/ddo/sample-signature.png',
    'ddo/sample-signature.png',
    '/signatures/sample.png',
    'signatures/sample.png',
    '  /signatures/sample.jpg  ',
    '/ddo/SAMPLE-SIGNATURE.PNG',
    '/ddo/sample.webp',
  ])('%j is a legacy bundled signature path', (ref) => {
    expect(isLegacyPublicSignaturePath(ref)).toBe(true)
  })

  it.each(['/ddo/banner.png', 'ddo/banner.png', '/ddo/BANNER.PNG', '  ddo/banner.png '])(
    '%j is the letterhead banner, NOT a signature',
    (ref) => {
      expect(isLegacyPublicSignaturePath(ref)).toBe(false)
    },
  )

  it.each([
    ['blank', ''],
    ['a sig: ref', 'sig:ddo-president/abc.png'],
    ['an https url', 'https://x.test/ddo/sample.png'],
    ['a data url', 'data:image/png;base64,AAAA'],
    ['another public folder', '/icons/sample.png'],
    ['a non-image', '/ddo/notes.txt'],
    ['a nested path', '/ddo/sub/sample.png'],
    ['dot-dot traversal', '/ddo/../.env.local.png'],
    ['a path outside the two folders', '/other/ddo/sample.png'],
  ])('%s is not legacy', (_label, ref) => {
    expect(isLegacyPublicSignaturePath(ref)).toBe(false)
  })
})

describe('legacyObjectPath / signatureKey / lookupSignatureImage', () => {
  it('legacy objects are keyed by slot', () => {
    expect(legacyObjectPath('ddo-president')).toBe('legacy/ddo-president.png')
    expect(legacyObjectPath('ao-preparer')).toBe('legacy/ao-preparer.png')
  })

  it('looks an image up by slot AND ref (the same ref in two roles stays two entries)', () => {
    const images = {
      [signatureKey('ao-approver', '/signatures/sample.png')]: 'data:image/jpeg;base64,APPROVER',
      [signatureKey('ao-preparer', '/signatures/sample.png')]: 'data:image/jpeg;base64,PREPARER',
    }
    expect(lookupSignatureImage(images, 'ao-approver', '/signatures/sample.png')).toBe('data:image/jpeg;base64,APPROVER')
    expect(lookupSignatureImage(images, 'ao-preparer', ' /signatures/sample.png ')).toBe('data:image/jpeg;base64,PREPARER')
  })

  it('is null for a blank ref, a missing entry or a missing map', () => {
    expect(lookupSignatureImage({}, 'ao-approver', '')).toBeNull()
    expect(lookupSignatureImage({}, 'ao-approver', null)).toBeNull()
    expect(lookupSignatureImage({}, 'ao-approver', 'sig:a.png')).toBeNull()
    expect(lookupSignatureImage(undefined, 'ao-approver', 'sig:a.png')).toBeNull()
  })
})

describe('ddoSignatoryEntries', () => {
  const s = {
    presidentSignatureUrl: 'sig:ddo-president/a.png',
    opsManagerSignatureUrl: ' /ddo/sample-signature.png ',
    custodianSignatureUrl: 'sig:ddo-custodian/c.png',
    adminOfficerSignatureUrl: '',
  }

  it('tags each non-blank ref with its slot', () => {
    expect(ddoSignatoryEntries(s)).toEqual([
      { ref: 'sig:ddo-president/a.png', slot: 'ddo-president' },
      { ref: '/ddo/sample-signature.png', slot: 'ddo-ops-manager' },
      { ref: 'sig:ddo-custodian/c.png', slot: 'ddo-custodian' },
    ])
  })

  it('leaves out a hidden additional signatory but never a primary one', () => {
    const all = { ...s, adminOfficerSignatureUrl: 'sig:ddo-admin-officer/d.png' }
    expect(ddoSignatoryEntries(all, { showCustodian: false }).map((e) => e.slot)).toEqual(
      ['ddo-president', 'ddo-ops-manager', 'ddo-admin-officer'],
    )
    expect(ddoSignatoryEntries(all, { showAdminOfficer: false }).map((e) => e.slot)).toEqual(
      ['ddo-president', 'ddo-ops-manager', 'ddo-custodian'],
    )
    expect(ddoSignatoryEntries(all, { showCustodian: false, showAdminOfficer: false }).map((e) => e.slot)).toEqual(
      ['ddo-president', 'ddo-ops-manager'],
    )
  })
})
