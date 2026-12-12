import { describe, test, expect } from 'vitest'
import { composeProfileName, suggestNameParts, classifyGuardCodeAutoLink, aliasMatchOr } from '@/lib/auth-link'

describe('composeProfileName', () => {
  test('joins parts in "Last, First M. Suffix" order to match employees.full_name', () => {
    expect(composeProfileName({
      first_name: 'Zufono', middle_name: 'C.', last_name: 'Digu', suffix: null,
    })).toBe('Digu, Zufono C.')
  })

  test('handles missing middle + suffix', () => {
    expect(composeProfileName({
      first_name: 'Maria', middle_name: null, last_name: 'Santos', suffix: null,
    })).toBe('Santos, Maria')
  })

  test('handles suffix', () => {
    expect(composeProfileName({
      first_name: 'John', middle_name: 'A.', last_name: 'Smith', suffix: 'Jr.',
    })).toBe('Smith Jr., John A.')
  })
})

// Catches: a Filipino compound surname cut in the wrong place, so the sign-up form suggests "Juan Dela" / "Cruz".
describe('suggestNameParts', () => {
  test.each([
    ['Juan Dela Cruz', 'Juan', 'Dela Cruz'],
    ['Maria Clara Santos', 'Maria Clara', 'Santos'],
    ['Jose de los Reyes', 'Jose', 'de los Reyes'],
    ['Ana Santa Maria', 'Ana', 'Santa Maria'],
    ['Pedro DE LA Cruz', 'Pedro', 'DE LA Cruz'],
    ['Dela Cruz, Juan', 'Juan', 'Dela Cruz'],
    ['  Juan   Cruz  ', 'Juan', 'Cruz'],
    ['Madonna', 'Madonna', ''],
    ['Santa Maria', 'Santa', 'Maria'],
    ['Juan Dela Cruz Jr.', 'Juan', 'Dela Cruz'],
    ['Juan Dela Cruz, Jr.', 'Juan', 'Dela Cruz'],
    ['Juan Cruz III', 'Juan', 'Cruz'],
    ['Dela Cruz, Juan Jr.', 'Juan', 'Dela Cruz'],
    ['Ming Xi', 'Ming', 'Xi'],
    ['Maria Ming Xi', 'Maria Ming', 'Xi'],
    ['Dela Cruz Jr., Juan', 'Juan', 'Dela Cruz'],
    ['Juan Jr.', 'Juan', ''],
    ['', '', ''],
    ['   ', '', ''],
  ])('%j -> %j / %j', (full, first, last) => {
    expect(suggestNameParts(full)).toEqual({ first, last })
  })

  test('null and undefined give empty parts', () => {
    expect(suggestNameParts(null)).toEqual({ first: '', last: '' })
    expect(suggestNameParts(undefined)).toEqual({ first: '', last: '' })
  })
})

describe('classifyGuardCodeAutoLink', () => {
  const PROFILE_NAME = 'Digu, Zufono C.'

  test('no employee found → no_match', () => {
    const r = classifyGuardCodeAutoLink({
      employee: null,
      composedProfileName: PROFILE_NAME,
    })
    expect(r).toEqual({ linked: false, reason: 'no_match' })
  })

  test('employee found, similar name → linked', () => {
    const r = classifyGuardCodeAutoLink({
      employee: { id: 'e1', full_name: 'Digu, Zufono C.' },
      composedProfileName: PROFILE_NAME,
    })
    expect(r).toEqual({ linked: true, employee_id: 'e1' })
  })

  test('employee found, dissimilar name → name_mismatch', () => {
    const r = classifyGuardCodeAutoLink({
      employee: { id: 'e2', full_name: 'Lefoce Jr, Gupuvo D.' },
      composedProfileName: PROFILE_NAME,
    })
    expect(r).toEqual({ linked: false, reason: 'name_mismatch', employee_id: 'e2' })
  })
})

describe('aliasMatchOr', () => {
  const UID = '7e80e712-0107-4148-878d-95a85c64f891'

  test('matches the primary user_id OR the linked_user_ids alias array', () => {
    // A guard/SA can sign in with a 2nd Google account stored in
    // linked_user_ids[]; the resolver must match either or an alias login
    // resolves to nothing ("No record found for your account.").
    expect(aliasMatchOr(UID)).toBe(
      `user_id.eq.${UID},linked_user_ids.cs.{${UID}}`,
    )
  })

  test('uses PostgREST array-contains (.cs.) with brace-wrapped value', () => {
    // Guards the exact syntax the filter depends on: `.cs.{uuid}` (not `.eq.`),
    // mirroring lib/dtr-scope.ts / lib/guard-requests/actions.ts.
    expect(aliasMatchOr(UID)).toContain(`linked_user_ids.cs.{${UID}}`)
    expect(aliasMatchOr(UID)).toContain(`user_id.eq.${UID}`)
  })
})
