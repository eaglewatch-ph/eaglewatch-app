import { describe, it, expect } from 'vitest'
import {
  foldAccents,
  normLoose,
  stripLeadingZeros,
  codeKey,
  codeVariants,
  nameTokens,
  searchNameQuery,
  pickBestGuard,
  pickBestDetachment,
  detachmentSheetParts,
  compareSheetGuardName,
  type GuardCandidate,
} from '@/lib/movements/import-match'

describe('foldAccents / normLoose', () => {
  it('strips diacritics so Ñetoba == Netoba', () => {
    expect(foldAccents('Ñetoba')).toBe('Netoba')
    expect(foldAccents('Niño')).toBe('Nino')
    expect(normLoose('  ZUGU  GUSE, Ragú  ')).toBe('zugu guse, ragu')
  })
})

describe('guard code normalization', () => {
  it('treats leading zeros as insignificant', () => {
    expect(stripLeadingZeros('04563')).toBe('4563')
    expect(stripLeadingZeros('4563')).toBe('4563')
    expect(codeKey('00017210')).toBe(codeKey('17210'))
  })
  it('keeps an all-zero / empty code from collapsing to nothing', () => {
    expect(stripLeadingZeros('0000')).toBe('0000')
    expect(stripLeadingZeros('')).toBe('')
  })
  it('produces dedup query variants (raw + zero-stripped)', () => {
    expect(codeVariants('04563').sort()).toEqual(['04563', '4563'])
    expect(codeVariants('4563')).toEqual(['4563'])
    expect(codeVariants('  ')).toEqual([])
  })
})

describe('name tokenization (order-independent, suffix-tolerant)', () => {
  it('nameTokens keeps ALL significant tokens for ranking (drops suffix/single chars)', () => {
    expect(nameTokens('Race Jr, Leguba S.')).toEqual(['race', 'leguba'])
    expect(nameTokens('Fovodi, Mimizu Balingbing Jr')).toEqual(['fovodi', 'mimizu', 'balingbing'])
  })
  it('searchNameQuery narrows to surname + FIRST given name', () => {
    // The DB abbreviates the middle name ("Bapuno H.") — searching the
    // spelled-out "Hermosa" would exclude the right guard, so it is dropped
    // from the query (kept only for ranking via nameTokens).
    expect(searchNameQuery('Fozuno, Bapuno Hermosa Jr')).toBe('fozuno bapuno')
    expect(searchNameQuery('Fovodi, Mimizu Balingbing Jr')).toBe('fovodi mimizu')
    expect(searchNameQuery('Race Jr, Leguba S.')).toBe('race leguba')
    expect(searchNameQuery('Cebapu, Bami Marvin Soreta')).toBe('cebapu bami')
  })
  it('searchNameQuery falls back to all tokens when there is no comma', () => {
    expect(searchNameQuery('Juan Dela Cruz')).toBe('juan dela cruz')
  })
})

// Realistic candidate shapes mirroring the live roster.
const mk = (o: Partial<GuardCandidate> & { id: string; full_name: string }): GuardCandidate => ({
  status: 'on_duty', detachment_id: null, detachment_name: null, ...o,
})

describe('pickBestGuard — disambiguation', () => {
  it('returns the sole candidate immediately', () => {
    const c = [mk({ id: 'a', full_name: 'Race, Leguba S. Jr.' })]
    expect(pickBestGuard(c, { sheetDetTokens: [], sheetNameTokens: nameTokens('Race Jr, Leguba S.') })?.id).toBe('a')
  })

  it('breaks a tie by the sheet detachment when two share a name', () => {
    const cands = [
      mk({ id: 'a', full_name: 'Race, Leguba S. Jr.', detachment_name: 'Celadon Tower 1' }),
      mk({ id: 'b', full_name: 'Race, Leguba D.', detachment_name: 'Store 149 EDSA' }),
    ]
    const pick = pickBestGuard(cands, {
      sheetDetTokens: detachmentSheetParts('Celadon Tower 1 (Celadon Park Manila Condominium Corp.)').core,
      sheetNameTokens: nameTokens('Race Jr, Leguba S.'),
    })
    expect(pick?.id).toBe('a')
  })

  it('breaks a tie by spelled-out name overlap when detachment is no help', () => {
    const cands = [
      mk({ id: 'a', full_name: 'Cebapu, Bami Marvin Soreta', detachment_name: 'X' }),
      mk({ id: 'b', full_name: 'Cebapu, Bami Vincent', detachment_name: 'Y' }),
    ]
    const pick = pickBestGuard(cands, {
      sheetDetTokens: [], // unknown / no match
      sheetNameTokens: nameTokens('Cebapu, Bami Marvin Soreta'),
    })
    expect(pick?.id).toBe('a') // shares Bami+Marvin+Soreta (3) vs Bami (1)
  })

  it('prefers the single active candidate as a last resort', () => {
    const cands = [
      mk({ id: 'a', full_name: 'Dela Cruz, Juan', status: 'resigned' }),
      mk({ id: 'b', full_name: 'Dela Cruz, Juan', status: 'on_duty' }),
    ]
    const pick = pickBestGuard(cands, { sheetDetTokens: [], sheetNameTokens: nameTokens('Dela Cruz, Juan') })
    expect(pick?.id).toBe('b')
  })

  it('returns null (→ manual pick) when truly ambiguous', () => {
    const cands = [
      mk({ id: 'a', full_name: 'Dela Cruz, Juan', status: 'on_duty' }),
      mk({ id: 'b', full_name: 'Dela Cruz, Juan', status: 'on_duty' }),
    ]
    expect(pickBestGuard(cands, { sheetDetTokens: [], sheetNameTokens: nameTokens('Dela Cruz, Juan') })).toBeNull()
  })
})

