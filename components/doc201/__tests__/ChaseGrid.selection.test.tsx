import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { chaseFixtureRows } from '@/lib/doc201/__tests__/chase-selection-fixtures'

// The per-document selection: unticking documents hides their columns, recomputes the counts, drops guards with nothing left, and every
// download link carries the same ?types= value. Presets replace the checkbox selection; a hand-picked set lights no chip.
const h = vi.hoisted(() => ({ url: new URLSearchParams(), writes: [] as Array<{ query: string; opts: unknown }> }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/x',
  useSearchParams: () => h.url,
}))
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({
    readParams: () => new URLSearchParams(h.url.toString()),
    hrefWith: () => '/x',
    writeParams: (mutate: (sp: URLSearchParams) => void, opts?: unknown) => {
      const sp = new URLSearchParams(h.url.toString())
      mutate(sp)
      h.url = sp
      h.writes.push({ query: sp.toString(), opts })
    },
  }),
}))
vi.mock('@/components/guards/GuardThumbnail', () => ({ default: () => null, GuardThumbnail: () => null }))

import ChaseGrid from '@/components/doc201/ChaseGrid'

const ALL_BUT_THREE = 'nbi_clearance,barangay_clearance,police_clearance,chest_xray,training_sbr,lesc'
const headers = () => within(screen.getByRole('table')).getAllByRole('columnheader').map((th) => th.textContent?.replace(/[↑↓]/g, '').trim())
const countLine = () => screen.getByTestId('chase-count-line').textContent
const openControl = () => fireEvent.click(screen.getByRole('button', { name: /Documents:/ }))
const box = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement
const grid = (props: Record<string, unknown> = {}) => (
  <ChaseGrid
    rows={chaseFixtureRows().rows}
    isAdmin
    syncUrl
    pdfHref="/x/pdf"
    xlsxHref="/x/xlsx"
    bringOriginalsHref="/x/bring?det=d1"
    {...props}
  />
)
const href = (name: RegExp) => screen.getByRole('link', { name }).getAttribute('href')

beforeEach(() => { h.url = new URLSearchParams(); h.writes.length = 0 })

