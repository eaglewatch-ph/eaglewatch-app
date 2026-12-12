import { describe, it, expect } from 'vitest'
import { filterDdoRows, parseEmailPauseParam, type DdoDashboardRow } from './dashboard'
import { buildDdoDashboardRows, parseAutoEmailParam, type DdoDetInput } from './dashboard'

const row = (over: Partial<DdoDashboardRow>): DdoDashboardRow => ({
  detachmentId: 'd', name: 'N', client: 'C', area: null, email: null, status: 'current',
  hasCurrentDdo: true, currentDdoId: '1', currentDdoNo: 'X', lastDdo: null,
  lastEmailedAt: null, lastEmailedTo: null, lastEmailStatus: null, regenRequested: false,
  emailPaused: false, detachmentPaused: null, autoEmailEnabled: false, emailDay: 1, ...over,
})

describe('parseEmailPauseParam', () => {
  it("'paused' → true", () => expect(parseEmailPauseParam('paused')).toBe(true))
  it("'active' → false", () => expect(parseEmailPauseParam('active')).toBe(false))
  it('undefined → undefined', () => expect(parseEmailPauseParam(undefined)).toBeUndefined())
  it('null → undefined', () => expect(parseEmailPauseParam(null)).toBeUndefined())
  it('other string → undefined', () => expect(parseEmailPauseParam('all')).toBeUndefined())
})

describe('filterDdoRows — emailPaused facet', () => {
  const rows = [row({ detachmentId: 'a', emailPaused: true }), row({ detachmentId: 'b', emailPaused: false })]
  it('filters paused only', () => {
    expect(filterDdoRows(rows, { emailPaused: true }).map((r) => r.detachmentId)).toEqual(['a'])
  })
  it('filters active only', () => {
    expect(filterDdoRows(rows, { emailPaused: false }).map((r) => r.detachmentId)).toEqual(['b'])
  })
  it('undefined = no filter', () => {
    expect(filterDdoRows(rows, {}).length).toBe(2)
  })
})

describe('cadence on dashboard rows', () => {
  const det = (over: Partial<DdoDetInput>): DdoDetInput => ({
    id: 'd1', name: 'Site', client: 'C', area: null, email: null,
    emailPaused: false, detachmentPaused: null,
    autoEmailEnabled: false, emailDay: 1, ...over,
  })
  it('copies resolved autoEmailEnabled + emailDay through to the row', () => {
    const rows = buildDdoDashboardRows([det({ autoEmailEnabled: true, emailDay: 9 })], [], '2026-04-10', 7)
    expect(rows[0].autoEmailEnabled).toBe(true)
    expect(rows[0].emailDay).toBe(9)
  })
  it('filterDdoRows filters by autoEmail on/off', () => {
    const rows = buildDdoDashboardRows(
      [det({ id: 'on', autoEmailEnabled: true }), det({ id: 'off', autoEmailEnabled: false })],
      [], '2026-04-10', 7,
    )
    expect(filterDdoRows(rows, { autoEmail: true }).map((r) => r.detachmentId)).toEqual(['on'])
    expect(filterDdoRows(rows, { autoEmail: false }).map((r) => r.detachmentId)).toEqual(['off'])
    expect(filterDdoRows(rows, {}).length).toBe(2)
  })
  it('parseAutoEmailParam maps the URL value', () => {
    expect(parseAutoEmailParam('on')).toBe(true)
    expect(parseAutoEmailParam('off')).toBe(false)
    expect(parseAutoEmailParam('all')).toBeUndefined()
    expect(parseAutoEmailParam(null)).toBeUndefined()
  })
})
