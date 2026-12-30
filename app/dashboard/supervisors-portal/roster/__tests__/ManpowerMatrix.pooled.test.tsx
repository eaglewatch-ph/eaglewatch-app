import React from 'react'
import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import ManpowerMatrix, { type ManpowerMatrixData } from '../ManpowerMatrix'
import ManpowerSummaryStrip from '../ManpowerSummaryStrip'

afterEach(cleanup)

const DAYS: ManpowerMatrixData['weekly'][number]['day'][] = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']

// Pool M: 13 permanent + 2 temporary DS posts today, 19 on duty (4 spare), 4:1.
function matrix(over: Partial<ManpowerMatrixData> = {}): ManpowerMatrixData {
  return {
    weekly: DAYS.map((day) => ({
      day, guardNoDs: 13, guardNoNs: 0, reductionDs: 0, reductionNs: 0,
      idofSources: { ds: [], ns: [], reductionDs: [], reductionNs: [] },
    })),
    totalReductionDs: 0, totalReductionNs: 0,
    requiredRegularDs: 13, requiredRegularNs: 0, totalRequiredRegular: 13,
    augmentationDs: 2, augmentationNs: 0, augmentationReductionDs: 0, augmentationReductionNs: 0, totalAugmentation: 2,
    requiredRegularManpower: 15,
    regRelieverDs: 3.25, regRelieverNs: 0, regRelieverTotal: 3.25,
    redRelieverDs: 0, redRelieverNs: 0, redRelieverTotal: 0, netRequiredRelievers: 3,
    totalActiveOnDuty: 19, displayOnDuty: 19, totalActiveRelievers: 0,
    lackingOrDayoff: 4, lackingOrDayoffLabel: 'WITH_DAY_OFF', guardsOnDayOffToday: 0,
    relieverDelta: 1, relieverDeltaLabel: 'EXCESS', relieverRatio: 4,
    neededTodayDs: 15, neededTodayNs: 0, incoming: 0, verdictHidden: false, poolLabel: null, pooledNotes: [],
    ...over,
  }
}

const render_ = (m: ManpowerMatrixData) =>
  render(<ManpowerMatrix matrix={m} detachmentId="S" reportDate="2026-06-08" />)

describe('ManpowerMatrix pooled states', () => {
  it('verdictHidden hides the III/V/VI values and shows the pooled line instead', () => {
    render_(matrix({
      verdictHidden: true,
      pooledNotes: [{ subName: 'Sub Det', mainName: 'Main Det' }],
      totalActiveOnDuty: 5, displayOnDuty: 5, lackingOrDayoff: 0, lackingOrDayoffLabel: 'COMPLETE',
      relieverDelta: -1, relieverDeltaLabel: 'LACKING',
    }))
    // Headings stay; the verdict content (pills, deltas, formulas) does not.
    expect(screen.getByText(/III\. Lacking Regular Guards/)).toBeInTheDocument()
    // III, IV (reliever demand, spec §8 "reliever cells"), V and VI all collapse to the pooled line.
    expect(screen.getAllByText('Pooled with Main Det — no verdict here.')).toHaveLength(4)
    expect(screen.getByText(/IV\. Required Reliever/)).toBeInTheDocument()
    expect(screen.queryByText(/Net Required/)).toBeNull()
    expect(screen.queryByText('COMPLETE')).toBeNull()
    expect(screen.queryByText('LACKING')).toBeNull()
    expect(screen.queryByText(/on-duty − .* required =/)).toBeNull()
    expect(screen.queryByText('Show math')).toBeNull()
    // The banner names the main and where the verdict lives.
    expect(screen.getByText("Sub Det is pooled with Main Det — its staffing verdict is on Main Det's roster.")).toBeInTheDocument()
  })

  it('shows the verdict normally when it is not hidden', () => {
    render_(matrix())
    expect(screen.getByText('WITH DAY-OFF')).toBeInTheDocument()
    expect(screen.getByText('EXCESS')).toBeInTheDocument()
    expect(screen.queryByText(/no verdict here/)).toBeNull()
  })

  it('incoming shows next to the on-duty figure only when above zero', () => {
    const { unmount } = render_(matrix({ incoming: 2 }))
    expect(screen.getByText(/incoming 2/)).toBeInTheDocument()
    unmount()
    render_(matrix({ incoming: 0 }))
    expect(screen.queryByText(/incoming \d/)).toBeNull()
  })

  it('the in-transit subtitle shows only where incoming applies (the roster), not on the admin panel', () => {
    const { unmount } = render(<ManpowerMatrix matrix={matrix()} detachmentId="S" reportDate="2026-06-08" incomingApplies />)
    expect(screen.getByText(/assignment orders in transit are shown as incoming/)).toBeInTheDocument()
    unmount()
    render_(matrix())
    expect(screen.queryByText(/assignment orders in transit/)).toBeNull()
    expect(screen.getByText('On duty now')).toBeInTheDocument()
  })

  it('Section I reads the pooled neededToday per shift; the pool label sits above it', () => {
    render_(matrix({ poolLabel: 'Pooled: Main Det + 1 sub-detachment', neededTodayDs: 14, neededTodayNs: 0, requiredRegularManpower: 14 }))
    expect(screen.getByText('Pooled: Main Det + 1 sub-detachment')).toBeInTheDocument()
    // Section I starts collapsed; its band holds the per-shift today figures.
    fireEvent.click(screen.getByText(/I\. Required Regular/))
    expect(screen.getByText(/Today.s DS 14 \+ NS 0 = 14/)).toBeInTheDocument()
  })
})

describe('ManpowerSummaryStrip', () => {
  // Failure caught: a sub-only scope reading a lacking / reliever / day-off figure in the always-visible
  // strip, when its staffing verdict belongs to the main detachment's roster.
  it('shows no verdict for a sub-only scope', () => {
    render(<ManpowerSummaryStrip
      matrix={matrix({ verdictHidden: true, pooledNotes: [{ subName: 'Sub Det', mainName: 'Main Det' }], lackingOrDayoff: -2, lackingOrDayoffLabel: 'LACKING' })}
      detachmentId="S" reportDate="2026-06-08"
    />)
    expect(screen.getByText('Pooled with Main Det — no verdict here')).toBeInTheDocument()
    expect(screen.getByText('Required')).toBeInTheDocument()
    expect(screen.getByText('On duty')).toBeInTheDocument()
    expect(screen.queryByText(/Lacking \/ With day-off|Relievers|Days between day-offs|LACKING|EXCESS/)).toBeNull()
  })
})
