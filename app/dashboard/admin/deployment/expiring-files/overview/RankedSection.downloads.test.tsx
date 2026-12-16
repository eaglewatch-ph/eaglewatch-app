import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import RankedSection from './RankedSection'
import type { RankedDetachmentRow } from './queries'

const BASE = '/dashboard/admin/deployment/expiring-files'
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

// Capture every ChasePackButton so the hrefs the table builds can be asserted without a fetch.
const packs = vi.hoisted(() => ({ list: [] as Array<{ href: string; label: string; kind?: string; disabled?: boolean }> }))
vi.mock('../ChasePackButton', () => ({
  default: (p: { href: string; label: string; kind?: string; disabled?: boolean }) => {
    packs.list.push(p)
    return <button type="button" disabled={p.disabled} data-href={p.href} data-kind={p.kind ?? 'pdf'}>{p.label}</button>
  },
}))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))

const nav = vi.hoisted(() => ({ search: '' }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard/admin/deployment/expiring-files',
  useSearchParams: () => new URLSearchParams(nav.search),
}))

// Three detachments with distinct profiles. Alpha: lots of everything. Bravo: only Drug Test. Charlie: NBI + APE.
const ROWS: RankedDetachmentRow[] = [
  { detachmentId: ID(1), detachmentName: 'Alpha', expiredDocs: 30, guardsAffected: 9, worstDaysOverdue: 40,
    perType: { lesc: 1, nbi_clearance: 2, police_clearance: 3, barangay_clearance: 4, medical_cert: 5, chest_xray: 6, neuro_psych: 7, drug_test: 2 } },
  { detachmentId: ID(2), detachmentName: 'Bravo', expiredDocs: 12, guardsAffected: 12, worstDaysOverdue: 15, perType: { drug_test: 12 } },
  { detachmentId: ID(3), detachmentName: 'Charlie', expiredDocs: 9, guardsAffected: 6, worstDaysOverdue: 99, perType: { nbi_clearance: 5, medical_cert: 4 } },
]

function renderIt(onSelect = vi.fn(), rows = ROWS) {
  render(<RankedSection rows={rows} selectedId={null} onSelect={onSelect} typeIdByKey={{}} />)
  return onSelect
}
const bodyRowNames = () => within(screen.getByRole('table')).getAllByRole('row')
  .map((r) => within(r).queryAllByRole('cell')[2]?.textContent?.trim())
  .filter((t): t is string => !!t && ['Alpha', 'Bravo', 'Charlie'].includes(t))
const lastPack = (label: string) => packs.list.filter((p) => p.label === label).at(-1)!
// The Paper / Sites selects and the three all-detachments packs live inside the toolbar's Downloads menu (a popover): open it first.
const openDownloads = () => fireEvent.click(screen.getByRole('button', { name: 'Downloads' }))

beforeEach(() => { localStorage.clear(); packs.list.length = 0; nav.search = ''; window.history.replaceState(null, '', '/') })

