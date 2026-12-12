import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { makeDocSelection } from '@/lib/doc201/doc-selection'
import { storedViewForSelection } from '@/lib/doc201/doc-filter-views'
import { DOC201_DOC_KEYS, DOC201_GRID_KEYS, DOC201_MEDICAL_KEYS } from '@/lib/doc201/expiry'
import { missingControlAvailability } from '@/lib/doc201/missing-selection'
import MissingDocsPanel from './MissingDocsPanel'

// The Missing tab's Documents filter: untick-to-exclude, the counts / ranking / downloads all follow the same selection.
const BASE = '/dashboard/admin/deployment/expiring-files'
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const spy = vi.hoisted(() => ({
  csv: [] as Array<{ label: string; filename: string; rows: Array<Record<string, unknown>>; columns: Array<{ label: string }> }>,
  packs: [] as Array<{ href: string; label: string }>,
  search: '',
}))
vi.mock('@/components/dashboard/ListExportMenu', () => ({
  ListExportMenu: (p: { label: string; csv: { filename: string; rows: Array<Record<string, unknown>>; columns: Array<{ label: string }> } }) => {
    spy.csv.push({ label: p.label, ...p.csv })
    return null
  },
}))
vi.mock('../ChasePackButton', () => ({
  default: (p: { href: string; label: string }) => { spy.packs.push(p); return <button type="button">{p.label}</button> },
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard/admin/deployment/expiring-files',
  useSearchParams: () => new URLSearchParams(spy.search),
}))

const TYPE_KEYS = { t_lesc: 'security_license', t_nbi: 'nbi_clearance', t_drug: 'drug_test' }
const LABELS = { t_lesc: 'Security License (LESC)', t_nbi: 'NBI Clearance', t_drug: 'Drug Test' }
const SUMMARY = [
  { typeId: 't_lesc', label: 'Security License (LESC)', applicable: 10, missing: 2 },
  { typeId: 't_nbi', label: 'NBI Clearance', applicable: 10, missing: 3 },
  { typeId: 't_drug', label: 'Drug Test', applicable: 10, missing: 5 },
]
const BY_DET = [
  { detachmentId: ID(1), detachmentName: 'Alpha', guards: 5, missing: 8, perType: { t_lesc: 1, t_nbi: 2, t_drug: 5 } },
  { detachmentId: ID(2), detachmentName: 'Bravo', guards: 3, missing: 2, perType: { t_drug: 2 } },
] as never

function mount() {
  return render(<MissingDocsPanel summary={SUMMARY} byDetachment={BY_DET} typeLabels={LABELS} typeKeys={TYPE_KEYS} />)
}
const lastCsv = (label: string) => spy.csv.filter((c) => c.label === label).at(-1)!
const untick = (name: string) => {
  fireEvent.click(screen.getByRole('button', { name: /Documents:/ }))
  fireEvent.click(screen.getByRole('checkbox', { name }))
}

beforeEach(() => { spy.csv.length = 0; spy.packs.length = 0; spy.search = ''; localStorage.clear() })
afterEach(() => { vi.restoreAllMocks() })

