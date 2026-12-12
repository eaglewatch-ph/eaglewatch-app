/** @vitest-environment jsdom */
// Every column chart on both statistics dashboards draws its bar with a PERCENTAGE
// height. That percentage resolves against the bar's containing block, and until the
// BAR_TRACK fix the containing block was a content-height flex item — indefinite, so the
// percentage computed to `auto` and every bar fell back to its own 3px `minHeight`.
// Measured in headless Chromium on the pre-fix markup: 100 %, 50 % and 10 % all rendered
// 3 px, i.e. six charts drew a flat line whatever the data said. After: 110 / 55 / 11 px.
//
// jsdom does no layout, so this cannot re-measure. What it CAN hold is the structure the
// measurement proved correct: a percentage-height bar sits inside a BAR_TRACK, and the
// column that track sits in carries an explicit height. Both halves are needed — h-full
// alone makes the percentage a share of the column INCLUDING its count and axis labels.
import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import { BAR_TRACK } from '../bar-track'
import { TtrHistogram } from '@/components/ci-stats/TtrHistogram'
import { FilingLagHistogram } from '@/components/ci-stats/FilingLagHistogram'
import { RatingHistogram } from '@/components/ci-stats/RatingHistogram'
import { HeatmapGrid } from '../HeatmapGrid'
import { DowBars } from '../DowBars'
import type { CiStatsResult } from '@/lib/ci-stats/types'

const noop = () => {}
const card = { showTable: false, onToggleTable: noop }

const CHARTS: [string, () => React.ReactElement][] = [
  ['TtrHistogram', () => <TtrHistogram res={{ ttr_buckets: { lt1: 4, d1_3: 9, d3_7: 2, d7_14: 1, d14_30: 0, gt30: 3 } } as CiStatsResult['resolution']} kpis={{ ttr_p50_d: 2, ttr_p90_d: 9, within_target: 10, resolved_n: 19 }} target={7} {...card} />],
  ['FilingLagHistogram', () => <FilingLagHistogram hist={{ lt2h: 5, h2_24: 12, d1_3: 3, d3_7: 1, gt7: 0 }} p50h={6} {...card} />],
  ['RatingHistogram', () => <RatingHistogram id="crit" title="Criticality" scale="criticality" hist={{ counts: [1, 0, 4, 9, 2, 0, 3, 1, 0, 6], median: 4, n: 26 }} {...card} />],
  ['HeatmapGrid', () => <HeatmapGrid id="hours" bands={[2, 0, 7, 11, 4, 1]} hourDow={[]} unit="CIs" {...card} />],
  ['DowBars', () => <DowBars id="dow" dow={[3, 5, 0, 8, 2, 6, 1]} unit="CIs" {...card} />],
]

describe.each(CHARTS)('%s — a percentage-height bar has a height reference', (_name, renderChart) => {
  it('draws every bar inside a BAR_TRACK, in a column with an explicit height', () => {
    const { container } = render(renderChart())
    const bars = Array.from(container.querySelectorAll<HTMLElement>('[style*="height"]'))
      .filter((el) => el.style.height.endsWith('%'))
    expect(bars.length).toBeGreaterThan(0)
    for (const bar of bars) {
      const track = bar.parentElement
      expect(track, `${bar.style.height} bar has no track`).toBeTruthy()
      for (const cls of BAR_TRACK.split(' ')) expect(track!.className.split(' ')).toContain(cls)
      expect(track!.parentElement!.className).toContain('h-full')
    }
  })
})
