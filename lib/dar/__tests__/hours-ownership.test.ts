import { describe, expect, it } from 'vitest'
import { classifyHoursOwnership } from '../hours-ownership'

const TODAY = '2026-10-08'
const c = (ownedToday: boolean, ownsHoursFrom: string | null) => classifyHoursOwnership({ ownedToday, ownsHoursFrom, today: TODAY })

describe('classifyHoursOwnership', () => {
  it('in effect: start on or before today', () => {
    expect(c(true, '2026-10-01')).toMatchObject({ kind: 'in_effect', label: 'Since Oct 1, 2026', tag: 'Hours: DAR from Oct 1', tone: 'indigo' })
    expect(c(true, TODAY).kind).toBe('in_effect')
  })
  it('a failed ownership read (ownedToday=false) with a past start is STILL in effect', () => {
    expect(c(false, '2026-10-01')).toMatchObject({ kind: 'in_effect', label: 'Since Oct 1, 2026', tag: 'Hours: DAR from Oct 1', tone: 'indigo' })
  })
  it('stopped: owned today, no start', () => {
    expect(c(true, null)).toMatchObject({ kind: 'stopped', tag: 'Hours: DAR today · sound-offs from Oct 9', tone: 'indigo' })
  })
  it('stopped with a restart: gap clause only past tomorrow', () => {
    expect(c(true, '2026-10-12')).toMatchObject({ kind: 'stopped_restart', tag: 'Hours: DAR today · restarts Oct 12' })
    expect(c(true, '2026-10-12').label).toContain('(sound-offs fill the days before)')
    expect(c(true, '2026-10-09').label).not.toContain('sound-offs fill the days before')
  })
  it('starts: future start, today not owned (zinc)', () => {
    expect(c(false, '2026-10-09')).toMatchObject({ kind: 'starts', label: 'Starts Oct 9, 2026', tag: 'Hours: DAR from Oct 9', tone: 'zinc' })
  })
  it('sound-offs: nothing owned, no start (zinc)', () => {
    expect(c(false, null)).toMatchObject({ kind: 'sound_offs', tag: 'Hours: sound-offs', tone: 'zinc' })
  })
})