describe('Missing tab Documents filter', () => {
  it('offers only documents that are required types here (grid order; no Other row when nothing is outside the grid)', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: /Documents:/ }))
    const group = screen.getByRole('group', { name: 'Documents to include' })
    const names = within(group).getAllByRole('checkbox').map((c) => c.parentElement?.textContent)
    expect(names).toEqual(['Drug Test', 'NBI', 'LESC'])
    expect(within(group).queryByText('Other 201 documents')).toBeNull()
  })

  it('unticking a document drops its coverage row, recounts the detachments and re-labels the CSVs', () => {
    mount()
    expect(screen.getByText('Drug Test', { selector: 'td' })).toBeTruthy()
    untick('Drug Test')
    expect(screen.queryByText('Drug Test', { selector: 'td' })).toBeNull()
    expect(screen.getByText('NBI Clearance', { selector: 'td' })).toBeTruthy()
    // Alpha: 8 -> 3 (LESC 1 + NBI 2); Bravo only lacked Drug Test -> hidden, with a note.
    expect(screen.getByRole('link', { name: 'Alpha' })).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'Bravo' })).toBeNull()
    expect(screen.getByText(/1 detachment with no missing selected documents hidden/)).toBeTruthy()
    const row = screen.getByRole('link', { name: 'Alpha' }).closest('tr')!
    expect(within(row).getByText('3')).toBeTruthy()
    expect(within(row).queryByText(/Drug Test/)).toBeNull()

    const byType = lastCsv('Required-document coverage')
    expect(byType.rows.map((r) => r.label)).toEqual(['Security License (LESC)', 'NBI Clearance'])
    expect(byType.filename).toBe('missing-docs-by-type-filtered')
    const byDet = lastCsv('Missing docs by detachment')
    expect(byDet.filename).toBe('missing-docs-by-detachment-filtered')
    expect(byDet.rows).toHaveLength(1)
    expect(byDet.rows[0]).toMatchObject({ detachment: 'Alpha', missing: 3 })
    expect(byDet.columns.map((c) => c.label)).not.toContain('Drug Test')
  })

  it('carries ?types= into the per-row menu, the all-detachments packs and the ticked-rows bar', async () => {
    mount()
    untick('Drug Test')
    const allPdf = spy.packs.filter((p) => p.label === 'Print pack (all detachments)').at(-1)!
    expect(allPdf.href).toMatch(new RegExp(`^${BASE}/print-pack/pdf\\?types=[a-z_,]+,other$`))
    expect(allPdf.href).not.toContain('drug_test')
    const allXlsx = spy.packs.filter((p) => p.label === 'Excel pack (all detachments)').at(-1)!
    expect(allXlsx.href).toMatch(new RegExp(`^${BASE}/print-pack/xlsx\\?types=`))
    expect(allXlsx.href).not.toContain('drug_test')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Alpha' }))
    const barPdf = spy.packs.filter((p) => p.label === 'PDF — page per store').at(-1)!
    expect(barPdf.href).toContain(`det=${ID(1)}`)
    expect(barPdf.href).toContain('types=')
    expect(barPdf.href).not.toContain('drug_test')
    await userEvent.setup().click(screen.getByRole('button', { name: 'Download the chase list for Alpha' }))
    expect(await screen.findByRole('menuitem', { name: 'Excel' })).toHaveAttribute('href', expect.stringMatching(new RegExp(`/detachment/${ID(1)}/xlsx\\?types=.*lesc`)))
    expect(screen.getByRole('menuitem', { name: 'Excel' }).getAttribute('href')).not.toContain('drug_test')
  })

  it('with no selection the downloads carry no ?types= and nothing is hidden', () => {
    mount()
    expect(spy.packs.find((p) => p.label === 'Print pack (all detachments)')?.href).toBe(`${BASE}/print-pack/pdf`)
    expect(lastCsv('Missing docs by detachment').filename).toBe('missing-docs-by-detachment')
    expect(screen.getByRole('link', { name: 'Bravo' })).toBeTruthy()
    expect(screen.queryByText(/hidden/)).toBeNull()
  })

  it('a pasted ?types= link opens narrowed', () => {
    spy.search = 'types=lesc'
    mount()
    expect(screen.queryByText('NBI Clearance', { selector: 'td' })).toBeNull()
    expect(screen.getByText('Security License (LESC)', { selector: 'td' })).toBeTruthy()
    expect(screen.getByText(/Documents:/).textContent).toContain('1 of 3')
    // Neither detachment lacks LESC except Alpha (1).
    expect(screen.getByRole('link', { name: 'Alpha' })).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'Bravo' })).toBeNull()
  })

  it('says so when the selection leaves no detachment', () => {
    spy.search = 'types=lesc'
    render(<MissingDocsPanel summary={SUMMARY} byDetachment={[BY_DET[1]] as never} typeLabels={LABELS} typeKeys={TYPE_KEYS} />)
    expect(screen.getByText('No detachment is missing any of the selected documents.')).toBeTruthy()
  })

  // A selection remembered from the Overview can name documents this tab hides (grid documents that are not required types).
  describe('remembered selection that touches hidden documents', () => {
    const { hideKeys } = missingControlAvailability(Object.values(TYPE_KEYS))
    const remember = (keys: readonly (typeof DOC201_GRID_KEYS)[number][], other: boolean) =>
      localStorage.setItem('ef-ranked-type-view', storedViewForSelection(makeDocSelection(keys, other)))

    it('a hidden document unticked on the Overview still reads All documents, is not "filtered", and adds no ?types= to downloads', () => {
      expect(hideKeys.length).toBeGreaterThan(0)
      remember(DOC201_GRID_KEYS.filter((k) => k !== hideKeys[0]), true)
      mount()
      expect(screen.getByText(/Documents:/).textContent).toContain('All documents')
      expect(screen.queryByText(/cover the selected documents only/)).toBeNull()
      expect(lastCsv('Required-document coverage').filename).toBe('missing-docs-by-type')
      expect(lastCsv('Missing docs by detachment').filename).toBe('missing-docs-by-detachment')
      expect(spy.packs.length).toBeGreaterThan(0)
      for (const p of spy.packs) expect(p.href).not.toContain('types=')
      expect(screen.getByRole('link', { name: 'Bravo' })).toBeTruthy()
    })

    it('a selection holding only hidden documents falls back to every offered document (table not empty)', () => {
      remember([hideKeys[0]], false)
      mount()
      expect(screen.getByText(/Documents:/).textContent).toContain('All documents')
      expect(screen.getByText('Drug Test', { selector: 'td' })).toBeTruthy()
      expect(screen.getByRole('link', { name: 'Alpha' })).toBeTruthy()
      expect(screen.queryByText(/No detachment is missing any/)).toBeNull()
      expect(lastCsv('Missing docs by detachment').filename).toBe('missing-docs-by-detachment')
    })
  })

  // A narrowed selection (a remembered preset chip or a pasted link) must reach the downloads, the URL and the remembered choice exactly as it
  // is - the tab never adds documents the user did not pick.
  describe('a narrowed selection is never widened', () => {
    // Every grid document is a required type here (the seeded catalogue), so no row is hidden and no required type sits outside the grid.
    const FULL_KEYS: Record<string, string> = Object.fromEntries([...DOC201_DOC_KEYS, 'security_license'].map((k) => [`t_${k}`, k]))
    const FULL_LABELS: Record<string, string> = Object.fromEntries(Object.keys(FULL_KEYS).map((id) => [id, id]))
    const FULL_SUMMARY = Object.keys(FULL_KEYS).map((typeId) => ({ typeId, label: typeId, applicable: 10, missing: 2 }))
    const FULL_BY_DET = [
      { detachmentId: ID(1), detachmentName: 'Alpha', guards: 5, missing: 4, perType: { t_medical_cert: 2, t_chest_xray: 1, t_security_license: 1 } },
    ] as never
    const mountFull = () => render(<MissingDocsPanel summary={FULL_SUMMARY} byDetachment={FULL_BY_DET} typeLabels={FULL_LABELS} typeKeys={FULL_KEYS} />)
    const hrefs = async () => {
      const out: Record<string, string> = {}
      out.allPdf = spy.packs.filter((p) => p.label === 'Print pack (all detachments)').at(-1)!.href
      out.allXlsx = spy.packs.filter((p) => p.label === 'Excel pack (all detachments)').at(-1)!.href
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select Alpha' }))
      out.bar = spy.packs.filter((p) => p.label === 'PDF — page per store').at(-1)!.href
      await userEvent.setup().click(screen.getByRole('button', { name: 'Download the chase list for Alpha' }))
      out.row = (await screen.findByRole('menuitem', { name: 'Excel' })).getAttribute('href')!
      return out
    }

    it('a remembered Medical selection keeps exactly ?types=medical_cert,chest_xray on every download, and the -medical suffix', async () => {
      localStorage.setItem('ef-ranked-type-view', storedViewForSelection(makeDocSelection(DOC201_MEDICAL_KEYS, false)))
      const replace = vi.spyOn(window.history, 'replaceState')
      mountFull()
      const h = await hrefs()
      expect(h.allPdf).toBe(`${BASE}/print-pack/pdf?types=medical_cert,chest_xray`)
      expect(h.allXlsx).toBe(`${BASE}/print-pack/xlsx?types=medical_cert,chest_xray`)
      expect(h.bar).toMatch(/types=medical_cert,chest_xray(&|$)/)
      expect(h.row).toMatch(/\?types=medical_cert,chest_xray$/)
      for (const href of Object.values(h)) expect(href).not.toContain('other')
      expect(lastCsv('Required-document coverage').filename).toBe('missing-docs-by-type-medical')
      expect(lastCsv('Missing docs by detachment').filename).toBe('missing-docs-by-detachment-medical')
      // The URL mirror writes the preset's own value, never a widened one.
      for (const call of replace.mock.calls) expect(String(call[2])).not.toContain('other')
    })

    it('a remembered Clinic chip is the two medical documents and no Other on the downloads', () => {
      localStorage.setItem('ef-ranked-type-view', 'clinic')
      mountFull()
      const pdf = spy.packs.filter((p) => p.label === 'Print pack (all detachments)').at(-1)!.href
      expect(pdf).toBe(`${BASE}/print-pack/pdf?types=medical_cert,chest_xray`)
    })

    it('a pasted ?types=lesc keeps ?types=lesc on the downloads and does not rewrite the URL', () => {
      spy.search = 'types=lesc'
      const replace = vi.spyOn(window.history, 'replaceState')
      mount()
      expect(spy.packs.filter((p) => p.label === 'Print pack (all detachments)').at(-1)!.href).toBe(`${BASE}/print-pack/pdf?types=lesc`)
      expect(spy.packs.filter((p) => p.label === 'Excel pack (all detachments)').at(-1)!.href).toBe(`${BASE}/print-pack/xlsx?types=lesc`)
      expect(replace).not.toHaveBeenCalled()
    })

    it('a pasted ?types=medical_cert,chest_xray is not rewritten to add ,other', () => {
      spy.search = 'types=medical_cert,chest_xray'
      const replace = vi.spyOn(window.history, 'replaceState')
      mountFull()
      expect(replace).not.toHaveBeenCalled()
      expect(spy.packs.filter((p) => p.label === 'Print pack (all detachments)').at(-1)!.href).toBe(`${BASE}/print-pack/pdf?types=medical_cert,chest_xray`)
    })

    it('the first toggle stores the user\'s own choice under the shared key, with no hidden key or Other added', () => {
      spy.search = 'types=lesc,nbi_clearance'
      mount()
      untick('NBI')
      expect(localStorage.getItem('ef-ranked-type-view')).toBe('lesc')
    })
  })
})
