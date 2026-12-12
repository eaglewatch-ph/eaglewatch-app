// Guard Guide pages: gate order, who may open what, and when the profile is read.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SECTIONS, getSections } from '@/lib/guard-guide/guard-guide'
import { isSupervisorPosition } from '@/lib/employees'

let viewerRoles: string[] = ['guard']
// What a raw profile read (getCurrentUserRoles, no status filter) would say; null = same as viewerRoles.
let unfilteredRoles: string[] | null = null
let sectionGate: 'pass' | 'restricted' = 'pass'
const calls: string[] = []

vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NEXT_NOT_FOUND') },
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionViewPage: vi.fn(async (key: string) => {
    calls.push(`gate:${key}`)
    if (sectionGate === 'restricted') throw new Error('redirect /dashboard')
    return { roles: viewerRoles, userId: 'user-1' }
  }),
}))
const recordGuideOpen = vi.fn(async (_args: unknown) => {})
vi.mock('@/lib/guard-guide/record-open', () => ({ recordGuideOpen: (a: unknown) => recordGuideOpen(a) }))
// The server's PHT day: default is long after the version date, so the "What changed" note is hidden unless a test moves it.
let serverToday = '2027-01-01'
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => serverToday }))
vi.mock('@/lib/settings/get-display-prefs', () => ({
  getCurrentUserRoles: vi.fn(async () => { calls.push('roles'); return unfilteredRoles ?? viewerRoles }),
}))
vi.mock('@/lib/auth', () => ({
  getMyEmployeeId: vi.fn(async () => { calls.push('employeeId'); return 'emp-1' }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => { calls.push('client'); return {} }),
}))
const loadGuardProfile = vi.fn(async () => { calls.push('profile'); return { fullName: 'Test Guard One' } })
// What the signed-in user's OWN employee row says (the real read is covered in lib/guard-guide/__tests__/profile.test.ts):
// true only for a supervisor-type position AND a viewer whose roles do not already give the supervisor view.
let ownPosition: string | null = null
const loadViewerSupervisorPosition = vi.fn(async (_sb: unknown, userId: string | null | undefined, roles: readonly string[] | null | undefined) => {
  calls.push('position')
  if (!userId || roles?.includes('supervisor') || roles?.includes('sa')) return false
  return ownPosition !== null && isSupervisorPosition(ownPosition)
})
vi.mock('@/lib/guard-guide/profile', () => ({
  loadGuardProfile: (...a: unknown[]) => loadGuardProfile(...(a as [])),
  loadViewerSupervisorPosition: (...a: unknown[]) => loadViewerSupervisorPosition(...(a as [unknown, string, string[]])),
}))
vi.mock('@/components/guard-guide/GuideBlocks', () => ({
  GuideBlocks: ({ sectionId, profile, viewer }: { sectionId: string; profile: object; viewer?: object }) => (
    <div data-testid="blocks" data-section={sectionId} data-profile={JSON.stringify(profile)} data-viewer={JSON.stringify(viewer)} />
  ),
}))
// B3: pin GUIDE_VERSION so the "Last updated" line is asserted at a fixed date (the pages read it from version.ts).
vi.mock('@/lib/guard-guide/version', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/guard-guide/version')>()),
  GUIDE_VERSION: '2026-01-02',
}))
// Rendered as data attributes so a test can read which breadcrumb steps the page renames.
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({
  BreadcrumbName: ({ value, label }: { value: string; label: string }) => <span data-testid="crumb-name" data-value={value} data-label={label} />,
}))
const crumbNames = () => Object.fromEntries(screen.queryAllByTestId('crumb-name').map((e) => [e.getAttribute('data-value'), e.getAttribute('data-label')]))

import GuardGuideHomePage from '../page'
import GuardGuideSectionPage, { metadata as sectionMetadata } from '../[sectionId]/page'

const GUARD_SECTION = SECTIONS.find((s) => s.audience === 'guard' && !s.blocks.some((b) => b.type === 'template'))!
const GUARD_TEMPLATE_SECTION = SECTIONS.find((s) => s.audience === 'guard' && s.blocks.some((b) => b.type === 'template'))!
const SUP_SECTION = SECTIONS.find((s) => s.audience === 'supervisor')!
const GUARD_TITLES = getSections('guard').map((s) => s.title)
const SUP_ONLY_TITLES = SECTIONS.filter((s) => s.audience === 'supervisor').map((s) => s.title)

// Topic cards only (they sit in a list): the admin-only preview toggle and the header Contacts button are also links.
const cardLinks = () => screen.getAllByRole('link').filter((a) => a.closest('li') !== null)
const sectionLinks = () => cardLinks().filter((a) => a.getAttribute('href')!.includes('/guide/'))
const home = (sp: { audience?: string | string[] } = {}) => GuardGuideHomePage({ searchParams: Promise.resolve(sp) })
const section = (sectionId: string, sp: { audience?: string | string[] } = {}) =>
  GuardGuideSectionPage({ params: Promise.resolve({ sectionId }), searchParams: Promise.resolve(sp) })

beforeEach(() => {
  viewerRoles = ['guard']
  unfilteredRoles = null
  sectionGate = 'pass'
  calls.length = 0
  loadGuardProfile.mockClear()
  loadViewerSupervisorPosition.mockClear()
  ownPosition = null
  recordGuideOpen.mockClear()
  serverToday = '2027-01-01'
  vi.stubEnv('GUARD_GUIDE_ENABLED', 'true')
})
afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
})