describe('per-row Download menu', () => {
  it('opens a PDF / Excel menu with the table selection and paper, and never toggles the drill', async () => {
    const user = userEvent.setup()
    const onSelect = renderIt()
    const trigger = screen.getAllByRole('button', { name: 'Download the chase list for Bravo' })[0]
    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const pdf = await screen.findByRole('menuitem', { name: 'PDF' })
    const xlsx = screen.getByRole('menuitem', { name: 'Excel' })
    expect(pdf).toHaveAttribute('href', `${BASE}/detachment/${ID(2)}/pdf`)
    expect(xlsx).toHaveAttribute('href', `${BASE}/detachment/${ID(2)}/xlsx`)
    // Clicking an item (React bubbles it out of the portal to the row) must not open the drill either.
    pdf.addEventListener('click', (e) => e.preventDefault())
    await user.click(pdf)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('carries the document selection and the Paper select into the links', async () => {
    const user = userEvent.setup()
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Clinic docs' }))
    openDownloads()
    fireEvent.change(screen.getByRole('combobox', { name: /paper/i }), { target: { value: 'LEGAL' } })
    await user.click(screen.getAllByRole('button', { name: 'Download the chase list for Charlie' })[0])
    expect(await screen.findByRole('menuitem', { name: 'PDF' })).toHaveAttribute(
      'href', `${BASE}/detachment/${ID(3)}/pdf?types=medical_cert,chest_xray&paper=legal`)
    // The workbook has no paper size.
    expect(screen.getByRole('menuitem', { name: 'Excel' })).toHaveAttribute(
      'href', `${BASE}/detachment/${ID(3)}/xlsx?types=medical_cert,chest_xray`)
  })

  it('Escape closes the menu and returns focus to the trigger', async () => {
    const user = userEvent.setup()
    renderIt()
    const trigger = screen.getAllByRole('button', { name: 'Download the chase list for Alpha' })[0]
    await user.click(trigger)
    await screen.findByRole('menuitem', { name: 'PDF' })
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menuitem', { name: 'PDF' })).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it('a row click still toggles the drill (the controls above are the exceptions)', () => {
    const onSelect = renderIt()
    fireEvent.click(within(screen.getByRole('table')).getByText('Bravo'))
    expect(onSelect).toHaveBeenCalledWith(ID(2))
  })
})

describe('toolbar Downloads menu', () => {
  it('folds the three packs and the Paper / Sites selects into one popover; Escape closes it and returns focus; the two links stay outside', async () => {
    const user = userEvent.setup()
    renderIt()
    const trigger = screen.getByRole('button', { name: 'Downloads' })
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    // Closed: nothing of it is in the page, and the links are always there.
    expect(screen.queryByRole('combobox', { name: 'Sites' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Medical only' })).toBeNull()
    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const menu = await screen.findByRole('dialog', { name: 'Download chase packs' })
    expect(within(menu).getByRole('combobox', { name: /paper/i })).toBeInTheDocument()
    expect(within(menu).getByRole('combobox', { name: 'Sites' })).toBeInTheDocument()
    for (const label of ['Print pack (all detachments)', 'Excel pack (all detachments)', 'Medical only']) {
      expect(within(menu).getByRole('button', { name: label })).toBeInTheDocument()
    }
    expect(within(menu).queryByRole('link', { name: /Hard copies to bring/ })).toBeNull()
    expect(within(menu).queryByRole('link', { name: 'Backlog targets' })).toBeNull()
    expect(screen.getByRole('link', { name: /Hard copies to bring/ })).toHaveAttribute('href', `${BASE}/bring-originals/pdf`)
    expect(screen.getByRole('link', { name: 'Backlog targets' })).toHaveAttribute('href', `${BASE}/targets`)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Download chase packs' })).toBeNull()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveFocus()
  })

  it('keeps the chosen Paper and Sites after the menu closes and reopens', async () => {
    const user = userEvent.setup()
    renderIt()
    await user.click(screen.getByRole('button', { name: 'Downloads' }))
    fireEvent.change(await screen.findByRole('combobox', { name: 'Sites' }), { target: { value: '5' } })
    fireEvent.change(screen.getByRole('combobox', { name: /paper/i }), { target: { value: 'LEGAL' } })
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: 'Downloads' }))
    expect(await screen.findByRole('combobox', { name: 'Sites' })).toHaveValue('5')
    expect(screen.getByRole('combobox', { name: /paper/i })).toHaveValue('LEGAL')
    expect(lastPack('Print pack (all detachments)').href).toBe(`${BASE}/print-pack/pdf?paper=legal&minGuards=5`)
  })

  it('shows the chosen paper size outside the menu (it also shapes each row and selection PDF)', async () => {
    const user = userEvent.setup()
    renderIt()
    expect(screen.getByTestId('downloads-paper')).toHaveTextContent('Paper: Letter')
    await user.click(screen.getByRole('button', { name: 'Downloads' }))
    fireEvent.change(await screen.findByRole('combobox', { name: /paper/i }), { target: { value: 'LEGAL' } })
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Download chase packs' })).toBeNull()
    expect(screen.getByTestId('downloads-paper')).toHaveTextContent('Paper: Long bond')
  })
})

describe('multi-select', () => {
  const rowBox = (name: string) => within(screen.getByRole('table')).getByRole('checkbox', { name: `Select ${name}` })
  const headerBox = () => within(screen.getByRole('table')).getByRole('checkbox', { name: /Select all 3 detachments/ })

  it('shows no action bar until a row is ticked; ticking never toggles the drill', () => {
    const onSelect = renderIt()
    expect(screen.queryByRole('region', { name: 'Selected detachments' })).toBeNull()
    fireEvent.click(rowBox('Bravo'))
    fireEvent.click(rowBox('Charlie'))
    expect(onSelect).not.toHaveBeenCalled()
    const bar = screen.getByRole('region', { name: 'Selected detachments' })
    expect(within(bar).getByRole('status')).toHaveTextContent('2 selected')
    expect(headerBox()).toHaveProperty('indeterminate', true)
  })

  it('bar links: print pack restricted to the ticked detachments, with types and paper (PDF), types only (Excel)', () => {
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'NBI, Police, Barangay' }))
    fireEvent.click(rowBox('Alpha'))
    fireEvent.click(rowBox('Charlie'))
    // Table order (guards: Charlie's exact 5 above Alpha's unknown dash), not tick order.
    expect(lastPack('PDF — page per store').href).toBe(`${BASE}/print-pack/pdf?types=nbi_clearance,barangay_clearance,police_clearance&det=${ID(3)},${ID(1)}`)
    expect(lastPack('Excel')).toMatchObject({
      kind: 'xlsx', href: `${BASE}/print-pack/xlsx?types=nbi_clearance,barangay_clearance,police_clearance&det=${ID(3)},${ID(1)}`,
    })
    openDownloads()
    fireEvent.change(screen.getByRole('combobox', { name: /paper/i }), { target: { value: 'LEGAL' } })
    expect(lastPack('PDF — page per store').href).toContain('&paper=legal&det=')
    expect(lastPack('Excel').href).not.toContain('paper')
  })

  it('select all ticks every row on the page (here: all of them); a second click, or Clear, empties it', () => {
    renderIt()
    fireEvent.click(headerBox())
    const bar = () => screen.getByRole('region', { name: 'Selected detachments' })
    expect(within(bar()).getByRole('status')).toHaveTextContent('3 selected')
    expect(lastPack('PDF — page per store').href).toBe(`${BASE}/print-pack/pdf?det=${ID(2)},${ID(1)},${ID(3)}`)
    fireEvent.click(headerBox())
    expect(screen.queryByRole('region', { name: 'Selected detachments' })).toBeNull()
    fireEvent.click(headerBox())
    fireEvent.click(within(bar()).getByRole('button', { name: 'Clear' }))
    expect(screen.queryByRole('region', { name: 'Selected detachments' })).toBeNull()
    expect(rowBox('Alpha')).not.toBeChecked()
  })

  it('select all follows the filters: under Neuro only Alpha is shown, so only Alpha is ticked; ticks of hidden rows are dropped', () => {
    renderIt()
    fireEvent.click(rowBox('Bravo'))
    fireEvent.click(screen.getByRole('button', { name: 'Neuro' }))                   // Bravo (drug test only) disappears
    expect(screen.queryByRole('region', { name: 'Selected detachments' })).toBeNull()
    fireEvent.click(within(screen.getByRole('table')).getByRole('checkbox', { name: /Select all 1 detachments/ }))
    expect(screen.getByRole('region', { name: 'Selected detachments' })).toHaveTextContent('1 selected')
    expect(lastPack('PDF — page per store').href).toBe(`${BASE}/print-pack/pdf?types=neuro_psych&det=${ID(1)}`)
    fireEvent.click(screen.getByRole('button', { name: 'All docs' }))
    expect(screen.getByRole('region', { name: 'Selected detachments' })).toHaveTextContent('1 selected')   // Bravo's old tick did not come back
  })

  it('the Sites select does not touch the selection and is not sent with it; it does scope the all-detachments pack', () => {
    renderIt()
    fireEvent.click(rowBox('Alpha'))
    openDownloads()
    fireEvent.change(screen.getByRole('combobox', { name: 'Sites' }), { target: { value: '5' } })
    expect(lastPack('PDF — page per store').href).toBe(`${BASE}/print-pack/pdf?det=${ID(1)}`)
    expect(lastPack('Print pack (all detachments)').href).toBe(`${BASE}/print-pack/pdf?minGuards=5`)
    expect(lastPack('Excel pack (all detachments)')).toMatchObject({ kind: 'xlsx', href: `${BASE}/print-pack/xlsx?minGuards=5` })
  })

  it('more than the cap ticked disables all three downloads with the reason', () => {
    const many: RankedDetachmentRow[] = Array.from({ length: 301 }, (_, i) => ({
      detachmentId: ID(i + 1), detachmentName: `Site ${i + 1}`, expiredDocs: 1, guardsAffected: 1, worstDaysOverdue: 1, perType: { lesc: 1 },
    }))
    render(<RankedSection rows={many} selectedId={null} onSelect={() => {}} typeIdByKey={{}} />)
    // The header box ticks the page being shown: show them all on one page first.
    fireEvent.change(screen.getByRole('combobox', { name: /per page/i }), { target: { value: '100000' } })
    fireEvent.click(within(screen.getByRole('table')).getByRole('checkbox', { name: /Select all 301 detachments/ }))
    expect(lastPack('PDF — one list').disabled).toBe(true)
    expect(lastPack('PDF — page per store').disabled).toBe(true)
    expect(lastPack('Excel').disabled).toBe(true)
  }, 30000)
})

