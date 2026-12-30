import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, act } from '@testing-library/react'

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('../UserActions', () => ({ default: () => null }))
// Renders the match it receives, so a test can tell a blank cell or a wrong-row match from the right one.
// A test that needs the real cell (the ✓ / ≠ marks) sets `realMatch.on`.
const realMatch = vi.hoisted(() => ({ on: false }))
vi.mock('../InlineLinkMatch', async (importActual) => {
  const actual = await importActual<typeof import('../InlineLinkMatch')>()
  return {
    default: (p: React.ComponentProps<typeof actual.default>) =>
      realMatch.on ? <actual.default {...p} /> : <span>{`match:${p.match.status}|${p.match.detachment_name}|typed:${p.typedName}`}</span>,
  }
})
vi.mock('../CopyButton', () => ({ default: () => null }))
// Captures the props the bulk bar last received (R3-B1).
let bulkProps: { selectedIds: string[]; formSubmittedAtById?: Record<string, string | null> } | null = null
vi.mock('../BulkActionBar', () => ({ default: (p: typeof bulkProps) => { bulkProps = p; return null } }))

import UsersSection, { type Row } from '../UsersSection'
import MultipleLoginsSection from '../MultipleLoginsSection'
import UsersTabs from '../UsersTabs'
import GlobalUserSearch from '../GlobalUserSearch'
import type { Profile } from '@/types/auth'

const mkRow = (n: number): Row => ({
  profile: {
    id: `u${n}`, email: `user${n}@example.com`, roles: ['guard'], created_at: '2026-01-01T00:00:00Z', status: 'active',
  } as unknown as Profile,
  linked: null,
  displayLast: `Last${String(n).padStart(2, '0')}`,
  displayFirst: 'First',
  displayGuardCode: `G${n}`,
  displayContact: null,
  lastActivity: null,
  lastSeen: null,
})
// 15 rows, so u12 sits on page 2 (10 per page)
const makeRows = () => Array.from({ length: 15 }, (_, i) => mkRow(i + 1))

const ui = (rows: Row[]) => <UsersSection title="Linked accounts" anchorId="linked-accounts" rows={rows} empty="none" isSuperAdmin now={Date.parse('2026-02-01T00:00:00Z')} />
const search = () => screen.getByPlaceholderText('Search name, guard code or email…') as HTMLInputElement

beforeEach(() => { window.location.hash = '#linked-accounts/u12' })
afterEach(() => { cleanup(); window.location.hash = '' })

describe('UsersSection ?login= focus (#2936)', () => {
  // Failure caught: the "needs linking" notice names one login, but the admin lands on page 1 of the table with nothing marking it.
  it('shows the page holding the login and rings it, with no hash in the URL', () => {
    window.location.hash = ''
    const rows = makeRows()
    render(<UsersSection title="Unlinked accounts" anchorId="unlinked-accounts" rows={rows} empty="none" isSuperAdmin now={Date.parse('2026-02-01T00:00:00Z')} focusProfileId="u12" />)
    const ringed = Array.from(document.querySelectorAll('[data-account-row="u12"]')).filter((n) => /ring-2|outline-blue-500/.test(n.className))
    expect(ringed.length).toBeGreaterThan(0)
  })
})

describe('UsersSection ?login= focus on a second notice (R1-B1)', () => {
  // Failure caught: opening notice B after notice A (same mounted table, fresh rows) leaves the table on A's page, so B is ringed but not shown.
  it('moves to the page of the newly requested login', () => {
    window.location.hash = ''
    const section = (focus: string) => <UsersSection title="Unlinked accounts" anchorId="unlinked-accounts" rows={makeRows()} empty="none" isSuperAdmin now={Date.parse('2026-02-01T00:00:00Z')} focusProfileId={focus} />
    const { rerender } = render(section('u1'))
    rerender(section('u12'))
    const ringed = Array.from(document.querySelectorAll('[data-account-row="u12"]')).filter((n) => /ring-2|outline-blue-500/.test(n.className))
    expect(ringed.length).toBeGreaterThan(0)
  })
})

