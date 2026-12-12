/**
 * A series row for "we do not know" must not be a control.
 *
 * Every card on Critical Incident Statistics that groups by a place has a bucket for
 * the rows with no place: `coalesce(city, '—')`, `coalesce(area, 'No site')`, a null
 * `detachment_id`, a null `mcdo_pc`. That bucket is a real count and belongs on screen
 * — but it is not a value any filter can express, so a drill off it cannot open the
 * incidents behind it. It opens something else, silently, and the CSV export off the
 * same drawer carries whatever that was.
 *
 * MEASURED, not reasoned about. On 2026-09-15 every drill these four cards can produce
 * was run against ci_stats / ci_stats_base on production and compared with the figure
 * the card draws (358 checks over two client settings). Everything matched except the
 * unknown buckets:
 *
 *   area:city      "—"    card 3    drill 0     ← the live defect: `city = '—'` matches nothing
 *   sites:det      null   card 3    drill 103   ← guarded in the UI; the param is dropped
 *   evidence:det   null   card 3    drill 103   ← guarded in the UI
 *   region:pc      null   card 51   drill 99    ← guarded in the UI
 *
 * The last three are the same hazard with the opposite blast radius — `toRpcInput`
 * skips a falsy place param, so the drill opens the WHOLE cohort — and all three were
 * already guarded, which is why only the first one shipped. These cases pin all four,
 * so the three that are right cannot quietly become the fourth.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { AreaCityBars } from '../AreaCityBars'
import { RegionPcBars } from '../RegionPcBars'
import { SitesCard } from '@/components/ci-stats/SitesCard'
import { EvidenceBySite } from '@/components/ci-stats/EvidenceBySite'

const card = { showTable: false, onToggleTable: () => {} }

describe('AreaCityBars — the unknown-city bucket', () => {
  const rows = [
    { area: 'NCR', city: 'Quezon City', n: 9, open: 2 },
    { area: 'No site', city: '—', n: 3, open: 1 },
  ]

  it('does not offer the "—" city as a control, in the bar view', () => {
    render(<AreaCityBars id="area" rows={rows} unit="CIs" onPickCity={() => {}} {...card} />)
    expect(screen.getByRole('button', { name: /Quezon City/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /—/ })).toBeNull()
  })

  it('still SHOWS the count — the bucket is information, it is only not a drill', () => {
    render(<AreaCityBars id="area" rows={rows} unit="CIs" onPickCity={() => {}} {...card} />)
    expect(screen.getAllByText(/—/).length).toBeGreaterThan(0)
    expect(screen.getAllByText('3').length).toBeGreaterThan(0)
  })

  it('cannot be clicked into an empty drawer', async () => {
    const onPickCity = vi.fn()
    render(<AreaCityBars id="area" rows={rows} unit="CIs" onPickCity={onPickCity} {...card} />)
    for (const b of screen.getAllByRole('button')) if (/—/.test(b.textContent ?? '')) b.click()
    expect(onPickCity).not.toHaveBeenCalledWith('—')
  })
})

describe('the three siblings that already guard it', () => {
  it('RegionPcBars offers no control for the unlinked bucket', () => {
    render(<RegionPcBars id="region" rows={[{ region: 'North', pc: 'PC-1', n: 7 }, { region: null, pc: null, n: 51 }]}
      unit="CIs" unlinkedSites={4} onPickPc={() => {}} {...card} />)
    expect(screen.getByRole('button', { name: /PC-1/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /51/ })).toBeNull()
  })

  it('SitesCard offers no control for the "No site" row', () => {
    const site = { site: 'McDo A', n: 5, open: 1, median_crit: 8, oldest_open_days: 3, photo_rate: 1 }
    const onPickSite = vi.fn()
    render(<SitesCard sites={[{ ...site, detachment_id: 'd1' }, { ...site, detachment_id: null, site: 'No site', n: 3 }]}
      onPickSite={onPickSite} {...card} />)
    for (const r of screen.getAllByRole('row')) if (/No site/.test(r.textContent ?? '')) r.click()
    expect(onPickSite).not.toHaveBeenCalled()
  })

  it('EvidenceBySite offers no control for the site-less row', () => {
    const row = { site: 'McDo A', n: 5, photo_rate: 1, video_rate: 0.5, gps_rate: 1 }
    render(<EvidenceBySite rows={[{ ...row, detachment_id: 'd1' }, { ...row, detachment_id: null, site: 'No site', n: 3 }]}
      target={0.9} onPickSite={() => {}} {...card} />)
    expect(screen.queryByRole('button', { name: /No site/ })).toBeNull()
  })
})