describe('Documents dropdown + presets', () => {
  const headers = () => within(screen.getByRole('table')).getAllByRole('columnheader').map((h) => h.textContent?.trim())
  const untick = async (user: ReturnType<typeof userEvent.setup>, names: string[]) => {
    await user.click(screen.getByRole('button', { name: /^Documents:/ }))
    for (const n of names) await user.click(screen.getByRole('checkbox', { name: n }))
  }

  it('unticking documents hides their columns, recomputes the guard figures and re-ranks', async () => {
    const user = userEvent.setup()
    renderIt()
    expect(bodyRowNames()).toEqual(['Bravo', 'Alpha', 'Charlie'])                      // guards 12, 9, 6
    await untick(user, ['Drug Test', 'Neuro-Psych', 'APE'])
    for (const l of ['Drug Test', 'Neuro-Psych', 'APE']) expect(headers()).not.toContain(l)
    for (const l of ['LESC', 'NBI', 'Police', 'Barangay', 'Chest PA']) expect(headers()).toContain(l)
    // Charlie has only NBI left (5 guards, exact); Alpha's mix of five documents can't be recounted (a dash sorts last); Bravo has only Drug Test -> hidden.
    expect(bodyRowNames()).toEqual(['Charlie', 'Alpha'])
    const cells = (name: string) => within(screen.getByRole('row', { name: new RegExp(name) })).getAllByRole('cell').map((c) => c.textContent)
    expect(cells('Alpha')).toEqual(expect.arrayContaining(['1', '2', '3', '4', '6']))   // the five per-type counts
    expect(cells('Charlie')).toContain('5')
    expect(screen.getByText('1 detachment with no expired selected documents hidden')).toBeInTheDocument()
    // vs target goes with a narrowed selection; no chip is lit for a hand-picked set.
    expect(headers()).not.toContain('vs target')
    const chips = within(screen.getByRole('group', { name: 'Filter detachments by document' })).getAllByRole('button')
    expect(chips.every((c) => c.getAttribute('aria-pressed') === 'false')).toBe(true)
  })

  it('a custom selection re-ranks by the recomputed total', async () => {
    const user = userEvent.setup()
    renderIt()
    // Keep only Drug Test + APE: Bravo 12 guards > Charlie 4 (only APE selected-present, exact) > Alpha (a mix of two, unknown: sorts last).
    await untick(user, ['LESC', 'NBI', 'Police', 'Barangay', 'Chest PA', 'Neuro-Psych'])
    expect(bodyRowNames()).toEqual(['Bravo', 'Charlie', 'Alpha'])
  })

  it('Guards / Worst overdue: exact where derivable, a dash with the hint where not (never a stale all-documents figure)', async () => {
    const user = userEvent.setup()
    renderIt()
    await untick(user, ['LESC', 'NBI', 'Police', 'Barangay', 'Chest PA', 'Neuro-Psych'])      // Drug Test + APE
    const cells = (name: string) => within(screen.getByRole('row', { name: new RegExp(name) })).getAllByRole('cell').map((c) => c.textContent)
    // Bravo holds only Drug Test: covered -> the RPC's 12 guards / 15d are exact.
    // Cells 3-5 are Gds w/ Expired, Gds Expiring (a dash: this RPC has no expiring sets), Worst overdue.
    expect(cells('Bravo').slice(3, 6)).toEqual(['12', '—', '15d'])
    // Alpha holds all eight, two selected -> unknown. Charlie: only APE selected-present -> 4 guards exact, worst unknown.
    expect(cells('Alpha').slice(3, 6)).toEqual(['—', '—', '—'])
    expect(cells('Charlie').slice(3, 6)).toEqual(['4', '—', '—'])
    expect(screen.getAllByLabelText('Exact figure needs the full list: open View').length).toBeGreaterThan(0)
    // The totals row cannot be summed over unknown rows.
    const foot = within(screen.getByRole('table')).getAllByRole('row').at(-1)!
    expect(within(foot).getAllByRole('cell').slice(0, 3).map((c) => c.textContent)).toEqual(['—', '—', '—'])
  })

  it('Guards / Worst overdue are exact for a mixed selection when the RPC returns the selection columns (totals row too)', async () => {
    const user = userEvent.setup()
    const exactRows: RankedDetachmentRow[] = [
      { ...ROWS[0], perTypeWorst: { lesc: 5, nbi_clearance: 6, police_clearance: 7, barangay_clearance: 8, medical_cert: 33, chest_xray: 9, neuro_psych: 10, drug_test: 25 },
        guardSets: { 'drug_test,medical_cert': 2, medical_cert: 3, 'barangay_clearance,chest_xray,lesc,nbi_clearance,neuro_psych,police_clearance': 4 },
        expiringGuardSets: { 'drug_test,medical_cert': 2, chest_xray: 1 } },
      { ...ROWS[1], perTypeWorst: { drug_test: 15 }, guardSets: { drug_test: 12 }, expiringGuardSets: { drug_test: 3 } },
      { ...ROWS[2], perTypeWorst: { nbi_clearance: 99, medical_cert: 20 }, guardSets: { medical_cert: 3, 'medical_cert,nbi_clearance': 1, nbi_clearance: 4 }, expiringGuardSets: {} },
    ]
    renderIt(vi.fn(), exactRows)
    await untick(user, ['LESC', 'NBI', 'Police', 'Barangay', 'Chest PA', 'Neuro-Psych'])      // Drug Test + APE
    const cells = (name: string) => within(screen.getByRole('row', { name: new RegExp(name) })).getAllByRole('cell').map((c) => c.textContent)
    // Alpha: 2 + 5 documents but only 5 distinct guards (two hold both); worst is the longer of the two selected documents.
    // Expiring guards come from the expiring sets the same way: Alpha's two guards holding both + none for chest_xray (not selected).
    expect(cells('Alpha').slice(3, 6)).toEqual(['5', '2', '33d'])
    expect(cells('Bravo').slice(3, 6)).toEqual(['12', '3', '15d'])
    expect(cells('Charlie').slice(3, 6)).toEqual(['4', '0', '20d'])
    expect(screen.queryAllByLabelText('Exact figure needs the full list: open View')).toHaveLength(0)
    const foot = within(screen.getByRole('table')).getAllByRole('row').at(-1)!
    expect(within(foot).getAllByRole('cell').slice(0, 3).map((c) => c.textContent)).toEqual(['21', '5', '33d'])
  })

  it('a chip is a preset of the selection: it sets it, and the dropdown reflects it', async () => {
    const user = userEvent.setup()
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Clinic docs' }))
    expect(screen.getByRole('button', { name: 'Clinic docs' })).toHaveAttribute('aria-pressed', 'true')
    await user.click(screen.getByRole('button', { name: /^Documents:/ }))
    expect(screen.getByRole('checkbox', { name: 'APE' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Chest PA' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Drug Test' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Neuro-Psych' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'NBI' })).not.toBeChecked()
    // Hand-tweaking the preset lights no chip.
    await user.click(screen.getByRole('checkbox', { name: 'APE' }))
    expect(screen.getByRole('button', { name: 'Clinic docs' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('writes the selection to ?types= (shallow) and every download follows it', async () => {
    const user = userEvent.setup()
    renderIt()
    await untick(user, ['Drug Test', 'Neuro-Psych', 'APE'])
    // Unticking from "everything" keeps the non-grid "Bring original" token (it only matters for downloads), in grid order.
    const value = 'nbi_clearance,barangay_clearance,police_clearance,chest_xray,training_sbr,lesc,other'
    expect(new URLSearchParams(window.location.search).get('types')).toBe(value)
    const types = `types=${value}`
    openDownloads()
    expect(lastPack('Print pack (all detachments)').href).toBe(`${BASE}/print-pack/pdf?${types}`)
    expect(lastPack('Excel pack (all detachments)').href).toBe(`${BASE}/print-pack/xlsx?${types}`)
    // The fixed medical pack is its own explicit preset and ignores the selection.
    expect(lastPack('Medical only').href).toBe(`${BASE}/print-pack/pdf?types=medical_cert%2Cchest_xray`)
    // Back to all documents drops the param (the panel is still open from the unticking above).
    await user.click(screen.getByRole('button', { name: 'All' }))
    expect(new URLSearchParams(window.location.search).has('types')).toBe(false)
  })

  it('opens on a pasted ?types= link, which wins over a remembered view', () => {
    nav.search = 'types=drug_test'
    localStorage.setItem('ef-ranked-type-view', 'clearances')
    renderIt()
    expect(screen.getByRole('button', { name: 'Drug test' })).toHaveAttribute('aria-pressed', 'true')
    expect(headers()).toContain('Drug Test')
    expect(headers()).not.toContain('NBI')
  })

  it('keeps old remembered view ids working (they map onto selections)', () => {
    localStorage.setItem('ef-ranked-type-view', 'clearances')
    renderIt()
    expect(screen.getByRole('button', { name: 'NBI, Police, Barangay' })).toHaveAttribute('aria-pressed', 'true')
    expect(headers()).toContain('NBI')
    expect(headers()).not.toContain('LESC')
  })

  it('Reset returns to the selection the page opened with', async () => {
    const user = userEvent.setup()
    nav.search = 'types=drug_test'
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'All docs' }))
    await user.click(screen.getByRole('button', { name: /^Documents:/ }))
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    expect(screen.getByRole('button', { name: 'Drug test' })).toHaveAttribute('aria-pressed', 'true')
  })
})