describe('UsersSection ?login= focus with a typed filter (R2-B1)', () => {
  // Failure caught: the jump reads its page from the still-filtered list (login on page 1 of one match), then the filter resets and the table stays on page 1.
  it('pages by the unfiltered list when a search was typed before the second notice', () => {
    window.location.hash = ''
    const section = (focus: string) => <UsersSection title="Unlinked accounts" anchorId="unlinked-accounts" rows={makeRows()} empty="none" isSuperAdmin now={Date.parse('2026-02-01T00:00:00Z')} focusProfileId={focus} />
    const { rerender } = render(section('u1'))
    fireEvent.change(search(), { target: { value: 'last12' } })
    rerender(section('u12'))
    const ringed = Array.from(document.querySelectorAll('[data-account-row="u12"]')).filter((n) => /ring-2|outline-blue-500/.test(n.className))
    expect(ringed.length).toBeGreaterThan(0)
  })
})

describe('UsersSection deep link (R1-F3)', () => {
  it('jumps to the linked account once on arrival', () => {
    render(ui(makeRows()))
    expect(document.querySelectorAll('[data-account-row="u12"]').length).toBeGreaterThan(0)
  })

  it('does not clear the user\'s filter when the server refreshes the rows while the hash is still in the URL', () => {
    const { rerender } = render(ui(makeRows()))
    fireEvent.change(search(), { target: { value: 'last03' } })
    expect(search().value).toBe('last03')
    rerender(ui(makeRows())) // router.refresh(): same data, new array identity
    expect(search().value).toBe('last03')
  })

  it('a new hash value is applied (and clears the filter) when the user follows another Manage link', async () => {
    render(ui(makeRows()))
    fireEvent.change(search(), { target: { value: 'last03' } })
    await act(async () => { window.location.hash = '#linked-accounts/u5'; window.dispatchEvent(new HashChangeEvent('hashchange')) })
    expect(search().value).toBe('')
  })
})

describe('UsersSection bulk Delete stamp (R3-B1)', () => {
  const OLD = '2026-01-10T00:00:00Z'
  const NEW = '2026-01-20T00:00:00Z'
  const withStamp = (stamp: string) => makeRows().map((r) => ({ ...r, profile: { ...r.profile, profile_form_submitted_at: stamp } as Profile }))
  const bulkUi = (rows: Row[]) => <UsersSection title="Unlinked" anchorId="unlinked" rows={rows} empty="none" isSuperAdmin bulkAction="delete" now={Date.parse('2026-02-01T00:00:00Z')} />

  beforeEach(() => { window.location.hash = ''; bulkProps = null })

  it('a refresh carrying a newer submission still sends the stamp the row showed when it was ticked', () => {
    const { rerender } = render(bulkUi(withStamp(OLD)))
    fireEvent.click(screen.getAllByLabelText('Select user1@example.com')[0])
    expect(bulkProps?.formSubmittedAtById).toEqual({ u1: OLD })
    rerender(bulkUi(withStamp(NEW))) // the user resubmitted; another row action refreshed the page
    expect(bulkProps?.selectedIds).toEqual(['u1'])
    expect(bulkProps?.formSubmittedAtById).toEqual({ u1: OLD })
  })

  it('select-all on the page captures each row\'s shown stamp too', () => {
    const { rerender } = render(bulkUi(withStamp(OLD)))
    fireEvent.click(screen.getByLabelText(/select all/i))
    rerender(bulkUi(withStamp(NEW)))
    expect(Object.values(bulkProps?.formSubmittedAtById ?? {})).toEqual(Array(10).fill(OLD))
  })

  // Catches (R4-S1): Select All after a refresh re-stamping a row that was already ticked with the resubmitted value.
  it('select-all after a refresh keeps an already-ticked row\'s original stamp', () => {
    const { rerender } = render(bulkUi(withStamp(OLD)))
    fireEvent.click(screen.getAllByLabelText('Select user1@example.com')[0])
    rerender(bulkUi(withStamp(NEW)))
    fireEvent.click(screen.getByLabelText(/select all/i))
    const stamps = bulkProps?.formSubmittedAtById ?? {}
    expect(stamps.u1).toBe(OLD)
    expect(Object.entries(stamps).filter(([id]) => id !== 'u1').map(([, s]) => s)).toEqual(Array(9).fill(NEW))
  })

  // Catches (R1-B2): an account that left the section (linked on its own row, then refreshed away) staying in the selection, so a
  // later bulk action (Delete, Make admin) still acts on it. And (R2-B1) coming back already ticked when another admin unlinks it.
  it('drops a ticked row that left the section for good and keeps the other\'s original stamp', () => {
    const { rerender } = render(bulkUi(withStamp(OLD)))
    fireEvent.click(screen.getAllByLabelText('Select user1@example.com')[0])
    fireEvent.click(screen.getAllByLabelText('Select user2@example.com')[0])
    expect(bulkProps?.selectedIds).toEqual(['u1', 'u2'])
    rerender(bulkUi(withStamp(NEW).filter((r) => r.profile.id !== 'u2')))
    expect(bulkProps?.selectedIds).toEqual(['u1'])
    expect(bulkProps?.formSubmittedAtById).toEqual({ u1: OLD })
    rerender(bulkUi(withStamp(NEW))) // u2 is back in the section, and nobody ticked it again
    expect((screen.getAllByLabelText('Select user2@example.com')[0] as HTMLInputElement).checked).toBe(false)
    expect(bulkProps?.selectedIds).toEqual(['u1'])
    expect(bulkProps?.formSubmittedAtById).toEqual({ u1: OLD })
  })
})

