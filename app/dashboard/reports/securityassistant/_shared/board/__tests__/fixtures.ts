// Made-up stores and shifts for the board tests.
import type { Duty, Filing, ShiftStatus, ShiftView } from '@/lib/soundoff/shift-board'
import type { DetachmentStatus, SASection } from '../../soundoff-page-data'
import type { BoardExtras, UirMark } from '../../soundoff-board-types'

export const filing = (at: string): Filing => ({ at, about: false, byStaff: false, filedLate: false, claimedHours: null })

export const duty = (over: Partial<Duty> = {}): Duty => ({
  guardId: 'g1', guardName: 'Guard Alpha', workDate: '2026-12-30', startId: 's1', endId: null, unmatchedStaffEndId: null,
  start: filing('2026-12-30T06:45:00+08:00'), end: null, endedElsewhere: false, ...over,
})

export const shift = (status: ShiftStatus = 'na', over: Partial<ShiftView> = {}): ShiftView => ({
  status, required: status === 'na' ? 0 : 1, have: 0, reported: 0, atEnd: 0, coveredByDay: 0, over: false, running: false,
  needsAction: false, at: null, findings: [], duties: [], dayOffNames: [], dayOffIds: [], ...over,
})

const required = { total: 1, base: 1, temp: 0, actual: 0, staticCount: 0, drift: false, sourceLines: [] }

export const store = (id: string, over: Partial<DetachmentStatus> = {}): DetachmentStatus => ({
  id, name: `Store ${id}`,
  dsCount: 1, nsCount: 1, dsHrsLabel: '7AM-7PM', nsHrsLabel: '7PM-7AM', dsTimeRange: '7AM-7PM', nsTimeRange: '7PM-7AM',
  dsStart: '07:00', dsEnd: '19:00', nsStart: '19:00', nsEnd: '07:00', dsHoursPerDay: 12, nsHoursPerDay: 12,
  dsDriftTip: null, nsDriftTip: null, dsOrderRates: [12], nsOrderRates: [12],
  onDutyGuards: [], dayOffGuards: [], dayOffList: [],
  dsStartList: [], dsEndList: [], nsStartList: [], nsEndList: [], lnStartList: [], lnEndList: [],
  dsStatus: 'na', nsStatus: 'na', dsShift: shift(), nsShift: shift(), lastNight: null,
  dsUirCount: 0, nsUirCount: 0, dsRequired: required, nsRequired: required,
  ...over,
})

export const sections = (...stores: DetachmentStatus[]): SASection[] =>
  [{ saKey: 'sa1', saName: 'Sa One', targets: [], groups: [{ group: null, detachments: stores }] }]

export const mark = (over: Partial<UirMark> = {}): UirMark => ({ date: '2026-12-30', count: 0, needed: 2, owed: true, ...over })

export const extras = (over: Partial<BoardExtras> = {}): BoardExtras => ({ uirMarks: {}, otherReports: {}, streaks: {}, callGuards: {}, openToFile: { day: ['a'], lastNight: ['a'] }, ...over })
