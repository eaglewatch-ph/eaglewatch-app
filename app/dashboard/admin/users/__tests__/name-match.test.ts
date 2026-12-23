import { describe, it, expect } from 'vitest'
import { findUniqueNameMatch, lastNameGuesses, lastNameTerm, lookupOfficeNameMatches, lookupPendingNameMatches, normalizeName, unlinkedOfficeNameInputs } from '../name-match'

const emp = (id: string, first_name: string, last_name: string) => ({ id, first_name, last_name })

describe('Pending-profile name match', () => {
  // Catches: "Juan Dela Cruz" (Google) never matching the employee stored as first "Juan", last "Dela Cruz" because only the last token was tried.
  it('matches a compound surname from the last 1-3 Google tokens', () => {
    expect(findUniqueNameMatch('Juan Dela Cruz', [emp('a', 'Juan', 'Dela Cruz'), emp('b', 'Juan', 'Cruz Santos')])?.id).toBe('a')
    expect(findUniqueNameMatch('Maria Santos Reyes', [emp('a', 'Maria', 'Reyes')])?.id).toBe('a')
    expect(findUniqueNameMatch('Ana De La Cruz', [emp('a', 'Ana', 'De la Cruz')])?.id).toBe('a')
  })

  // Catches: auto-suggesting one of two same-name employees (a coin flip the admin would trust because the app suggested it).
  it('two candidates with the same name give no suggestion', () => {
    expect(findUniqueNameMatch('Juan Dela Cruz', [emp('a', 'Juan', 'Dela Cruz'), emp('b', 'Juan Carlo', 'Dela Cruz')])).toBeNull()
  })

  // Catches: a surname-only match ("Pedro Dela Cruz" suggested for "Juan Dela Cruz").
  it('a different first name gives no suggestion', () => {
    expect(findUniqueNameMatch('Juan Dela Cruz', [emp('a', 'Pedro', 'Dela Cruz')])).toBeNull()
  })

  // Catches: "Juan Dela Cruz Jr." failing to match "Dela Cruz" because the suffix was read as part of the surname.
  it('a trailing suffix is ignored', () => {
    expect(findUniqueNameMatch('Juan Dela Cruz Jr.', [emp('a', 'Juan', 'Dela Cruz')])?.id).toBe('a')
    expect(lastNameGuesses('Juan Dela Cruz III')).toEqual(['cruz', 'dela cruz'])
  })

  it('accents, case and punctuation do not matter; a one-word name never matches', () => {
    expect(normalizeName('  José  Peña-Reyes, Jr. ')).toBe('jose pena reyes jr')
    expect(findUniqueNameMatch('JOSÉ PEÑA', [emp('a', 'Jose', 'Pena')])?.id).toBe('a')
    expect(findUniqueNameMatch('Madonna', [emp('a', 'Madonna', 'Madonna')])).toBeNull()
  })
})

