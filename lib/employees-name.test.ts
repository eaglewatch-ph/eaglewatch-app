import { describe, it, expect } from 'vitest'
import { buildFullName, liftSurnameSuffix, normalizeSuffix, parseFullName } from './employees'

describe('normalizeSuffix', () => {
  it('nulls "no value" placeholder tokens', () => {
    for (const junk of ['N/A', 'n/a', 'NA', 'na', 'N.A.', 'None', 'none', '-', '–', '—', '.', '', '   ']) {
      expect(normalizeSuffix(junk)).toBeNull()
    }
  })

  it('canonicalizes generational suffixes to one spelling', () => {
    expect(normalizeSuffix('jr')).toBe('Jr.')
    expect(normalizeSuffix('Jr')).toBe('Jr.')
    expect(normalizeSuffix('JR')).toBe('Jr.')
    expect(normalizeSuffix('Jr.')).toBe('Jr.')
    expect(normalizeSuffix('sr')).toBe('Sr.')
    expect(normalizeSuffix('Sr')).toBe('Sr.')
  })

  it('leaves V. and roman numerals untouched', () => {
    expect(normalizeSuffix('V.')).toBe('V.')
    expect(normalizeSuffix('III')).toBe('III')
    expect(normalizeSuffix(' II ')).toBe('II') // trims but keeps
    expect(normalizeSuffix('IV')).toBe('IV')
  })

  it('handles null/undefined', () => {
    expect(normalizeSuffix(null)).toBeNull()
    expect(normalizeSuffix(undefined)).toBeNull()
  })
})

describe('buildFullName (canonical comma format)', () => {
  it('renders "Last, First M."', () => {
    expect(buildFullName({ first_name: 'Juan', middle_name: 'P.', last_name: 'Cruz' }))
      .toBe('Cruz, Juan P.')
  })

  it('shortens a full middle name to an initial', () => {
    expect(buildFullName({ first_name: 'Timimi', middle_name: 'Viajedor', last_name: 'Baleba' }))
      .toBe('Baleba, Timimi V.')
  })

  it('drops a junk "N/A" suffix instead of appending it', () => {
    expect(buildFullName({ first_name: 'Razupu', middle_name: 'C.', last_name: 'Guyaya', suffix: 'N/A' }))
      .toBe('Guyaya, Razupu C.')
  })

  it('skips a placeholder middle name', () => {
    expect(buildFullName({ first_name: 'Milece', middle_name: 'N/A', last_name: 'Vocele' }))
      .toBe('Vocele, Milece')
  })

  it('appends a suffix when the last name does NOT already carry it', () => {
    expect(buildFullName({ first_name: 'Ceragu', middle_name: 'A.', last_name: 'Mizumi', suffix: 'Jr.' }))
      .toBe('Mizumi, Ceragu A. Jr.')
  })

  it('does NOT double a suffix already embedded in the last name', () => {
    expect(buildFullName({ first_name: 'Kanomi', middle_name: 'A.', last_name: 'Yadipu Jr', suffix: 'Jr.' }))
      .toBe('Yadipu Jr, Kanomi A.')
  })

  it('keeps a legitimate "V." middle initial', () => {
    expect(buildFullName({ first_name: 'Notile', middle_name: 'V.', last_name: 'Fomira' }))
      .toBe('Fomira, Notile V.')
  })

  it('cleans edge commas/whitespace in parts', () => {
    expect(buildFullName({ first_name: ', Yanoka', middle_name: 'D.', last_name: 'Setira Jr.' }))
      .toBe('Setira Jr., Yanoka D.')
    expect(buildFullName({ first_name: 'Juan', middle_name: '  ', last_name: 'Cruz', suffix: '' }))
      .toBe('Cruz, Juan')
  })

  it('returns "" when there is no last name (caller keeps the stored name)', () => {
    expect(buildFullName({ first_name: 'Leguse', middle_name: 'T.', last_name: '' })).toBe('')
    expect(buildFullName({ first_name: 'Leguse', last_name: null })).toBe('')
  })
})

