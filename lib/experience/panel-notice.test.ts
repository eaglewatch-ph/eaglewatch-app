// A secondary read that errors must be named in the notice; with every read fine there must be no notice at all.
import { describe, it, expect } from 'vitest'
import { missingPanels, missingPanelsNotice, type SecondaryReadErrors } from './panel-notice'

const none: SecondaryReadErrors = { snapshot: false, awardRows: false, cohorts: false, undatedPrior: false, outsideCount: false, stockSeries: false }

describe('missingPanelsNotice', () => {
  it('is null when every read succeeded (no false alarm)', () => {
    expect(missingPanelsNotice(none, true)).toBeNull()
    expect(missingPanels(none, false)).toEqual([])
  })

  it('names each errored read, so a lost panel is never silent', () => {
    expect(missingPanels({ ...none, cohorts: true }, false)).toEqual(['the retention chart'])
    expect(missingPanels({ ...none, awardRows: true }, false)).toEqual(['the award count'])
    expect(missingPanels({ ...none, undatedPrior: true }, false)).toEqual(['the undated-stint note'])
    expect(missingPanels({ ...none, outsideCount: true }, false)).toEqual(['the outside-experience count'])
    expect(missingPanels({ ...none, stockSeries: true }, false)).toEqual(['the 12-month sparklines'])
  })

  it('counts the snapshot only while comparing (it is not read otherwise)', () => {
    expect(missingPanels({ ...none, snapshot: true }, false)).toEqual([])
    expect(missingPanels({ ...none, snapshot: true }, true)).toEqual(['the 6-month comparison'])
  })

  it('joins several panels in one sentence', () => {
    expect(missingPanelsNotice({ ...none, cohorts: true, awardRows: true, stockSeries: true }, false)).toBe(
      "Some panels couldn't load: the 12-month sparklines, the retention chart and the award count may be missing or incomplete. The rest of the page is unaffected.",
    )
  })
})
