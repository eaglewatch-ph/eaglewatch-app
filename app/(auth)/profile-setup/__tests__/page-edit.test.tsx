import { beforeEach, describe, expect, it, vi } from 'vitest'

// /profile-setup?edit=1 reopens the form for a submitted, still-pending login; every other state keeps its redirect.

const m = vi.hoisted(() => ({
  profile: null as unknown,
  eqs: [] as unknown[][],
  redirect: vi.fn((to: string) => { throw new Error(`REDIRECT:${to}`) }),
}))

vi.mock('next/navigation', () => ({ redirect: m.redirect }))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'user-1', email: 'pat+synthetic@example.invalid' }) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({ select: () => ({ eq: (...args: unknown[]) => { m.eqs.push(args); return { single: async () => ({ data: m.profile, error: null }) } } }) }),
  }),
}))
vi.mock('../ProfileSetupForm', () => ({ default: () => null }))

import ProfileSetupPage from '../page'

const row = (status: string, submitted: string | null) => ({
  status, profile_form_submitted_at: submitted, guard_code_input: 'G-1', first_name: 'Juan', middle_name: null,
  last_name: 'Dela Cruz', suffix: null, contact_number: '09000000001',
})
const render = (edit?: string) => ProfileSetupPage({ searchParams: Promise.resolve(edit ? { edit } : {}) })

beforeEach(() => {
  vi.clearAllMocks()
  m.eqs = []
})

describe('/profile-setup own row', () => {
  // Catches: the server-side read picking a row by anything from the request, showing someone else's sign-up answers.
  it("reads by the session's own id only", async () => {
    m.profile = row('pending', '2026-11-01T00:00:00Z')
    await ProfileSetupPage({ searchParams: Promise.resolve({ edit: '1', id: 'user-2' } as { edit?: string }) })
    expect(m.eqs).toEqual([['id', 'user-1']])
  })
})

describe('/profile-setup name defaults', () => {
  type Init = { props: { initial: { first_name: string; last_name: string; middle_name: string } } }
  // Catches: a first-time Google sign-in meeting a blank First/Last name form, retyping a name the login already carries.
  it('a never-submitted login with no stored names gets first/last suggested from the Google name', async () => {
    m.profile = { ...row('pending', null), first_name: null, last_name: null, full_name: 'Juan Dela Cruz' }
    const { initial } = ((await render()) as Init).props
    expect(initial.first_name).toBe('Juan')
    expect(initial.last_name).toBe('Dela Cruz')
    expect(initial.middle_name).toBe('')
  })

  // Catches: stored names overwritten by the Google name.
  it('stored first/last are kept over the Google name', async () => {
    m.profile = { ...row('pending', null), first_name: 'Juan', last_name: 'Reyes', full_name: 'Juan Dela Cruz' }
    const { initial } = ((await render()) as Init).props
    expect(initial.first_name).toBe('Juan')
    expect(initial.last_name).toBe('Reyes')
  })
})

describe('/profile-setup edit mode', () => {
  // Catches: edit mode reopening an office-staff sign-up with the checkbox unticked and a blank, required guard code the person never had.
  it('edit mode hands the saved office-staff choice to the form', async () => {
    m.profile = { ...row('pending', '2026-11-01T00:00:00Z'), guard_code_input: null, office_staff_claim: true }
    const el = (await render('1')) as { props: { initial: { office_staff: boolean; guard_code_input: string } } }
    expect(el.props.initial.office_staff).toBe(true)
    expect(el.props.initial.guard_code_input).toBe('')
    m.profile = row('pending', '2026-11-01T00:00:00Z')
    expect(((await render('1')) as { props: { initial: { office_staff: boolean } } }).props.initial.office_staff).toBe(false)
  })

  // Catches: the "Edit my details" link bouncing straight back to /pending, so a wrong guard code can never be fixed.
  it('a submitted pending login with edit=1 gets the prefilled form, not a redirect', async () => {
    m.profile = row('pending', '2026-11-01T00:00:00Z')
    const el = (await render('1')) as { props: { editing: boolean; initial: { guard_code_input: string } } }
    expect(m.redirect).not.toHaveBeenCalled()
    expect(el.props.editing).toBe(true)
    expect(el.props.initial.guard_code_input).toBe('G-1')
  })

  it('without edit=1 a submitted login still goes to /pending', async () => {
    m.profile = row('pending', '2026-11-01T00:00:00Z')
    await expect(render()).rejects.toThrow('REDIRECT:/pending')
  })

  // Catches: an offboarded login with no stamp looping /pending -> /profile-setup -> /pending (the form is never shown to it).
  it('a deactivated login that never submitted ends on /pending, not the form', async () => {
    m.profile = row('inactive', null)
    await expect(render()).rejects.toThrow('REDIRECT:/pending')
  })

  it('a deactivated login with edit=1 goes to /pending, an active one to /dashboard', async () => {
    m.profile = row('inactive', '2026-11-01T00:00:00Z')
    await expect(render('1')).rejects.toThrow('REDIRECT:/pending')
    m.profile = row('active', '2026-11-01T00:00:00Z')
    await expect(render('1')).rejects.toThrow('REDIRECT:/dashboard')
  })
})