// "Rows per page" — catches a page-size change that leaves the wrong number of rows on screen.
describe('Rows per page', () => {
  const NOW = Date.parse('2026-02-01T00:00:00Z')
  const thirty = Array.from({ length: 30 }, (_, i) => mkRow(i + 1))
  beforeEach(() => { window.location.hash = '' })

  it('UsersSection shows 25 rows and "1–25 of 30" after switching from 10 to 25', () => {
    render(<UsersSection title="Linked accounts" anchorId="linked-accounts" rows={thirty} empty="none" isSuperAdmin now={NOW} />)
    expect(document.querySelectorAll('tr[data-account-row]').length).toBe(10)
    fireEvent.change(screen.getByDisplayValue('10'), { target: { value: '25' } })
    expect(document.querySelectorAll('tr[data-account-row]').length).toBe(25)
    expect(screen.getByText('1–25 of 30')).toBeTruthy()
  })

  it('MultipleLoginsSection shows 25 rows and "1–25 of 30" after switching from 10 to 25', () => {
    const multi = thirty.map((r, i) => ({
      employeeId: `e${i}`, guardCode: `G${i}`, fullName: `Name ${i}`, employeeStatus: null, detachmentName: null,
      accounts: [
        { id: `a${i}`, isPrimary: true, email: `a${i}@example.com`, fullName: null, lastActivity: null, lastSeen: null },
        { id: `b${i}`, isPrimary: false, email: `b${i}@example.com`, fullName: null, lastActivity: null, lastSeen: null },
      ],
    }))
    const { container } = render(<MultipleLoginsSection anchorId="multiple-logins" rows={multi} now={NOW} />)
    expect(container.querySelectorAll('tbody tr').length).toBe(10)
    fireEvent.change(screen.getByDisplayValue('10'), { target: { value: '25' } })
    expect(container.querySelectorAll('tbody tr').length).toBe(25)
    expect(screen.getByText('1–25 of 30')).toBeTruthy()
  })
})