describe('guide home', () => {
  it('shows a guard only the guard sections, in array order, linking to each', async () => {
    render(await home())
    const hrefs = cardLinks().map((a) => a.getAttribute('href'))
    expect(hrefs).toEqual(getSections('guard').map((s) => `/dashboard/reports/guard/guide/${s.id}`))
    for (const t of GUARD_TITLES) expect(screen.getAllByText(t).length).toBeGreaterThan(0)
    for (const t of SUP_ONLY_TITLES) expect(screen.queryByText(t)).toBeNull()
  })

  it('gives the supervisor group the stable for-supervisors anchor (the Supervisor / SA Guide sidebar links land on it) and a guard none', async () => {
    const guard = render(await home())
    expect(guard.container.querySelector('#for-supervisors')).toBeNull()
    guard.unmount()
    viewerRoles = ['sa', 'supervisor', 'guard']
    const sup = render(await home())
    const region = sup.container.querySelector('#for-supervisors')!
    expect(region).not.toBeNull()
    expect(region.getAttribute('aria-labelledby')).toBe('guide-group-supervisor')
    // The region holds the supervisor topics, and only those.
    const ids = [...region.querySelectorAll('a')].map((a) => a.getAttribute('href'))
    expect(ids).toEqual(SECTIONS.filter((s) => s.audience === 'supervisor').map((s) => `/dashboard/reports/guard/guide/${s.id}`))
    // An admin previewing as a guard sees the guard group alone: no supervisor region.
    sup.unmount()
    viewerRoles = ['admin']
    render(await home({ audience: 'guard' }))
    expect(document.querySelector('#for-supervisors')).toBeNull()
  })

  it.each([[['supervisor', 'guard']], [['sa', 'supervisor', 'guard']], [['admin']], [['super_admin']], [['department_manager']]])(
    'shows every section to %j',
    async (roles) => {
      viewerRoles = roles
      render(await home())
      expect(sectionLinks()).toHaveLength(SECTIONS.length)
    },
  )

  it.each([[['guard']], [['supervisor', 'guard']], [['sa', 'supervisor', 'guard']]])(
    'is a 404 for %j while the switch is off',
    async (roles) => {
      vi.stubEnv('GUARD_GUIDE_ENABLED', '')
      viewerRoles = roles
      await expect(home()).rejects.toThrow('NEXT_NOT_FOUND')
    },
  )

  it('lets the admin tier in while the switch is off', async () => {
    vi.stubEnv('GUARD_GUIDE_ENABLED', '')
    viewerRoles = ['admin']
    render(await home())
    expect(sectionLinks()).toHaveLength(SECTIONS.length)
  })

  it('uses the gate access roles, not a raw profile read: a non-active admin (no access roles) is a 404 with the switch off', async () => {
    vi.stubEnv('GUARD_GUIDE_ENABLED', '')
    viewerRoles = []
    unfilteredRoles = ['admin']
    await expect(home()).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('redirects an admin restricted from reports-guard, before reading roles', async () => {
    sectionGate = 'restricted'
    viewerRoles = ['admin']
    await expect(home()).rejects.toThrow('redirect /dashboard')
    expect(calls).toEqual(['gate:reports-guard'])
  })

  it('is a 404 for a user with none of the guide roles', async () => {
    viewerRoles = ['hr']
    await expect(home()).rejects.toThrow('NEXT_NOT_FOUND')
  })
})

describe('guide section page', () => {
  it('renders a guard section for a guard', async () => {
    render(await section(GUARD_SECTION.id))
    expect(screen.getByTestId('blocks').getAttribute('data-section')).toBe(GUARD_SECTION.id)
    expect(screen.getByRole('heading', { name: GUARD_SECTION.title })).toBeTruthy()
    expect(screen.getByRole('link', { name: /All topics/ }).getAttribute('href')).toBe('/dashboard/reports/guard/guide')
  })

  it('404s a supervisor section for a guard exactly like a bogus id', async () => {
    await expect(section(SUP_SECTION.id)).rejects.toThrow('NEXT_NOT_FOUND')
    await expect(section('no-such-section')).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it.each([[['supervisor', 'guard']], [['sa', 'supervisor', 'guard']], [['admin']]])(
    'renders a supervisor section for %j',
    async (roles) => {
      viewerRoles = roles
      render(await section(SUP_SECTION.id))
      expect(screen.getByTestId('blocks').getAttribute('data-section')).toBe(SUP_SECTION.id)
    },
  )

  it('404s a bogus id for a supervisor too', async () => {
    viewerRoles = ['supervisor', 'guard']
    await expect(section('no-such-section')).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it.each([[['guard']], [['supervisor', 'guard']], [['sa', 'supervisor', 'guard']]])(
    'is a 404 for %j while the switch is off, even for a real id',
    async (roles) => {
      vi.stubEnv('GUARD_GUIDE_ENABLED', '')
      viewerRoles = roles
      await expect(section(GUARD_SECTION.id)).rejects.toThrow('NEXT_NOT_FOUND')
    },
  )

  it('lets the admin tier in while the switch is off', async () => {
    vi.stubEnv('GUARD_GUIDE_ENABLED', '')
    viewerRoles = ['admin']
    render(await section(SUP_SECTION.id))
    expect(screen.getByTestId('blocks')).toBeTruthy()
  })

  it('uses the gate access roles, not a raw profile read: a non-active admin (no access roles) is a 404 with the switch off', async () => {
    vi.stubEnv('GUARD_GUIDE_ENABLED', '')
    viewerRoles = []
    unfilteredRoles = ['admin']
    await expect(section(SUP_SECTION.id)).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('redirects an admin restricted from reports-guard before reading roles or anything else', async () => {
    sectionGate = 'restricted'
    viewerRoles = ['admin']
    await expect(section(GUARD_SECTION.id)).rejects.toThrow('redirect /dashboard')
    expect(calls).toEqual(['gate:reports-guard'])
  })

  it('passes the viewer (roles + preview flag) to the blocks, so in-app links show only where they open', async () => {
    viewerRoles = ['admin']
    render(await section(GUARD_SECTION.id, { audience: 'guard' }))
    expect(JSON.parse(screen.getByTestId('blocks').getAttribute('data-viewer')!)).toEqual({ roles: ['admin'], previewGuard: true, supervisorPosition: false })
  })

  it('has static metadata that names no section', () => {
    expect(sectionMetadata).toEqual({ title: 'Guard Guide' })
  })

  it('loads the profile only for a section with a template block', async () => {
    render(await section(GUARD_TEMPLATE_SECTION.id))
    expect(loadGuardProfile).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('blocks').getAttribute('data-profile')).toContain('Test Guard One')
    cleanup()
    calls.length = 0
    loadGuardProfile.mockClear()

    render(await section(GUARD_SECTION.id))
    expect(loadGuardProfile).not.toHaveBeenCalled()
    expect(calls).not.toContain('employeeId')
    expect(screen.getByTestId('blocks').getAttribute('data-profile')).toBe('{}')
  })

  it('makes one Supabase client per request: the position read and the profile read share it', async () => {
    render(await section(GUARD_TEMPLATE_SECTION.id))
    expect(calls.filter((c) => c === 'client')).toHaveLength(1)
    cleanup()
    calls.length = 0
    render(await section(GUARD_SECTION.id))
    expect(calls.filter((c) => c === 'client')).toHaveLength(1)
  })
})

describe('an SIC (guard role, supervisor-type position on their own employee row)', () => {
  it('home: gets the supervisor topics, cards and all', async () => {
    viewerRoles = ['guard']
    ownPosition = 'Supervisor Reliever'
    render(await home())
    expect(sectionLinks().map((a) => a.getAttribute('href'))).toEqual(
      getSections('supervisor').map((s) => `/dashboard/reports/guard/guide/${s.id}`),
    )
    for (const t of SUP_ONLY_TITLES) expect(screen.getAllByText(t).length).toBeGreaterThan(0)
    expect(loadViewerSupervisorPosition).toHaveBeenCalledWith(expect.anything(), 'user-1', ['guard'])
  })

  it('home: a guard with a guard position, or no employee row, still gets only guard topics', async () => {
    viewerRoles = ['guard']
    ownPosition = 'Security Guard'
    render(await home())
    expect(sectionLinks().map((a) => a.getAttribute('href'))).toEqual(getSections('guard').map((s) => `/dashboard/reports/guard/guide/${s.id}`))
    for (const t of SUP_ONLY_TITLES) expect(screen.queryByText(t)).toBeNull()
    cleanup()
    ownPosition = null
    render(await home())
    for (const t of SUP_ONLY_TITLES) expect(screen.queryByText(t)).toBeNull()
  })

  it('home: the admin "view as guard" preview still narrows to the guard topics', async () => {
    viewerRoles = ['admin']
    ownPosition = 'Supervisor'
    render(await home({ audience: 'guard' }))
    for (const t of SUP_ONLY_TITLES) expect(screen.queryByText(t)).toBeNull()
  })

  it('home: the guard param cannot narrow an SIC, and a bogus value cannot widen a guard', async () => {
    viewerRoles = ['guard']
    ownPosition = 'Assistant Detachment Commander'
    render(await home({ audience: 'guard' }))
    for (const t of SUP_ONLY_TITLES) expect(screen.getAllByText(t).length).toBeGreaterThan(0)
    cleanup()
    ownPosition = 'Security Guard'
    render(await home({ audience: 'supervisor' }))
    for (const t of SUP_ONLY_TITLES) expect(screen.queryByText(t)).toBeNull()
  })

  it('section: opens a supervisor topic, passes the position flag on (so topic links work, in-app links stay role-based)', async () => {
    viewerRoles = ['guard']
    ownPosition = 'Supervisor Reliever'
    render(await section(SUP_SECTION.id))
    expect(screen.getByRole('heading', { level: 1, name: SUP_SECTION.title })).toBeTruthy()
    expect(JSON.parse(screen.getByTestId('blocks').getAttribute('data-viewer')!)).toEqual({
      roles: ['guard'],
      previewGuard: false,
      supervisorPosition: true,
    })
  })

  it('section: a guard-position viewer still gets notFound for a supervisor topic', async () => {
    viewerRoles = ['guard']
    ownPosition = 'Security Guard'
    await expect(section(SUP_SECTION.id)).rejects.toThrow('NEXT_NOT_FOUND')
    ownPosition = null
    await expect(section(SUP_SECTION.id)).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('section: the admin guard preview still 404s a supervisor topic', async () => {
    viewerRoles = ['admin']
    ownPosition = 'Supervisor'
    await expect(section(SUP_SECTION.id, { audience: 'guard' })).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('reads the position only after the gates passed', async () => {
    sectionGate = 'restricted'
    await expect(home()).rejects.toThrow('redirect /dashboard')
    await expect(section(GUARD_SECTION.id)).rejects.toThrow('redirect /dashboard')
    viewerRoles = []
    sectionGate = 'pass'
    await expect(home()).rejects.toThrow('NEXT_NOT_FOUND')
    expect(calls).not.toContain('position')
  })

  it('counts an SIC\'s open like any non-admin viewer, with the roles they hold', async () => {
    viewerRoles = ['guard']
    ownPosition = 'Supervisor Reliever'
    render(await home())
    expect(recordGuideOpen).toHaveBeenCalledWith(expect.objectContaining({ roles: ['guard'], previewGuard: false, userId: 'user-1' }))
  })
})

describe('guide section page: layout, topic list, previous / next', () => {
  const guard = getSections('guard')
  const prevNext = () => screen.queryByRole('navigation', { name: 'Previous and next topic' })

  it('is left-aligned and has an h1 for the topic', async () => {
    const { container } = render(await section(GUARD_SECTION.id))
    const root = container.firstElementChild as HTMLElement
    expect(root.className).toContain('max-w-6xl')
    expect(root.className).not.toContain('mx-auto')
    expect(screen.getByRole('heading', { level: 1, name: GUARD_SECTION.title })).toBeTruthy()
  })

  it('lists the viewer\'s topics in an aside, marking the current one with aria-current', async () => {
    render(await section(guard[2].id))
    const aside = screen.getByRole('complementary', { name: 'Guide topics' })
    expect(aside.className).toContain('w-64')
    const links = within(aside).getAllByRole('link')
    expect(links.map((a) => a.textContent)).toEqual(guard.map((s) => s.title))
    const current = links.filter((a) => a.getAttribute('aria-current') === 'page')
    expect(current).toHaveLength(1)
    expect(current[0].textContent).toBe(guard[2].title)
    // a guard's aside carries no group headings and no supervisor topics
    expect(within(aside).queryByRole('heading')).toBeNull()
    for (const t of SUP_ONLY_TITLES) expect(within(aside).queryByText(t)).toBeNull()
  })

  it('groups the aside for a supervisor and keeps the preview query on its links', async () => {
    viewerRoles = ['admin']
    render(await section(SUP_SECTION.id))
    const aside = screen.getByRole('complementary', { name: 'Guide topics' })
    expect(within(aside).getAllByRole('heading').map((h) => h.textContent)).toEqual(['For guards', 'For supervisors & SAs'])
    cleanup()
    render(await section(guard[0].id, { audience: 'guard' }))
    const links = within(screen.getByRole('complementary', { name: 'Guide topics' })).getAllByRole('link')
    expect(links.every((a) => a.getAttribute('href')!.endsWith('?audience=guard'))).toBe(true)
  })

  it('first topic has Next only, last topic has Previous only, a middle one both', async () => {
    render(await section(guard[0].id))
    let nav = prevNext()!
    expect(within(nav).queryByText('Previous')).toBeNull()
    expect(within(nav).getByText('Next')).toBeTruthy()
    expect(within(nav).getByRole('link').getAttribute('href')).toBe(`/dashboard/reports/guard/guide/${guard[1].id}`)
    cleanup()

    render(await section(guard[guard.length - 1].id))
    nav = prevNext()!
    expect(within(nav).queryByText('Next')).toBeNull()
    expect(within(nav).getByRole('link').getAttribute('href')).toBe(`/dashboard/reports/guard/guide/${guard[guard.length - 2].id}`)
    cleanup()

    render(await section(guard[3].id))
    nav = prevNext()!
    expect(within(nav).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual([
      `/dashboard/reports/guard/guide/${guard[2].id}`,
      `/dashboard/reports/guard/guide/${guard[4].id}`,
    ])
  })

  it('stays inside the viewer\'s own list: a guard\'s last topic has no Next into supervisor topics; a supervisor continues', async () => {
    render(await section(guard[guard.length - 1].id))
    expect(within(prevNext()!).queryByText('Next')).toBeNull()
    cleanup()
    viewerRoles = ['supervisor', 'guard']
    render(await section(guard[guard.length - 1].id))
    expect(within(prevNext()!).getByText('Next')).toBeTruthy()
  })

  it('keeps the preview query on previous / next', async () => {
    viewerRoles = ['admin']
    render(await section(guard[1].id, { audience: 'guard' }))
    for (const a of within(prevNext()!).getAllByRole('link')) expect(a.getAttribute('href')).toMatch(/\?audience=guard$/)
  })
})

describe('guide home: layout and groups', () => {
  it('is left-aligned, not a centred narrow column', async () => {
    const { container } = render(await home())
    const root = container.firstElementChild as HTMLElement
    expect(root.className).toContain('max-w-6xl')
    expect(root.className).not.toContain('mx-auto')
    expect(root.className).not.toContain('max-w-2xl')
  })

  it('titles the page and its breadcrumb by audience: Guard Guide for a guard and the admin guard preview, Supervisor & SA Guide otherwise', async () => {
    render(await home())
    expect(screen.getByRole('heading', { level: 1, name: 'Guard Guide' })).toBeTruthy()
    expect(crumbNames()).toEqual({ guide: 'Guard Guide' })
    cleanup()
    viewerRoles = ['supervisor']
    render(await home())
    expect(screen.getByRole('heading', { level: 1, name: 'Supervisor & SA Guide' })).toBeTruthy()
    expect(crumbNames()).toEqual({ guide: 'Supervisor & SA Guide' })
    cleanup()
    viewerRoles = ['admin']
    render(await home())
    expect(screen.getByRole('heading', { level: 1, name: 'Supervisor & SA Guide' })).toBeTruthy()
    cleanup()
    render(await home({ audience: 'guard' }))
    expect(screen.getByRole('heading', { level: 1, name: 'Guard Guide' })).toBeTruthy()
    expect(crumbNames()).toEqual({ guide: 'Guard Guide' })
  })

  it('topic page renames the guide breadcrumb step by audience too, next to the topic name', async () => {
    render(await section(GUARD_SECTION.id))
    expect(crumbNames()).toEqual({ guide: 'Guard Guide', [GUARD_SECTION.id]: GUARD_SECTION.title })
    cleanup()
    viewerRoles = ['supervisor']
    render(await section(GUARD_SECTION.id))
    expect(crumbNames().guide).toBe('Supervisor & SA Guide')
  })

  it('has the new subtitle and an h1', async () => {
    render(await home())
    expect(screen.getByRole('heading', { level: 1, name: 'Guard Guide' })).toBeTruthy()
    expect(screen.getByText('The rules, the steps, and ready-to-send text formats for your duty.')).toBeTruthy()
  })

  it('shows a guard one list with no group headings', async () => {
    render(await home())
    expect(screen.queryByRole('heading', { level: 2 })).toBeNull()
  })

  it('shows an admin previewing as a guard one list with no group headings', async () => {
    viewerRoles = ['admin']
    render(await home({ audience: 'guard' }))
    expect(screen.queryByRole('heading', { level: 2 })).toBeNull()
  })

  it.each([[['supervisor', 'guard']], [['admin']]])('splits %j into two labelled groups, guards first', async (roles) => {
    viewerRoles = roles
    render(await home())
    const headings = screen.getAllByRole('heading', { level: 2 })
    expect(headings.map((h) => h.textContent)).toEqual(['For guards', 'For supervisors & SAs'])
    const guards = screen.getByRole('region', { name: 'For guards' })
    const sups = screen.getByRole('region', { name: 'For supervisors & SAs' })
    expect(within(guards).getAllByRole('link')).toHaveLength(getSections('guard').length)
    expect(within(sups).getAllByRole('link')).toHaveLength(SECTIONS.length - getSections('guard').length)
    expect(screen.getByText('What every guard needs to know on duty.')).toBeTruthy()
    expect(screen.getByText('Screening, reports and scheduling.')).toBeTruthy()
  })

  it('puts no supervisor text anywhere in a guard\'s cards', async () => {
    const { container } = render(await home())
    for (const t of SUP_ONLY_TITLES) expect(container.textContent).not.toContain(t)
  })
})

describe('guide home: search', () => {
  it('has a visible label, a search input and a 44px tall text-base field', async () => {
    render(await home())
    const box = screen.getByLabelText('Search the guide') as HTMLInputElement
    expect(box.type).toBe('search')
    expect(box.placeholder).toBe('e.g. AWOL, leave, sound-off')
    expect(box.className).toContain('h-11')
    expect(box.className).toContain('text-base')
  })

  it('filters as you type, hides empty groups, announces the count, and shows a snippet for body hits', async () => {
    viewerRoles = ['supervisor', 'guard']
    const user = userEvent.setup()
    render(await home())
    await user.type(screen.getByLabelText('Search the guide'), 'visitation')
    expect(screen.getByRole('heading', { level: 2, name: 'For supervisors & SAs' })).toBeTruthy()
    const live = document.querySelector('[aria-live="polite"]')!
    expect(live.textContent).toMatch(/^\d+ topics? match(es)?$/)
    expect(sectionLinks().length).toBeGreaterThan(0)
    expect(sectionLinks().length).toBeLessThan(SECTIONS.length)
  })

  it('shows a friendly empty state with a Contacts link that keeps the preview query', async () => {
    viewerRoles = ['admin']
    const user = userEvent.setup()
    render(await home({ audience: 'guard' }))
    await user.type(screen.getByLabelText('Search the guide'), 'zzzqqq')
    expect(screen.getByText('No topic matches “zzzqqq”.')).toBeTruthy()
    expect(screen.getByText(/Try “AWOL”, “leave” or “sound-off”, or open/)).toBeTruthy()
    expect(within(screen.getByText(/Try “AWOL”/)).getByRole('link', { name: 'Contacts' }).getAttribute('href')).toBe('/dashboard/reports/guard/guide/contacts?audience=guard')
    expect(document.querySelector('[aria-live="polite"]')!.textContent).toBe('No topics match')
  })

  it('clears with the button and with Escape', async () => {
    const user = userEvent.setup()
    render(await home())
    const box = screen.getByLabelText('Search the guide') as HTMLInputElement
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull()
    await user.type(box, 'zzzqqq')
    await user.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(box.value).toBe('')
    expect(sectionLinks()).toHaveLength(getSections('guard').length)
    await user.type(box, 'zzzqqq')
    await user.keyboard('{Escape}')
    expect(box.value).toBe('')
    expect(sectionLinks()).toHaveLength(getSections('guard').length)
  })

  it('cannot find supervisor text as a guard', async () => {
    const user = userEvent.setup()
    render(await home())
    await user.type(screen.getByLabelText('Search the guide'), SUP_SECTION.title)
    // its words also occur in guard topics, so those may match, but the supervisor topic itself never can
    expect(screen.queryAllByRole('link').some((a) => a.getAttribute('href')!.endsWith(`/${SUP_SECTION.id}`))).toBe(false)
  })
})

describe('guide home: Last updated line', () => {
  it('renders the GUIDE_VERSION day as a PHT date, anchored at noon UTC (no off-by-one in any timezone)', async () => {
    render(await home())
    expect(screen.getByText(/Last updated/).textContent).toBe('Last updated January 2, 2026')
    expect(document.querySelector('time')!.getAttribute('datetime')).toBe('2026-01-02')
  })
})

describe('admin bar: release switch state', () => {
  const OFF_NOTE = "Not live yet: guards, supervisors and SAs can't open the guide."
  const ON_NOTE = 'Live for guards, supervisors and SAs.'

  it('tells an admin the guide is not live yet while the switch is off', async () => {
    vi.stubEnv('GUARD_GUIDE_ENABLED', '')
    viewerRoles = ['admin']
    render(await home())
    expect(screen.getByText(OFF_NOTE)).toBeTruthy()
    expect(screen.queryByText(ON_NOTE)).toBeNull()
    expect(screen.getByText('Admin view')).toBeTruthy()
  })

  it('also shows it in the guard preview', async () => {
    vi.stubEnv('GUARD_GUIDE_ENABLED', '')
    viewerRoles = ['admin']
    render(await home({ audience: 'guard' }))
    expect(screen.getByText(OFF_NOTE)).toBeTruthy()
  })

  it('says it is live once the switch is on', async () => {
    viewerRoles = ['admin']
    render(await home())
    expect(screen.getByText(ON_NOTE)).toBeTruthy()
    expect(screen.queryByText(OFF_NOTE)).toBeNull()
  })

  it.each([['', 'off'], ['true', 'on']])('never prints the env var name or an emoji (switch %j)', async (value) => {
    vi.stubEnv('GUARD_GUIDE_ENABLED', value)
    viewerRoles = ['admin']
    const { container } = render(await home())
    expect(container.textContent).not.toContain('GUARD_GUIDE_ENABLED')
    expect(container.textContent).not.toMatch(/\p{Extended_Pictographic}/u)
  })

  it('has a labelled, aria-hidden eye icon and 44px segmented targets', async () => {
    viewerRoles = ['admin']
    render(await home())
    const nav = screen.getByRole('navigation', { name: 'Guide view' })
    expect(nav.querySelector('svg')).toBeNull()
    expect(document.querySelector('svg.lucide-eye')?.getAttribute('aria-hidden')).toBe('true')
    for (const a of within(nav).getAllByRole('link')) expect(a.className).toContain('min-h-[44px]')
  })

  it('marks the active segment with aria-current', async () => {
    viewerRoles = ['admin']
    render(await home())
    const all = screen.getByRole('link', { name: 'All topics' })
    const guard = screen.getByRole('link', { name: 'Guard view' })
    expect(all.getAttribute('aria-current')).toBe('page')
    expect(guard.getAttribute('aria-current')).toBeNull()
    cleanup()
    render(await home({ audience: 'guard' }))
    expect(screen.getByRole('link', { name: 'All topics' }).getAttribute('aria-current')).toBeNull()
    expect(screen.getByRole('link', { name: 'Guard view' }).getAttribute('aria-current')).toBe('page')
  })

  it('never shows the bar (or any switch note) to a non-admin', async () => {
    viewerRoles = ['supervisor', 'guard']
    render(await home())
    expect(screen.queryByRole('navigation', { name: 'Guide view' })).toBeNull()
    expect(screen.queryByText(OFF_NOTE)).toBeNull()
    expect(screen.queryByText(ON_NOTE)).toBeNull()
  })
})

describe('admin "view as guard" (?audience=guard)', () => {
  const GUARD_HREFS = getSections('guard').map((s) => `/dashboard/reports/guard/guide/${s.id}?audience=guard`)
  const cardHrefs = () => cardLinks().map((a) => a.getAttribute('href')).filter((h) => h!.includes('/guide/'))

  describe('home', () => {
    it.each([[['admin']], [['super_admin']], [['department_manager']]])('lists guard sections only for %j, links carrying the param', async (roles) => {
      viewerRoles = roles
      render(await home({ audience: 'guard' }))
      expect(cardHrefs()).toEqual(GUARD_HREFS)
      for (const t of SUP_ONLY_TITLES) expect(screen.queryByText(t)).toBeNull()
      expect(screen.getByText(/Previewing as a guard/)).toBeTruthy()
      expect(screen.getByRole('link', { name: 'All topics' }).getAttribute('href')).toBe('/dashboard/reports/guard/guide')
    })

    it('without the param an admin sees every section, plain links, and the "Guard view" toggle', async () => {
      viewerRoles = ['admin']
      render(await home())
      expect(cardHrefs()).toEqual(SECTIONS.map((s) => `/dashboard/reports/guard/guide/${s.id}`))
      expect(screen.getByRole('link', { name: 'Guard view' }).getAttribute('href')).toBe('/dashboard/reports/guard/guide?audience=guard')
      expect(screen.queryByText(/Previewing as a guard/)).toBeNull()
    })

    it('works for an admin while the switch is off', async () => {
      vi.stubEnv('GUARD_GUIDE_ENABLED', '')
      viewerRoles = ['admin']
      render(await home({ audience: 'guard' }))
      expect(cardHrefs()).toEqual(GUARD_HREFS)
    })

    it.each([[['guard']], [['supervisor', 'guard']], [['sa', 'supervisor', 'guard']]])(
      'changes nothing for non-admin %j: no toggle, no note, same sections, plain links',
      async (roles) => {
        viewerRoles = roles
        render(await home())
        const plain = cardHrefs()
        cleanup()
        render(await home({ audience: 'guard' }))
        expect(cardHrefs()).toEqual(plain)
        expect(plain.every((h) => !h!.includes('audience'))).toBe(true)
        expect(screen.queryByRole('link', { name: 'Guard view' })).toBeNull()
        expect(screen.queryByRole('link', { name: 'All topics' })).toBeNull()
        expect(screen.queryByText(/Previewing as a guard/)).toBeNull()
      },
    )

    it('keeps the gate order: a restricted admin is redirected before the param is read', async () => {
      sectionGate = 'restricted'
      viewerRoles = ['admin']
      await expect(home({ audience: 'guard' })).rejects.toThrow('redirect /dashboard')
      expect(calls).toEqual(['gate:reports-guard'])
    })
  })

  describe('section page', () => {
    it('404s a supervisor section for an admin previewing as a guard', async () => {
      viewerRoles = ['admin']
      await expect(section(SUP_SECTION.id, { audience: 'guard' })).rejects.toThrow('NEXT_NOT_FOUND')
    })

    it('still renders a guard section, and Back to Guard Guide carries the param', async () => {
      viewerRoles = ['admin']
      render(await section(GUARD_SECTION.id, { audience: 'guard' }))
      expect(screen.getByRole('link', { name: /All topics/ }).getAttribute('href')).toBe('/dashboard/reports/guard/guide?audience=guard')
    })

    it('without the param an admin still reads a supervisor section, Back link plain', async () => {
      viewerRoles = ['admin']
      render(await section(SUP_SECTION.id))
      expect(screen.getByTestId('blocks').getAttribute('data-section')).toBe(SUP_SECTION.id)
      expect(screen.getByRole('link', { name: /All topics/ }).getAttribute('href')).toBe('/dashboard/reports/guard/guide')
    })

    it('a supervisor with the param still reads supervisor sections, Back link plain (ignored)', async () => {
      viewerRoles = ['supervisor', 'guard']
      render(await section(SUP_SECTION.id, { audience: 'guard' }))
      expect(screen.getByTestId('blocks').getAttribute('data-section')).toBe(SUP_SECTION.id)
      expect(screen.getByRole('link', { name: /All topics/ }).getAttribute('href')).toBe('/dashboard/reports/guard/guide')
    })

    it('a guard with the param gets no extra access: supervisor section 404s as before', async () => {
      await expect(section(SUP_SECTION.id, { audience: 'supervisor' })).rejects.toThrow('NEXT_NOT_FOUND')
    })

    it('keeps the gate order: a restricted admin is redirected before the param is read', async () => {
      sectionGate = 'restricted'
      viewerRoles = ['admin']
      await expect(section(GUARD_SECTION.id, { audience: 'guard' })).rejects.toThrow('redirect /dashboard')
      expect(calls).toEqual(['gate:reports-guard'])
    })
  })
})

describe('Contacts button', () => {
  const headerContacts = () => screen.getAllByRole('link', { name: 'Contacts' }).filter((a) => a.closest('li') === null && a.closest('aside') === null)

  it('shows on the index with a phone icon, the visible label and a 44px target', async () => {
    render(await home())
    const [a] = headerContacts()
    expect(a.getAttribute('href')).toBe('/dashboard/reports/guard/guide/contacts')
    expect(a.textContent).toBe('Contacts')
    expect(a.querySelector('svg.lucide-phone')?.getAttribute('aria-hidden')).toBe('true')
    expect(a.className).toContain('min-h-[44px]')
  })

  it('shows on a topic and keeps the preview query', async () => {
    viewerRoles = ['admin']
    render(await section(GUARD_SECTION.id, { audience: 'guard' }))
    const [a] = headerContacts()
    expect(a.getAttribute('href')).toBe('/dashboard/reports/guard/guide/contacts?audience=guard')
    cleanup()
    render(await section(GUARD_SECTION.id))
    expect(headerContacts()[0].getAttribute('href')).toBe('/dashboard/reports/guard/guide/contacts')
  })

  it('is hidden on the contacts topic itself', async () => {
    render(await section('contacts'))
    expect(headerContacts()).toHaveLength(0)
  })
})

describe('What changed note', () => {
  const note = () => document.querySelector('details')
  const lines = () => Array.from(note()!.querySelectorAll('li')).map((li) => li.textContent)

  it('shows inside the 14-day window, with a 44px summary, and nothing is stored', async () => {
    serverToday = '2026-11-28'
    render(await home())
    expect(note()).not.toBeNull()
    expect(note()!.querySelector('summary')!.textContent).toBe('What changed in this update')
    expect(note()!.querySelector('summary')!.className).toContain('min-h-[44px]')
  })

  it('is gone from the 15th day on, leaving only the date', async () => {
    serverToday = '2026-12-02'
    render(await home())
    expect(note()).toBeNull()
    expect(screen.getByText(/Last updated/)).toBeTruthy()
  })

  it('gives a guard guard lines only, each linked to its topic', async () => {
    serverToday = '2026-11-13'
    render(await home())
    const links = Array.from(note()!.querySelectorAll('a')).map((a) => a.getAttribute('href'))
    expect(links).toContain('/dashboard/reports/guard/guide/on-post')
    for (const href of links) expect(getSections('guard').some((s) => href!.endsWith(`/${s.id}`))).toBe(true)
    expect(lines().join(' ')).not.toContain('File the Beyond 12 hours report')
  })

  it('gives a supervisor both audiences, and keeps the preview query for an admin previewing as a guard', async () => {
    serverToday = '2026-11-13'
    viewerRoles = ['supervisor', 'guard']
    render(await home())
    expect(lines().join(' ')).toContain('File the Beyond 12 hours report in EagleWatch')
    cleanup()
    viewerRoles = ['admin']
    render(await home({ audience: 'guard' }))
    expect(lines().join(' ')).not.toContain('File the Beyond 12 hours report')
    for (const a of Array.from(note()!.querySelectorAll('a'))) expect(a.getAttribute('href')).toMatch(/\?audience=guard$/)
  })
})

describe('Message templates only', () => {
  const TEMPLATE_IDS = SECTIONS.filter((s) => s.audience === 'guard' && s.blocks.some((b) => b.type === 'template')).map((s) => s.id)

  it('lists only topics with a template and shows their template titles', async () => {
    const user = userEvent.setup()
    render(await home())
    const toggle = screen.getByLabelText('Message templates only') as HTMLInputElement
    expect(toggle.checked).toBe(false)
    await user.click(toggle)
    const ids = sectionLinks().map((a) => a.getAttribute('href')!.split('/').pop())
    expect(ids).toEqual(TEMPLATE_IDS)
    const first = SECTIONS.find((s) => s.id === TEMPLATE_IDS[0])!
    const titles = first.blocks.flatMap((b) => (b.type === 'template' ? [b.template.title] : []))
    for (const t of titles) expect(screen.getAllByText(`Template: ${t}`).length).toBeGreaterThan(0)
    await user.click(toggle)
    expect(sectionLinks()).toHaveLength(getSections('guard').length)
    expect(screen.queryByText(/Template: /)).toBeNull()
  })

  it('works together with the search box', async () => {
    const user = userEvent.setup()
    render(await home())
    await user.click(screen.getByLabelText('Message templates only'))
    await user.type(screen.getByLabelText('Search the guide'), 'zzzqqq')
    expect(screen.getByText('No topic matches “zzzqqq”.')).toBeTruthy()
    await user.clear(screen.getByLabelText('Search the guide'))
    expect(sectionLinks().length).toBe(TEMPLATE_IDS.length)
  })

  it('carries no supervisor template title to a guard', async () => {
    const supTemplates = SECTIONS.filter((s) => s.audience === 'supervisor').flatMap((s) =>
      s.blocks.flatMap((b) => (b.type === 'template' ? [b.template.title] : [])),
    )
    const user = userEvent.setup()
    const { container } = render(await home())
    await user.click(screen.getByLabelText('Message templates only'))
    for (const t of supTemplates) expect(container.textContent).not.toContain(t)
  })
})

describe('counting online opens', () => {
  it('hands the index open to the recorder with the viewer and the index key', async () => {
    viewerRoles = ['guard']
    render(await home())
    expect(recordGuideOpen).toHaveBeenCalledWith({ roles: ['guard'], previewGuard: false, userId: 'user-1', pageKey: 'guard-guide' })
  })

  it('hands a topic open over with the per-topic key, and the preview flag for an admin preview', async () => {
    viewerRoles = ['supervisor', 'guard']
    render(await section(SUP_SECTION.id))
    expect(recordGuideOpen).toHaveBeenCalledWith({
      roles: ['supervisor', 'guard'],
      previewGuard: false,
      userId: 'user-1',
      pageKey: `guard-guide:${SUP_SECTION.id}`,
    })
    cleanup()
    recordGuideOpen.mockClear()
    viewerRoles = ['admin']
    render(await section(GUARD_SECTION.id, { audience: 'guard' }))
    expect(recordGuideOpen).toHaveBeenCalledWith(expect.objectContaining({ previewGuard: true }))
  })

  it('records nothing when the gate fails or the topic is a 404', async () => {
    await expect(section('no-such-section')).rejects.toThrow('NEXT_NOT_FOUND')
    await expect(section(SUP_SECTION.id)).rejects.toThrow('NEXT_NOT_FOUND')
    vi.stubEnv('GUARD_GUIDE_ENABLED', '')
    await expect(home()).rejects.toThrow('NEXT_NOT_FOUND')
    expect(recordGuideOpen).not.toHaveBeenCalled()
  })
})