describe('lookupPendingNameMatches', () => {
  type Row = { id: string; first_name: string; last_name: string; linked_user_ids?: Array<string | null> }
  function fake(rows: Row[], failWith?: string) {
    const calls: Array<{ ors: string[]; filters: string[] }> = []
    const b = () => {
      const call = { ors: [] as string[], filters: [] as string[] }
      calls.push(call)
      let range: [number, number] = [0, 999] // PostgREST's response cap when no range is asked
      const q: any = {
        select: () => q,
        is: (c: string, v: unknown) => (call.filters.push(`is ${c} ${v}`), q),
        eq: (c: string, v: unknown) => (call.filters.push(`eq ${c} ${v}`), q),
        not: (c: string, op: string, v: string) => (call.filters.push(`not ${c} ${op} ${v}`), q),
        or: (s: string) => (call.ors.push(s), q),
        order: () => q,
        range: (from: number, to: number) => (range = [from, to], q),
        then: (res: (v: unknown) => unknown) => res(failWith ? { data: null, error: { message: failWith } } : { data: rows.slice(range[0], range[1] + 1), error: null }),
      }
      return q
    }
    return { client: { from: () => b() }, calls }
  }

  // Catches: the candidate pool including logged-in, offboarded, office-staff or placeholder employees, and a comma/quote in a name splitting the
  // PostgREST filter (the or() terms are quoted).
  it('queries only login-free, active, non-office, non-placeholder employees with quoted terms', async () => {
    const f = fake([{ id: 'e1', first_name: 'Juan', last_name: 'Dela Cruz' }])
    const r = await lookupPendingNameMatches(f.client, [{ id: 'p1', name: 'Juan Dela Cruz' }, { id: 'p2', name: 'Maria "Mimi" Reyes, Jr' }, { id: 'p3', name: null }])
    expect(r.matches.get('p1')?.id).toBe('e1')
    expect(r.matches.has('p2')).toBe(false)
    expect(r.unavailable).toBe(false)
    expect(f.calls).toHaveLength(1)
    expect(f.calls[0].filters).toEqual(expect.arrayContaining(['is user_id null', 'eq is_placeholder false']))
    expect(f.calls[0].filters.find((x) => x.startsWith('not status in'))).toContain('office_staff')
    expect(f.calls[0].ors[0]).toContain(`last_name.imatch."${lastNameTerm('dela cruz').split('"')[1]}"`)
    expect(f.calls[0].ors[0]).not.toMatch(/[,](?!last_name)/)
  })

  // Catches (#3351 R1-B2): retrieving by the plain normalised guess ("pena"), so an employee stored as "Peña" (or "Cruz-Santos", or with a doubled space) was
  // never read and a same-name employee looked unique: "Ana Peña" was offered the one "Ana Pena". The term must reach every spelling matchesName accepts.
  // Catches (#3351 R2-B4): only some letters being wildcarded, so a namesake whose surname carries another accented letter ("Šato" for the guess "sato") was
  // never read and the one fetched "Sato" was offered as the only match.
  // Catches (#3351 R3-B2): the pattern starting at the first letter, so a surname stored with a leading space or hyphen (" Sato", "-Sato": normalizeName
  // trims it) was never read and the other "Ana Sato" looked unique.
  it('the retrieval term reaches every stored spelling that normalises to the guess, whatever the accented letter', () => {
    const toRegex = (term: string) => new RegExp(term.split('"')[1], 'i')
    for (const [guess, stored] of [['pena', 'Peña'], ['pena', 'Pena'], ['cruz santos', 'Cruz-Santos'], ['cruz santos', 'Cruz  Santos'], ['jose', 'José'], ['dela cruz', 'De la Cruz'], ['dela cruz', 'Dela-Cruz'], ['sato', 'Šato'], ['sato', 'Sato'], ['sato', ' Sato'], ['sato', '-Sato'], ['sato', 'SATO'], ['sato', 'ŠATO'], ['sato', 'Šato'.normalize('NFD')], ['lopez', 'Lopéz'], ['dizon', 'Ďizon'], ['reyes', 'Řeyes'], ['cruz 2', 'Cruz 2'], ['cruz 2', 'Cruz 2.'], ['cruz 2', 'Cruz 2 ']] as const) {
      const hits = normalizeName(stored).replace(/ /g, '') === guess.replace(/ /g, '') && toRegex(lastNameTerm(guess)).test(stored)
      expect(hits, `${guess} vs ${stored}`).toBe(true)
    }
    expect(toRegex(lastNameTerm('sato')).test('Kato')).toBe(false)
  })

  // Catches (#3351 R4-B4): a digit emitted bare, so the term for "cruz 2" ended in `2$` and never read a stored "Cruz 2." (normalizeName accepts it), and the
  // one "Cruz 2" fetched was offered as the only match.
  // Catches (#3351 R3-B3): a term spelling out every accented form per letter (~3 KB for "Villanueva"): a few long surnames in one chunk made a GET the
  // API gateway truncates or refuses, which silently drops rows (a namesake then looks unique) or fails the whole lookup. Every request's
  // percent-encoded or() stays under 4 KB, for the longest surnames, and for the longest compound name's three guesses.
  it('keeps every request\'s encoded or() filter under 4 KB for long surnames and a long compound name', async () => {
    const f = fake([])
    const names = ['Ana Villanueva', 'Ana Constantino', 'Ana Evangelista', 'Ana Buenaventura', 'Maria Villanueva Dela Cruz Santos', 'Ana Villanueva-Constantino Evangelista']
    await lookupPendingNameMatches(f.client, names.map((name, i) => ({ id: `p${i}`, name })))
    expect(f.calls.length).toBeGreaterThan(0)
    for (const c of f.calls) expect(encodeURIComponent(c.ors[0]).length).toBeLessThan(4096)
    // the compound name really contributes its terms (not vacuously skipped): its long guesses are among the requests
    expect(f.calls.some((c) => c.ors[0].includes(lastNameTerm('villanueva constantino evangelista')))).toBe(true)
  })

  // Catches (#3351 R5-F1): a per-term cap of a quarter of the budget switching suggestions off for ordinary names with a middle name ("Maria Theresa
  // Villanueva": 'theresa villanueva' is 17 letters), which had suggestions before; each request is packed by encoded size instead.
  it('ordinary names with a middle name keep their suggestion, in requests packed under 4 KB', async () => {
    expect(lastNameGuesses('Maria Theresa Villanueva')).toHaveLength(2)
    expect(lastNameGuesses('John Michael Santos Villanueva')).toHaveLength(3)
    const f = fake([{ id: 'e1', first_name: 'Maria', last_name: 'Villanueva' }, { id: 'e2', first_name: 'John', last_name: 'Santos Villanueva' }])
    const r = await lookupPendingNameMatches(f.client, [
      { id: 'p1', name: 'Maria Theresa Villanueva' }, { id: 'p2', name: 'John Michael Santos Villanueva' }, { id: 'p3', name: 'Jose Antonio Villanueva' },
    ])
    expect(r.matches.get('p1')?.id).toBe('e1')
    expect(r.matches.get('p2')?.id).toBe('e2')
    expect(f.calls.length).toBeGreaterThan(1) // more than one request's worth of terms, so the packing split it
    for (const c of f.calls) expect(encodeURIComponent(c.ors[0]).length).toBeLessThanOrEqual(4096)
  })

  // Catches (#3351 R4-B3): one pending profile with an absurdly long name pushing its chunk past the bound (a 100-letter surname alone is ~6 KB), so the
  // gateway refused the request and the lookup went unavailable for EVERY pending row. The over-long guess is skipped: the others still get theirs.
  it('an absurdly long name gets no suggestion but keeps every request under 4 KB and every other profile\'s suggestion', async () => {
    const f = fake([{ id: 'e1', first_name: 'Juan', last_name: 'Dela Cruz' }, { id: 'e2', first_name: 'Ana', last_name: 'Reyes' }])
    const long = `Ana ${'Q'.repeat(100)}`
    const pending = [
      ...Array.from({ length: 5 }, (_, i) => ({ id: `long${i}`, name: `Ana ${'Q'.repeat(100 + i)}` })),
      { id: 'p1', name: 'Juan Dela Cruz' }, { id: 'p2', name: 'Ana Reyes' }, { id: 'p3', name: long.replace('Ana', 'Maria Villanueva') },
    ]
    const r = await lookupPendingNameMatches(f.client, pending)
    expect(r.unavailable).toBe(false)
    expect(r.matches.get('p1')?.id).toBe('e1')
    expect(r.matches.get('p2')?.id).toBe('e2')
    expect(r.matches.has('long0')).toBe(false)
    expect(f.calls.length).toBeGreaterThan(0)
    for (const c of f.calls) expect(encodeURIComponent(c.ors[0]).length).toBeLessThan(4096)
  })

  // Catches: only the over-long compound guess being dropped while "reyes" is still fetched, so a namesake stored under the long compound
  // surname (which matchesName also accepts) is never read and the plain "Reyes" employee is offered as unique.
  it('a name whose longest surname guess is over the bound gets no guesses at all', () => {
    const name = `Ana ${'Q'.repeat(40)} ${'R'.repeat(40)} Reyes`
    expect(lastNameGuesses(name)).toEqual([])
    expect(lastNameGuesses('Ana Dela Cruz Reyes')).toEqual(['reyes', 'cruz reyes', 'dela cruz reyes'])
  })

  // Catches (#3351 R5-B1): a profile whose name was withheld from the lookup (over-long guess) still being matched against the pool another profile's
  // 'reyes' term fetched, so "Ana <long> Reyes" was offered the plain "Ana Reyes" employee while a namesake under the long surname was never read.
  it('a profile withheld from the lookup gets no suggestion from the pool another profile fetched; the plain one still does', async () => {
    const f = fake([{ id: 'e1', first_name: 'Ana', last_name: 'Reyes' }])
    const r = await lookupPendingNameMatches(f.client, [{ id: 'long', name: `Ana ${'Q'.repeat(40)} ${'R'.repeat(40)} Reyes` }, { id: 'plain', name: 'Ana Reyes' }])
    expect(r.matches.has('long')).toBe(false)
    expect(r.matches.get('plain')?.id).toBe('e1')
  })

  it('two eligible namesakes, one with an accented letter, give no unique suggestion', () => {
    expect(findUniqueNameMatch('Ana Sato', [emp('a', 'Ana', 'Sato'), emp('b', 'Ana', 'Šato')])).toBeNull()
  })

  // Catches (#3351 R1-B3): a chunk matching more than one 1,000-row response page deciding uniqueness on the first page only: the namesake on page 2 was
  // never seen, so the first employee was offered as "the one employee who has that name".
  it('reads every page, so a namesake past the first 1,000 rows still makes the match ambiguous', async () => {
    const rows: Row[] = Array.from({ length: 1001 }, (_, i) => ({ id: `e${i}`, first_name: i === 0 || i === 1000 ? 'Ana' : `F${i}`, last_name: 'Reyes' }))
    const r = await lookupPendingNameMatches(fake(rows).client, [{ id: 'p1', name: 'Ana Reyes' }])
    expect(r.unavailable).toBe(false)
    expect(r.matches.has('p1')).toBe(false)
  })

  // Catches (#3351 R1-B9): an employee whose linked_user_ids is {NULL} (legacy shape; the link action treats it as no login) being left out of the pool,
  // so a namesake looked unique; and the opposite, an employee with a real alias login being offered for a link.
  it('counts real login ids only: a {NULL} alias is login-free, a real alias is not a candidate', async () => {
    const rows: Row[] = [
      { id: 'e1', first_name: 'Ana', last_name: 'Reyes', linked_user_ids: [null] },
      { id: 'e2', first_name: 'Ana', last_name: 'Reyes', linked_user_ids: [] },
      { id: 'e3', first_name: 'Rosa', last_name: 'Reyes', linked_user_ids: ['11111111-1111-1111-1111-111111111111'] },
      { id: 'e4', first_name: 'Rosa', last_name: 'Reyes' },
    ]
    const r = await lookupPendingNameMatches(fake(rows).client, [{ id: 'p1', name: 'Ana Reyes' }, { id: 'p2', name: 'Rosa Reyes' }])
    expect(r.matches.has('p1')).toBe(false)
    expect(r.matches.get('p2')?.id).toBe('e4')
  })

  // Catches: a failed read shown as "no match"; and a query issued when no pending row has a usable name.
  it('a failed read says unavailable; nothing to look up sends no request', async () => {
    const err = (await import('vitest')).vi.spyOn(console, 'error').mockImplementation(() => {})
    const bad = fake([], 'boom')
    expect(await lookupPendingNameMatches(bad.client, [{ id: 'p1', name: 'Juan Dela Cruz' }])).toEqual({ matches: new Map(), unavailable: true })
    const none = fake([])
    expect((await lookupPendingNameMatches(none.client, [{ id: 'p1', name: null }, { id: 'p2', name: 'Madonna' }])).unavailable).toBe(false)
    expect(none.calls).toHaveLength(0)
    err.mockRestore()
  })
})