// Catches admins not finding an account by email or guard code in a UsersSection table
// (the search used to match the name only).
describe('UsersSection search', () => {
  const NOW = Date.parse('2026-02-01T00:00:00Z')
  beforeEach(() => { window.location.hash = '' })

  it('finds a row by email and by guard code, not just by name', () => {
    render(<UsersSection title="Linked accounts" anchorId="linked-accounts" rows={makeRows()} empty="none" isSuperAdmin now={NOW} />)
    fireEvent.change(search(), { target: { value: 'USER7@example.com' } })
    expect(document.querySelectorAll('tr[data-account-row]').length).toBe(1)
    expect(document.querySelector('tr[data-account-row="u7"]')).toBeTruthy()
    fireEvent.change(search(), { target: { value: 'g12' } })
    expect(document.querySelectorAll('tr[data-account-row="u12"]').length).toBe(1)
  })
})

// Catches the suggested employee's status + detachment going missing from the Possible match cell (or coming back as
// separate Unlinked columns that read as the login's own), so admins can't see who a typed guard code points at.
describe('UsersSection possible-match employee details', () => {
  const NOW = Date.parse('2026-02-01T00:00:00Z')
  beforeEach(() => { window.location.hash = '' })

  const unlinkedUi = (rows: Row[], matches: Record<string, { id: string; full_name: string; status?: string | null; detachment_name?: string | null }>) => (
    <UsersSection title="Unlinked" anchorId="unlinked" rows={rows} empty="none" isSuperAdmin claimedGroup matchByGuardCode={matches} now={NOW} />
  )
  const submitted = (n: number): Row => {
    const r = mkRow(n)
    return { ...r, profile: { ...r.profile, profile_form_submitted_at: '2026-01-10T00:00:00Z' } as Profile }
  }

  // (The match cell itself is mocked in this file; its two-line content is tested with InlineLinkMatch.)
  it('has no Employee status / Detachment columns, and says so when a code matches no employee', () => {
    const { container } = render(unlinkedUi([submitted(1), submitted(2)], {
      g1: { id: 'e1', full_name: 'Match One', status: 'on_duty', detachment_name: 'Alpha Detachment' },
    }))
    const table = container.querySelector('table') as HTMLElement
    const headers = Array.from(table.querySelectorAll('th')).map((th) => th.textContent)
    expect(headers).toContain('Possible match')
    expect(headers).not.toContain('Employee status')
    expect(headers).not.toContain('Detachment')
    const matched = table.querySelector('tr[data-account-row="u1"]') as HTMLElement
    expect(matched.textContent).not.toContain('No employee with this code')
    expect(matched.textContent).toContain('match:on_duty|Alpha Detachment')
    const unmatched = table.querySelector('tr[data-account-row="u2"]') as HTMLElement
    expect(unmatched.textContent).toContain('No employee with this code')
    expect(unmatched.textContent).not.toContain('match:')
    // the phone card says the same for the unmatched account (and carries the matched one's details)
    const unmatchedCard = container.querySelector('[data-account-row="u2"]:not(tr)') as HTMLElement
    expect(unmatchedCard.textContent).toContain('No employee with this code')
    const matchedCard = container.querySelector('[data-account-row="u1"]:not(tr)') as HTMLElement
    expect(matchedCard.textContent).toContain('match:on_duty|Alpha Detachment')
    expect(matchedCard.textContent).not.toContain('No employee with this code')
  })

  // Catches the Unlinked table going back to three separate typed columns, and a ✓ / ≠ missing or inverted next to the employee's own code and number
  // (the admin compares what was typed with the record at a glance: same code must read "matches", a different number "differs").
  it('combines the typed columns and marks the employee code matching and the number differing', () => {
    realMatch.on = true
    try {
      const r = submitted(1)
      const row: Row = { ...r, displayContact: '09171234567' }
      const { container } = render(unlinkedUi([row], { g1: { id: 'e1', full_name: 'Last01, First', guard_code: 'G1', contact_number: '09189999999' } as never }))
      const table = container.querySelector('table') as HTMLElement
      // the main sort button's text: the combined header also holds the small Code / Number sort buttons
      const headers = Array.from(table.querySelectorAll('th')).map((th) => ((th.querySelector('button') ?? th).textContent ?? '').replace('↕', '').trim())
      expect(headers).toContain('Typed at sign-up')
      expect(headers).not.toContain('Contact number')
      expect(headers).not.toContain('Guard code')
      // the combined cell itself carries what was typed: name, code and number (a dropped number would not show in the match cell's marks)
      const typedCell = table.querySelectorAll('tr[data-account-row="u1"] td')[headers.indexOf('Typed at sign-up')] as HTMLElement
      expect(typedCell.textContent).toContain('Last01')
      expect(typedCell.textContent).toContain('First')
      expect(typedCell.textContent).toContain('G1')
      expect(typedCell.textContent).toContain('09171234567')
      const cell = Array.from(table.querySelectorAll('tr[data-account-row="u1"] td')).find((td) => td.textContent?.includes('09189999999')) as HTMLElement
      expect(cell.textContent).toContain('G1✓ matches what they typed')
      expect(cell.textContent).toContain('09189999999≠ differs from what they typed')
    } finally {
      realMatch.on = false
    }
  })

  // Catches (#3510): the combined "Typed at sign-up" header sorting by name only, so the sign-ups table could no longer be ordered by the typed guard code or number.
  it('sorts the sign-ups by the typed code or number from the secondary controls in the combined header', () => {
    const mk = (n: number, last: string, code: string, contact: string): Row => ({ ...submitted(n), displayLast: last, displayGuardCode: code, displayContact: contact })
    // name order: u1, u2, u3; code order: u3, u1, u2; number order: u2, u3, u1
    const rows = [mk(1, 'Alba', 'G200', '0900000003'), mk(2, 'Bravo', 'G300', '0900000001'), mk(3, 'Cruz', 'G100', '0900000002')]
    const { container } = render(unlinkedUi(rows, {}))
    const order = () => Array.from(container.querySelectorAll('tr[data-account-row]')).map((tr) => tr.getAttribute('data-account-row'))
    expect(order()).toEqual(['u1', 'u2', 'u3'])
    fireEvent.click(screen.getByRole('button', { name: 'Sort by typed guard code' }))
    expect(order()).toEqual(['u3', 'u1', 'u2'])
    // the active button names its direction (the static label would otherwise hide it from a screen reader)
    fireEvent.click(screen.getByRole('button', { name: 'Sort by typed guard code, ascending' }))
    expect(order()).toEqual(['u2', 'u1', 'u3'])
    expect(screen.getByRole('button', { name: 'Sort by typed guard code, descending' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Sort by typed contact number' }))
    expect(order()).toEqual(['u2', 'u3', 'u1'])
    expect(screen.getByRole('button', { name: 'Sort by typed contact number, ascending' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Typed at sign-up/ }))
    expect(order()).toEqual(['u1', 'u2', 'u3'])
  })

  // Catches the panel marking a genuine match "differs": the record's full_name is "Last, First M. Suffix", so a typed name built from
  // first + last only never equals it when the person has a middle name or suffix.
  it('hands the panel the typed name in the record\'s canonical form, with middle initial and suffix', () => {
    const r = submitted(1)
    const row: Row = { ...r, displayFirst: 'Juan', displayLast: 'Dela Cruz', profile: { ...r.profile, middle_name: 'Alonzo', suffix: 'Jr' } as Profile }
    const { container } = render(unlinkedUi([row], { g1: { id: 'e1', full_name: 'Dela Cruz, Juan A. Jr.' } }))
    expect((container.querySelector('tr[data-account-row="u1"]') as HTMLElement).textContent).toContain('typed:Dela Cruz, Juan A. Jr.')
  })

  // Catches (#2727): a typed guard code like "constructor" / "__proto__" hitting Object.prototype on the plain match map, showing a bogus
  // "possible match" (a suggested link with empty details) for a code no employee has.
  it('a guard code that names an Object.prototype member is not a possible match', () => {
    for (const code of ['constructor', '__proto__', 'toString']) {
      const r = submitted(1)
      const { container, unmount } = render(unlinkedUi([{ ...r, displayGuardCode: code }], {}))
      expect(container.querySelector('table')?.textContent).toContain('No employee with this code')
      unmount()
    }
  })
})

describe('UsersSection repeat jump to the same account', () => {
  // Failure caught: a second tap on the same search result does nothing after the admin paged away.
  it('returns to the row\'s page when the same hash is asked for again', async () => {
    window.location.hash = '#linked-accounts/u12'
    render(ui(makeRows()))
    fireEvent.click(screen.getByRole('button', { name: /prev/i }))
    expect(document.querySelectorAll('[data-account-row="u12"]').length).toBe(0)
    await act(async () => { window.dispatchEvent(new HashChangeEvent('hashchange')) })
    expect(document.querySelectorAll('[data-account-row="u12"]').length).toBeGreaterThan(0)
  })
})

describe('UsersSection failed match lookup', () => {
  // A failed possible-match read used to look identical to "nobody has this code": the admin would stop looking for the employee.
  it('shows "Matches unavailable" with Retry, not "No employee with this code", when the lookup failed', () => {
    window.location.hash = ''
    render(<UsersSection title="Unlinked accounts" rows={[mkRow(1)]} empty="none" isSuperAdmin claimedGroup matchByGuardCode={{}} matchesUnavailable now={Date.parse('2026-02-01T00:00:00Z')} />)
    expect(screen.getAllByText(/Matches unavailable/).length).toBeGreaterThan(0)
    expect(screen.getAllByRole('button', { name: 'Retry' }).length).toBeGreaterThan(0)
    expect(screen.queryByText('No employee with this code')).toBeNull()
  })
})

describe('Pending profile: Guard name sort', () => {
  // Failure caught (#3351 R1-B10): the Guard name column shows the account's own name for a Pending row, but the sort read only the typed (empty)
  // names, so every row compared equal and the header click left the original order.
  it('orders Pending rows by the name the column shows, both directions', () => {
    const pendingRow = (id: string, name: string): Row => ({
      ...mkRow(1), profile: { id, email: `${id}@example.com`, roles: ['guard'], created_at: '2026-01-01T00:00:00Z', status: 'pending', full_name: name, profile_form_submitted_at: null } as unknown as Profile,
      displayLast: '', displayFirst: '', displayGuardCode: null,
    })
    render(<UsersSection title="Pending profile" anchorId="pending-profile" rows={[pendingRow('p1', 'Zed Zulu'), pendingRow('p2', 'Amy Alba'), pendingRow('p3', 'Mia Mora')]} empty="none" isSuperAdmin now={Date.parse('2026-02-01T00:00:00Z')} />)
    const order = () => Array.from(document.body.textContent?.matchAll(/Zed Zulu|Amy Alba|Mia Mora/g) ?? []).map((m) => m[0])
    expect(order().slice(0, 3)).toEqual(['Amy Alba', 'Mia Mora', 'Zed Zulu'])
    fireEvent.click(screen.getByRole('button', { name: /Guard name/ }))
    expect(order().slice(0, 3)).toEqual(['Zed Zulu', 'Mia Mora', 'Amy Alba'])
  })
})


describe('Unlinked office-staff name hint', () => {
  const officeRow = (): Row => ({
    ...mkRow(1),
    profile: { ...mkRow(1).profile, office_staff_claim: true, profile_form_submitted_at: '2026-01-02T00:00:00Z' } as unknown as Profile,
    displayGuardCode: null,
  })
  const unlinked = (props: Partial<React.ComponentProps<typeof UsersSection>>) => render(
    <UsersSection title="Unlinked accounts" anchorId="unlinked-accounts" rows={[officeRow()]} empty="none" isSuperAdmin claimedGroup now={Date.parse('2026-02-01T00:00:00Z')} {...props} />,
  )
  const match = { id: 'e1', full_name: 'Dela Cruz, Juan', guard_code: '19523', status: 'active', detachment_name: null }

  // Failure caught: a guard who ticked "head office" by mistake shows only "Office staff — no guard code" although the typed name is one roster employee.
  // Also: the hint must never offer Link (nothing may be linked or granted from a name guess).
  it('shows the name-match hint with no Link button', () => {
    unlinked({ matchByName: { u1: match } })
    expect(document.body.textContent).toContain('Office staff? Name matches guard 19523')
    expect(document.body.textContent).toContain('Dela Cruz, Juan')
    expect(screen.queryByRole('button', { name: /^Link$/ })).toBeNull()
    expect(document.body.textContent).not.toContain('match:')
  })

  // Failure caught: a hint for a guard who already has a login (or has left) reading like a plain linkable match, so the admin trusts it as a free record.
  it('says when the matched employee already has a login or has left', () => {
    unlinked({ matchByName: { u1: { ...match, status: 'resigned', linked_login_count: 1 } } })
    expect(document.body.textContent).toContain('Office staff? Name matches guard 19523 (Resigned · already has a login)')
  })

  // Failure caught: the hint replacing the office text when the name matched nobody.
  it('keeps the plain office text without a match', () => {
    unlinked({ matchByName: {} })
    expect(document.body.textContent).toContain('Office staff — no guard code')
    expect(document.body.textContent).not.toContain('Name matches')
  })

  // Failure caught: a failed name read looking like "no match".
  it('says the name check is unavailable when the lookup failed', () => {
    unlinked({ matchByName: {}, nameMatchesUnavailable: true, rows: [{ ...officeRow(), displayFirst: 'Juan', displayLast: 'Dela Cruz' }] })
    expect(document.body.textContent).toContain('Name check unavailable')
  })
})

// The Active accounts panel is read only for ?tab=active.
describe('the Active tab is read on demand', () => {
  const tabs = (activeLoaded: boolean) => (
    <UsersTabs
      pendingLabel="Pending access" pendingCount={0} pendingCaption="" pendingSections={[]} pendingPanel={null}
      activeLabel="Active accounts" activeCount={3} activeCaption="" activeSections={[]} activePanel={null} activeLoaded={activeLoaded}
      anchorTab={{ 'unlinked-accounts': 'pending', 'linked-accounts': 'active', 'multiple-logins': 'active' }}
    />
  )
  beforeEach(() => { router.replace.mockClear() })
  afterEach(() => { window.history.replaceState(null, '', '/') })

  // Failure caught: a bookmarked or in-app '#multiple-logins' link (the server never sees a hash) landing on "Pending access", or on an empty tab.
  it.each(['#multiple-logins', '#linked-accounts/u1'])('an old %s link navigates to ?tab=active keeping the hash', (hash) => {
    window.location.hash = hash
    render(tabs(false))
    expect(router.replace).toHaveBeenCalledTimes(1)
    expect(router.replace).toHaveBeenCalledWith(`/?tab=active${hash}`, { scroll: false })
    expect(screen.getByRole('status').textContent).toBe('Loading active accounts…')
  })

  // Failure caught: a shallow URL write on a tab switch. Next drops a repaint still on its way, so someone just linked stays missing.
  it('leaving the Active tab navigates and drops that tab\'s hash', () => {
    window.history.replaceState(null, '', '/?tab=active#linked-accounts/u1')
    render(tabs(true))
    expect(router.replace).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('tab', { name: /Pending access/ }))
    expect(router.replace).toHaveBeenCalledTimes(1)
    expect(router.replace).toHaveBeenCalledWith('/', { scroll: false })
  })

  // Failure caught: a search result for a linked account leading to the tab that does not hold it.
  it('a search result on the Active tab carries tab=active, a waiting one does not', () => {
    window.location.hash = ''
    render(<GlobalUserSearch records={[
      { profileId: 'u1', email: 'synthetic1@example.com', guardCode: null, name: '', bucket: 'Linked' },
      { profileId: 'u2', email: 'synthetic2@example.com', guardCode: null, name: '', bucket: 'Unlinked' },
    ]} />)
    fireEvent.change(screen.getByLabelText('Search all users'), { target: { value: 'synthetic' } })
    expect(screen.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['?tab=active#linked-accounts/u1', '#unlinked-accounts/u2'])
  })
})
