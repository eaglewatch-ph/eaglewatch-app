// #1763: the Overview, the supervisors portal and the detachment / HR profile
// labels must say the SAME thing for one import batch — here one whose file_date
// (Nov 3) is NOT its import day (Nov 5). Each surface is rendered through its
// real component / the exact function its page calls.
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import FreshnessNote from '@/app/dashboard/admin/deployment/expiring-files/overview/FreshnessNote'
import FreshnessChips from '@/components/doc201/FreshnessChips'
import Doc201ProfilePanel from '@/components/doc201/Doc201ProfilePanel'
import { computeDoc201Freshness } from '@/lib/doc201/freshness'
import { lastImportDataAsOfLabel } from '@/lib/doc201/freshness-labels'

afterEach(cleanup)

// The committed batch as the Overview / portal / detachment page each read it.
const BATCH = { importedAt: '2026-11-05T02:00:00Z', fileDate: '2026-11-03' }
const freshness = computeDoc201Freshness([
  { importDate: '2026-11-05', fileDate: BATCH.fileDate, absentColumns: [] },
])
const HEADLINE = 'Data as of Nov 3, 2026'
const SECONDARY = 'imported Nov 5, 2026'

describe('one data-as-of basis across surfaces (#1763)', () => {
  it('Overview note, portal chips, detachment label and HR profile all headline Nov 3 and note the Nov 5 import', () => {
    const note = render(<FreshnessNote freshness={freshness} today="2026-11-06" typeIdByKey={{}} />)
    const overview = note.container.querySelector('p')!.textContent!
    cleanup()
    const chips = render(
      <FreshnessChips freshness={freshness} today="2026-11-06" selected={null} onSelect={() => {}} selectableKeys={[]} />,
    )
    const portal = chips.container.querySelector('p')!.textContent!
    cleanup()

    // What detachment page / PDF / xlsx routes hand to the grid, the PDFs and the sheet.
    const detachment = lastImportDataAsOfLabel(BATCH)!
    const profile = render(<Doc201ProfilePanel row={null} events={[]} dataAsOfLabel={detachment} />)
    const hr = profile.container.querySelector('header span')!.textContent!

    for (const text of [overview, portal, detachment, hr]) {
      expect(text).toContain(HEADLINE)
      expect(text).toContain(SECONDARY)
      // The import day is never the headline.
      expect(text).not.toContain('Data as of Nov 5, 2026')
    }
    // Same words, not merely same date.
    expect(overview).toContain(`${HEADLINE} (3 days ago) · ${SECONDARY}`)
    expect(portal).toContain(`${HEADLINE} (3 days ago) · ${SECONDARY}`)
    expect(detachment).toBe(`${HEADLINE} · ${SECONDARY}`)
  })

  it('no secondary text anywhere when the file date is the import day or absent', () => {
    for (const fileDate of ['2026-11-05', null]) {
      const f = computeDoc201Freshness([{ importDate: '2026-11-05', fileDate, absentColumns: [] }])
      const { container } = render(<FreshnessNote freshness={f} today="2026-11-06" typeIdByKey={{}} />)
      expect(container.querySelector('p')!.textContent).toContain('Data as of Nov 5, 2026 (1 day ago)')
      expect(container.textContent).not.toContain('imported')
      cleanup()
      expect(lastImportDataAsOfLabel({ fileDate, importedAt: BATCH.importedAt })).toBe('Data as of Nov 5, 2026')
    }
  })

  it('ages staleness from the as-of date, the same basis as the headline', () => {
    // Exported Sep 20 but only imported Nov 5: the data is 51 days old on Nov 10
    // even though the import is 5 days old.
    const old = computeDoc201Freshness([{ importDate: '2026-11-05', fileDate: '2026-09-20', absentColumns: [] }])
    const note = render(<FreshnessNote freshness={old} today="2026-11-10" typeIdByKey={{}} />)
    expect(note.container.querySelector('p')!.textContent).toContain('(51 days ago)')
    expect(note.container.querySelector('p')!.textContent).toContain('data may be stale')
    cleanup()
    const chips = render(
      <FreshnessChips freshness={old} today="2026-11-10" selected={null} onSelect={() => {}} selectableKeys={[]} />,
    )
    expect(chips.container.querySelector('p')!.textContent).toContain('data may be stale')
  })
})