describe('unlinkedOfficeNameInputs', () => {
  const base = { roles: ['guard'], profile_form_submitted_at: '2026-01-02T00:00:00Z', office_staff_claim: true, first_name: ' Juan ', last_name: 'Dela Cruz' }
  // Catches: an Unlinked office-staff sign-up that ticked the box by mistake getting no name lookup (the admin gets no hint), or a guard-code row,
  // an admin, a linked login or a never-submitted Pending row being swept into the office lookup.
  it('keeps only unlinked office-staff rows, with the typed name', () => {
    const out = unlinkedOfficeNameInputs([
      { id: 'office', ...base },
      { id: 'coded', ...base, office_staff_claim: false, guard_code_input: '19523' },
      { id: 'admin', ...base, roles: ['admin'] },
      { id: 'linked', ...base },
      { id: 'unsubmitted', ...base, profile_form_submitted_at: null },
      { id: 'one-word', ...base, last_name: '' },
    ], new Set(['linked']))
    expect(out).toEqual([{ id: 'office', name: 'Juan Dela Cruz' }])
  })
})

describe('lookupOfficeNameMatches', () => {
  type ORow = { id: string; first_name: string; last_name: string; status?: string; user_id?: string | null; linked_user_ids?: Array<string | null> }
  function fake(rows: ORow[]) {
    const calls: Array<{ ors: string[]; filters: string[] }> = []
    const client = {
      from: () => {
        const call = { ors: [] as string[], filters: [] as string[] }
        calls.push(call)
        const q: any = {
          select: () => q,
          is: (c: string, v: unknown) => (call.filters.push(`is ${c} ${v}`), q),
          eq: (c: string, v: unknown) => (call.filters.push(`eq ${c} ${v}`), q),
          not: (c: string, op: string, v: string) => (call.filters.push(`not ${c} ${op} ${v}`), q),
          or: (s: string) => (call.ors.push(s), q),
          order: () => q,
          range: (from: number, to: number) => (q._r = [from, to], q),
          then: (res: (v: unknown) => unknown) => {
            // The status exclusion is applied as the database would, so a row the query leaves out is never counted.
            const out = call.filters.find((x) => x.startsWith('not status in (')) ?? ''
            const excluded = out.slice(out.indexOf('(') + 1, -1).split(',')
            const [from, to] = q._r ?? [0, 999]
            return res({ data: rows.filter((r) => !excluded.includes(r.status ?? '')).slice(from, to + 1), error: null })
          },
        }
        return q
      },
    }
    return { client, calls }
  }
  const U1 = '11111111-1111-1111-1111-111111111111'
  const U2 = '22222222-2222-2222-2222-222222222222'

  // Catches: the office lookup reusing the linkable-only pool, so a guard with a login or a resigned guard who ticks "head office" never gets a hint;
  // and, the other way, the wide pool also admitting placeholders, or leaving out office_staff records so they are never counted as namesakes.
  it('asks for a wide pool: no login filter, no status exclusion, still no placeholders', async () => {
    const f = fake([])
    await lookupOfficeNameMatches(f.client, [{ id: 'p1', name: 'Juan Dela Cruz' }])
    expect(f.calls).toHaveLength(1)
    const filters = f.calls[0].filters
    expect(filters).not.toContain('is user_id null')
    expect(filters).toContain('eq is_placeholder false')
    const excluded = filters.find((x) => x.startsWith('not status in')) ?? ''
    expect(excluded).not.toContain('office_staff')
    for (const s of ['dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased']) expect(excluded).not.toContain(s)
  })

  // Catches: a guard with a primary or alias login, or one who has resigned, being left as "no match", or their login count being wrong (a primary
  // and the same id as alias counted twice; a {NULL} alias counted at all).
  it('hints a guard who already has a login or has left, with the distinct login count', async () => {
    const withLogin = fake([{ id: 'e1', first_name: 'Juan', last_name: 'Dela Cruz', status: 'on_duty', user_id: U1, linked_user_ids: [U1, U2, null] }])
    const a = await lookupOfficeNameMatches(withLogin.client, [{ id: 'p1', name: 'Juan Dela Cruz' }])
    expect(a.matches.get('p1')).toMatchObject({ id: 'e1', linked_login_count: 2 })
    const resigned = fake([{ id: 'e2', first_name: 'Ana', last_name: 'Reyes', status: 'resigned', user_id: null, linked_user_ids: [null] }])
    const b = await lookupOfficeNameMatches(resigned.client, [{ id: 'p2', name: 'Ana Reyes' }])
    expect(b.matches.get('p2')).toMatchObject({ id: 'e2', status: 'resigned', linked_login_count: 0 })
  })

  // Catches: the wider pool turning a hint that fires today into "no hint" (or into the wrong employee) because a resigned or logged-in namesake now
  // makes the name look ambiguous.
  it('an active login-free guard still wins over a resigned namesake', async () => {
    const f = fake([
      { id: 'old', first_name: 'Juan', last_name: 'Dela Cruz', status: 'resigned' },
      { id: 'now', first_name: 'Juan', last_name: 'Dela Cruz', status: 'on_duty', user_id: null, linked_user_ids: [] },
      { id: 'logged', first_name: 'Juan', last_name: 'Dela Cruz', status: 'on_duty', user_id: U1 },
    ])
    const r = await lookupOfficeNameMatches(f.client, [{ id: 'p1', name: 'Juan Dela Cruz' }])
    expect(r.matches.get('p1')).toMatchObject({ id: 'now', linked_login_count: 0 })
  })

  // Catches: the hint reading as a clean match when the wide pool holds other employees with the same name (one with a login, one who has left), so
  // the admin trusts a guard who may not be the person; and a lone match wrongly reporting namesakes.
  it('counts the other wide-pool employees with the same name; a lone match has none', async () => {
    const f = fake([
      { id: 'now', first_name: 'Juan', last_name: 'Dela Cruz', status: 'on_duty', user_id: null, linked_user_ids: [] },
      { id: 'logged', first_name: 'Juan', last_name: 'Dela Cruz', status: 'on_duty', user_id: U1 },
      { id: 'old', first_name: 'Juan', last_name: 'Dela Cruz', status: 'resigned' },
      { id: 'other', first_name: 'Pedro', last_name: 'Dela Cruz', status: 'on_duty' },
      { id: 'solo', first_name: 'Ana', last_name: 'Reyes', status: 'on_duty', user_id: null },
    ])
    const r = await lookupOfficeNameMatches(f.client, [{ id: 'p1', name: 'Juan Dela Cruz' }, { id: 'p2', name: 'Ana Reyes' }])
    expect(r.matches.get('p1')).toMatchObject({ id: 'now', namesake_count: 2 })
    expect(r.matches.get('p2')).toMatchObject({ id: 'solo', namesake_count: 0 })
  })

  // Catches: guessing between two wide-pool namesakes when no login-free active guard matches (a coin flip the admin would trust).
  it('two wide-pool namesakes and no narrow match give no hint', async () => {
    const f = fake([
      { id: 'a', first_name: 'Ana', last_name: 'Reyes', status: 'resigned' },
      { id: 'b', first_name: 'Ana', last_name: 'Reyes', status: 'on_duty', user_id: U1 },
    ])
    const r = await lookupOfficeNameMatches(f.client, [{ id: 'p1', name: 'Ana Reyes' }])
    expect(r.matches.has('p1')).toBe(false)
    expect(r.unavailable).toBe(false)
  })

  // Catches: a sign-up who really is head-office personnel with their own record getting a clean guard hint, with no warning that the name also
  // fits that office record.
  it('counts an office_staff record of the same name as a namesake of the guard hint', async () => {
    const f = fake([
      { id: 'guard', first_name: 'Juan', last_name: 'Dela Cruz', status: 'on_duty', user_id: null, linked_user_ids: [] },
      { id: 'office', first_name: 'Juan', last_name: 'Dela Cruz', status: 'office_staff', user_id: null, linked_user_ids: [] },
    ])
    const r = await lookupOfficeNameMatches(f.client, [{ id: 'p1', name: 'Juan Dela Cruz' }])
    expect(r.matches.get('p1')).toMatchObject({ id: 'guard', namesake_count: 1 })
  })

  // Catches: an office_staff record being suggested as the guard the sign-up might be, alone or by winning the login-free try over a guard who
  // already has a login.
  it('never hints an office_staff record, alone or beside a guard with a login', async () => {
    const alone = fake([{ id: 'office', first_name: 'Ana', last_name: 'Reyes', status: 'office_staff', user_id: null, linked_user_ids: [] }])
    const a = await lookupOfficeNameMatches(alone.client, [{ id: 'p1', name: 'Ana Reyes' }])
    expect(a.matches.has('p1')).toBe(false)
    expect(a.unavailable).toBe(false)
    const both = fake([
      { id: 'guard', first_name: 'Juan', last_name: 'Dela Cruz', status: 'on_duty', user_id: U1 },
      { id: 'office', first_name: 'Juan', last_name: 'Dela Cruz', status: 'office_staff', user_id: null, linked_user_ids: [] },
    ])
    const b = await lookupOfficeNameMatches(both.client, [{ id: 'p2', name: 'Juan Dela Cruz' }])
    expect(b.matches.get('p2')).toMatchObject({ id: 'guard', namesake_count: 1 })
  })
})