describe('ChaseGrid document selection', () => {
  it('starts with every document, every guard and no ?types=', () => {
    render(grid())
    expect(headers()).toEqual(['Guard', 'Neuro-Psych', 'Drug Test', 'NBI', 'Barangay', 'Police', 'APE', 'Chest PA', 'Training', 'LESC'])
    expect(countLine()).toContain('3 expired')
    expect(countLine()).toContain('across 2 guards')
    expect(screen.queryByTestId('chase-scope-label')).toBeNull()
    expect(href(/Download PDF/)).toBe('/x/pdf')
    expect(href(/Download Excel/)).toBe('/x/xlsx')
    expect(href(/Hard copies to bring/)).toBe('/x/bring?det=d1')
    expect(screen.getByRole('button', { name: /^All/ }).getAttribute('aria-pressed')).toBe('true')
  })

  it('unticking Drug Test, Neuro-Psych and APE hides those columns, recomputes the counts, drops a guard whose only gap was Drug Test, and updates every link', () => {
    render(grid())
    openControl()
    for (const n of ['Drug Test', 'Neuro-Psych', 'APE']) fireEvent.click(box(n))

    expect(headers()).toEqual(['Guard', 'NBI', 'Barangay', 'Police', 'Chest PA', 'Training', 'LESC'])
    expect(countLine()).toContain('1 expired')
    expect(countLine()).toContain('across 1 guard')
    expect(countLine()).not.toContain('guards')
    expect(screen.getByTestId('chase-scope-label').textContent).toBe('Selected documents (NBI, Barangay, Police, Chest PA, Training, LESC, Other 201 documents)')
    // Bravo's only gap was Drug Test: no row left for them.
    expect(within(screen.getByRole('table')).queryByText('Bravo Guard')).toBeNull()
    expect(within(screen.getByRole('table')).getByText('Alpha Guard')).toBeTruthy()

    const types = `types=${ALL_BUT_THREE},other`
    expect(href(/Download PDF/)).toBe(`/x/pdf?${types}`)
    expect(href(/Download Excel/)).toBe(`/x/xlsx?${types}`)
    expect(href(/Hard copies to bring/)).toBe(`/x/bring?det=d1&${types}`)
    // Shallow URL write (nothing server-side reads ?types=), canonical value.
    const last = h.writes[h.writes.length - 1]
    expect(last.opts).toEqual({ shallow: true })
    expect(new URLSearchParams(last.query).get('types')).toBe(`${ALL_BUT_THREE},other`)
    // No preset matches: no chip is lit.
    expect(screen.queryAllByRole('button', { pressed: true })).toHaveLength(0)
  })

  it('a preset chip replaces the checkbox selection', () => {
    render(grid())
    openControl()
    fireEvent.click(box('Drug Test'))
    fireEvent.click(screen.getByRole('button', { name: /Clinic-issued documents/ }))
    expect(headers()).toEqual(['Guard', 'Neuro-Psych', 'Drug Test', 'APE', 'Chest PA'])
    expect(box('Neuro-Psych').checked).toBe(true)
    expect(box('NBI').checked).toBe(false)
    expect(box('Other 201 documents').checked).toBe(false)
    expect(screen.getByRole('button', { name: /Clinic-issued documents/ }).getAttribute('aria-pressed')).toBe('true')
    expect(href(/Download PDF/)).toBe('/x/pdf?types=neuro_psych,drug_test,medical_cert,chest_xray')
    // "All" goes back to everything and no ?types=.
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    expect(headers()).toHaveLength(10)
    expect(href(/Download PDF/)).toBe('/x/pdf')
    expect(h.url.get('types')).toBeNull()
  })

  it('the last ticked document cannot be unticked', () => {
    h.url = new URLSearchParams('types=lesc')
    render(grid())
    openControl()
    expect(box('LESC').disabled).toBe(true)
    expect(box('LESC').checked).toBe(true)
    fireEvent.click(box('NBI'))
    expect(box('LESC').disabled).toBe(false)
  })

  it('paints a pasted ?types= link on the first render, without a URL write', () => {
    h.url = new URLSearchParams(`types=${ALL_BUT_THREE},other`)
    render(grid())
    expect(headers()).toEqual(['Guard', 'NBI', 'Barangay', 'Police', 'Chest PA', 'Training', 'LESC'])
    expect(countLine()).toContain('across 1 guard')
    expect(h.writes).toHaveLength(0)
  })

  it('Reset returns to the selection the page opened with; Escape closes the control and returns focus to it', () => {
    h.url = new URLSearchParams('types=nbi_clearance,lesc')
    render(grid())
    openControl()
    expect(screen.getByRole('button', { name: 'Reset' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(box('Police'))
    expect(headers()).toEqual(['Guard', 'NBI', 'Police', 'LESC'])
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(headers()).toEqual(['Guard', 'NBI', 'LESC'])

    const trigger = screen.getByRole('button', { name: /Documents:/ })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger)
    expect(screen.queryByRole('group', { name: 'Documents to include' })).toBeNull()
  })

  it('renders the header counts under the page title in heading mode, with the data-as-of label', () => {
    h.url = new URLSearchParams(`types=${ALL_BUT_THREE},other`)
    render(grid({ heading: <h1>201 Files — Det One</h1>, dataAsOfLabel: 'Data as of Nov 3, 2026 · imported Nov 5, 2026' }))
    const line = screen.getByTestId('chase-count-line')
    expect(line.previousElementSibling?.tagName).toBe('H1')
    expect(line.textContent).toContain('1 expired')
    expect(line.textContent).toContain('Data as of Nov 3, 2026 · imported Nov 5, 2026')
  })
})