describe('pickBestDetachment — name resolution', () => {
  const cands = [
    { id: 'u4', name: 'Megaworld Uptown 4 (Mega Town)' },
    { id: 'u8', name: 'Megaworld Uptown 8 (Mega Town)' },
    { id: 'vn', name: 'Store 154' },
  ]
  it('resolves an unambiguous core-token match', () => {
    expect(pickBestDetachment(cands, 'Store 154 (Areit, Inc.)')?.id).toBe('vn')
  })
  it('uses the parenthetical/number to disambiguate near-duplicates', () => {
    // Both "Megaworld Uptown" candidates share the core; the "4"/"8" token
    // (part of the name) picks the right one.
    expect(pickBestDetachment(cands, 'Megaworld Uptown 4 (Megaworld Corporation)')?.id).toBe('u4')
  })
  it('returns null when it cannot confidently choose', () => {
    expect(pickBestDetachment(cands, 'Megaworld Uptown (Megaworld Corporation)')).toBeNull()
  })
})

describe('compareSheetGuardName — the adjacent-code trap', () => {
  it('catches the real incident shape: a code-matched guard vs a different name on the sheet row', () => {
    // A code off by one filed one guard's sick leave against another, who had
    // resigned years earlier. Both names were in plain text; nothing compared them.
    expect(compareSheetGuardName('MORVEL, BRISA P.', 'Tavolo, Quenti V.')).toBe('unrelated')
  })

  it('accepts the ordinary match', () => {
    expect(compareSheetGuardName('Tavolo, Quenti V.', 'Tavolo, Quenti V.')).toBe('match')
    expect(compareSheetGuardName('TAVOLO, QUENTI', 'Tavolo, Quenti V.')).toBe('match')
  })

  it('tolerates the spelling drift the sheet is known for', () => {
    // Suffix placement — the sheet writes "Race Jr, Leguba S.", DB stores the
    // suffix at the end (the NAME_SUFFIXES case this file already handles).
    expect(compareSheetGuardName('Race Jr, Leguba S.', 'Race, Leguba S. Jr.')).toBe('match')
    // Accents.
    expect(compareSheetGuardName('Ñetoba, Zélu', 'Netoba, Zelu M.')).toBe('match')
    // A single-character typo in a long surname.
    expect(compareSheetGuardName('Tavole, Quenti', 'Tavolo, Quenti V.')).toBe('match')
    // Compound surname stored collapsed / spelled out.
    expect(compareSheetGuardName('Dela Cruz, Juan', 'Delacruz, Juan P.')).toBe('match')
  })

  it('flags a differing surname softly when the given name still agrees', () => {
    // Married name, or a genuine adjacent-code hit that shares a first name —
    // either way a human should look, but it must not block the import.
    expect(compareSheetGuardName('Santos, Maria', 'Dela Cruz, Maria L.')).toBe('surname_differs')
  })

  it('does not cry wolf when the sheet omits the surname comma', () => {
    // Without a comma there is no reliable surname boundary, so any token hit
    // is accepted rather than risking a false "wrong guard" on a correct row.
    expect(compareSheetGuardName('Brisa Morvel', 'Morvel, Brisa P.')).toBe('match')
    expect(compareSheetGuardName('Quenti Tavolo', 'Morvel, Brisa P.')).toBe('unrelated')
  })

  it('stays silent when either side has nothing to compare', () => {
    expect(compareSheetGuardName('', 'Tavolo, Quenti V.')).toBe('match')
    expect(compareSheetGuardName('Tavolo, Quenti V.', '')).toBe('match')
    // Single characters are dropped as insignificant, leaving no signal.
    expect(compareSheetGuardName('A B', 'Tavolo, Quenti V.')).toBe('match')
  })

  it('does not fuzzy-match short tokens into false agreement', () => {
    // "Roa" vs "Rea" is one edit but far too short to trust; "San" collides
    // constantly in PH surnames.
    expect(compareSheetGuardName('Roa, Mark', 'Rea, Jonas')).toBe('unrelated')
  })
})