describe('parseFullName', () => {
  describe('empty / null input → all nulls', () => {
    it('returns all nulls for null', () => {
      expect(parseFullName(null)).toEqual({ first_name: null, middle_name: null, last_name: null, suffix: null })
    })
    it('returns all nulls for undefined', () => {
      expect(parseFullName(undefined)).toEqual({ first_name: null, middle_name: null, last_name: null, suffix: null })
    })
    it('returns all nulls for empty string', () => {
      expect(parseFullName('')).toEqual({ first_name: null, middle_name: null, last_name: null, suffix: null })
    })
    it('returns all nulls for whitespace-only string', () => {
      expect(parseFullName('   ')).toEqual({ first_name: null, middle_name: null, last_name: null, suffix: null })
    })
  })

  describe('canonical comma format "Last, First [M.] [Suffix]"', () => {
    it('parses "Last, First M. Jr." — full canonical form', () => {
      expect(parseFullName('Badizu, Bafono C. Jr.')).toEqual({
        first_name: 'Bafono',
        middle_name: 'C.',
        last_name: 'Badizu',
        suffix: 'Jr.',
      })
    })

    it('parses "Last, First V." — single letter V is ALWAYS middle, never suffix', () => {
      expect(parseFullName('Fomira, Notile V.')).toEqual({
        first_name: 'Notile',
        middle_name: 'V.',
        last_name: 'Fomira',
        suffix: null,
      })
    })

    it('parses "Last, First V." — another V-as-middle guard case', () => {
      expect(parseFullName('Puleya, Cenogu V.')).toEqual({
        first_name: 'Cenogu',
        middle_name: 'V.',
        last_name: 'Puleya',
        suffix: null,
      })
    })

    it('parses "Last, First Second" — multi-word first, no middle', () => {
      expect(parseFullName('Gutira, Sera Allen')).toEqual({
        first_name: 'Sera Allen',
        middle_name: null,
        last_name: 'Gutira',
        suffix: null,
      })
    })

    it('parses "Last, First Second M." — multi-word first + middle initial', () => {
      expect(parseFullName('Gunoya, Voseti Ira F.')).toEqual({
        first_name: 'Voseti Ira',
        middle_name: 'F.',
        last_name: 'Gunoya',
        suffix: null,
      })
    })

    it('parses "Compound Last, First M." — compound last name', () => {
      expect(parseFullName('Dela Cruz, Juan P.')).toEqual({
        first_name: 'Juan',
        middle_name: 'P.',
        last_name: 'Dela Cruz',
        suffix: null,
      })
    })

    it('parses "Last, First V. Jr." — V middle + Jr suffix', () => {
      expect(parseFullName('Cruz, Juan V. Jr.')).toEqual({
        first_name: 'Juan',
        middle_name: 'V.',
        last_name: 'Cruz',
        suffix: 'Jr.',
      })
    })

    it('parses "Last, First III" — multi-char roman numeral is a suffix', () => {
      expect(parseFullName('Santos, Jose III')).toEqual({
        first_name: 'Jose',
        middle_name: null,
        last_name: 'Santos',
        suffix: 'III',
      })
    })

    it('parses "Last, First II" — II is suffix', () => {
      expect(parseFullName('Reyes, Pedro II')).toEqual({
        first_name: 'Pedro',
        middle_name: null,
        last_name: 'Reyes',
        suffix: 'II',
      })
    })

    it('normalizes suffix casing (jr → Jr.)', () => {
      expect(parseFullName('Santos, Jose jr')).toEqual({
        first_name: 'Jose',
        middle_name: null,
        last_name: 'Santos',
        suffix: 'Jr.',
      })
    })

    it('handles first-name-only after comma (no middle, no suffix)', () => {
      expect(parseFullName('Cruz, Juan')).toEqual({
        first_name: 'Juan',
        middle_name: null,
        last_name: 'Cruz',
        suffix: null,
      })
    })

    it('splits on FIRST comma only (last name may have no comma)', () => {
      expect(parseFullName('Santos, Maria Paz C.')).toEqual({
        first_name: 'Maria Paz',
        middle_name: 'C.',
        last_name: 'Santos',
        suffix: null,
      })
    })
  })

  // The Glide roster writes a generational suffix BEFORE the comma
  // ("Zunose Jr., Kazuce L."). Read as-is, "Jr." landed in last_name with an
  // empty suffix — 72 employees on prod on 2026-09-23, ~2 more per reseed round.
  describe('suffix written before the comma ("Last Jr., First")', () => {
    it('lifts "Jr." off the surname into suffix', () => {
      expect(parseFullName('Zunose Jr., Kazuce L.')).toEqual({
        first_name: 'Kazuce',
        middle_name: 'L.',
        last_name: 'Zunose',
        suffix: 'Jr.',
      })
    })

    it('lifts an undotted "Jr" and canonicalises it', () => {
      expect(parseFullName('Leyagu Jr, Fozuka A.').suffix).toBe('Jr.')
      expect(parseFullName('Leyagu Jr, Fozuka A.').last_name).toBe('Leyagu')
    })

    it('lifts roman numerals, keeping a compound or hyphenated surname intact', () => {
      expect(parseFullName('Leya III, Tipupu D.')).toMatchObject({ last_name: 'Leya', suffix: 'III' })
      expect(parseFullName('Rarace-Tino II, Yaguce T.')).toMatchObject({ last_name: 'Rarace-Tino', suffix: 'II' })
      expect(parseFullName('Dela Cruz IV, Juan')).toMatchObject({ last_name: 'Dela Cruz', suffix: 'IV' })
    })

    it('tolerates the sheet\'s double spaces and a space before the comma', () => {
      expect(parseFullName('Dinogu  Jr. , Leguse M.')).toMatchObject({ last_name: 'Dinogu', first_name: 'Leguse', suffix: 'Jr.' })
    })

    it('rebuilds to the canonical "Last, First M. Suffix" form', () => {
      expect(buildFullName(parseFullName('Zunose Jr., Kazuce L.'))).toBe('Zunose, Kazuce L. Jr.')
      expect(buildFullName(parseFullName('Leya III, Tipupu D.'))).toBe('Leya, Tipupu D. III')
    })

    it('never empties the surname: a surname that IS a suffix token stays', () => {
      expect(parseFullName('Jr, Juan')).toMatchObject({ last_name: 'Jr', suffix: null })
    })

    it('leaves the surname alone when a trailing suffix is already present', () => {
      expect(parseFullName('Leya III, Tipupu D. Jr.')).toMatchObject({ last_name: 'Leya III', suffix: 'Jr.' })
    })

    it('does not treat a single letter at the end of the surname as a suffix (V-bug guard)', () => {
      expect(parseFullName('Santos V, Maria')).toMatchObject({ last_name: 'Santos V', suffix: null })
    })
  })

  describe('non-comma (best-effort) format', () => {
    it('"Juan Cruz" → last=Cruz, first=Juan, no middle/suffix', () => {
      expect(parseFullName('Juan Cruz')).toEqual({
        first_name: 'Juan',
        middle_name: null,
        last_name: 'Cruz',
        suffix: null,
      })
    })

    it('single word → all goes to last_name', () => {
      expect(parseFullName('Santos')).toEqual({
        first_name: null,
        middle_name: null,
        last_name: 'Santos',
        suffix: null,
      })
    })
  })

  describe('round-trip: buildFullName(parseFullName(x)) === x', () => {
    const cases = [
      'Badizu, Bafono C. Jr.',
      'Fomira, Notile V.',
      'Gutira, Sera Allen',
      'Dela Cruz, Juan P.',
      'Gunoya, Voseti Ira F.',
      'Cruz, Juan V. Jr.',
    ]
    for (const name of cases) {
      it(`round-trips "${name}"`, () => {
        expect(buildFullName(parseFullName(name))).toBe(name)
      })
    }
  })
})

describe('liftSurnameSuffix', () => {
  it('splits a trailing generational suffix off the surname', () => {
    expect(liftSurnameSuffix('Zunose Jr.')).toEqual({ last_name: 'Zunose', suffix: 'Jr.' })
    expect(liftSurnameSuffix('Dela  Cruz III')).toEqual({ last_name: 'Dela Cruz', suffix: 'III' })
  })
  it('returns null when there is nothing to lift', () => {
    expect(liftSurnameSuffix('Zunose')).toBeNull()
    expect(liftSurnameSuffix('Jr')).toBeNull()
    expect(liftSurnameSuffix('Santos V')).toBeNull()
    expect(liftSurnameSuffix(null)).toBeNull()
  })
})
