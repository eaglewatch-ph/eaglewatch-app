import { describe, it, expect } from 'vitest'
import {
  classifyBiometricStaleness,
  type BiometricSiteFreshness,
} from '../biometrics-staleness'
import { THRESHOLDS } from '../../thresholds'

const TODAY = '2026-08-18'

/** ISO timestamp for a PHT calendar date at 07:00 PHT (a morning IN scan). */
function scanAt(phtDate: string): string {
  return `${phtDate}T23:00:00.000Z` // 07:00 PHT the NEXT day — see phtDateOf
}

/** ISO timestamp that lands on `phtDate` in PHT (mid-morning). */
function onPht(phtDate: string): string {
  return `${phtDate}T02:00:00.000Z` // 10:00 PHT same day
}

function site(over: Partial<BiometricSiteFreshness> = {}): BiometricSiteFreshness {
  return {
    detachment_id: 'd1',
    detachment_name: 'Inoza Tower',
    last_scanned_at: onPht('2026-02-18'),
    first_scanned_at: onPht('2026-02-03'),
    last_period_end: '2026-02-18',
    last_uploaded_at: onPht('2026-05-26'),
    batch_count: 1,
    ...over,
  }
}

const roster = (n: number, id = 'd1') => new Map([[id, n]])

describe('classifyBiometricStaleness', () => {
  it('stays silent for a site that has never scanned — biometrics is pre-rollout', () => {
    // 63 of 64 active biometrics sites are in this state. Flagging them would be
    // a wall of false red about work nobody has scheduled.
    const out = classifyBiometricStaleness(
      [site({ last_scanned_at: null, first_scanned_at: null, last_period_end: null, last_uploaded_at: null, batch_count: 0 })],
      roster(20),
      TODAY,
    )
    expect(out).toEqual([])
  })

  it('stays silent for a site still inside the import cadence', () => {
    // One payroll period + grace has NOT elapsed: the next upload is not due yet.
    const recent = '2026-08-05' // 13 days before TODAY
    expect(classifyBiometricStaleness([site({ last_scanned_at: onPht(recent) })], roster(20), TODAY)).toEqual([])
  })

  it('drops sites with no active guards — a shell record produces no scans', () => {
    expect(classifyBiometricStaleness([site()], roster(0), TODAY)).toEqual([])
    expect(classifyBiometricStaleness([site()], new Map(), TODAY)).toEqual([])
  })

  it('flags the real hit: Inoza Tower, dark since Feb, as danger', () => {
    const [item] = classifyBiometricStaleness([site()], roster(14), TODAY)
    expect(item.severity).toBe('danger')
    expect(item.name).toBe('Inoza Tower')
    expect(item.subText).toContain('No scans since February 18, 2026')
    expect(item.subText).toContain('181 days dark')
    expect(item.subText).toContain('14 active guards')
    expect(item.href).toContain('d1')
    expect(item.mapHref).toContain('focus=d1')
  })

  it('warns rather than alarms just past the stale threshold', () => {
    const lastScan = '2026-07-25' // 24 days: past stale (21), short of dark (45)
    const [item] = classifyBiometricStaleness([site({ last_scanned_at: onPht(lastScan) })], roster(9), TODAY)
    expect(item.severity).toBe('warn')
    expect(THRESHOLDS.biometricScanStaleDays).toBeLessThan(24)
    expect(THRESHOLDS.biometricScanDarkDays).toBeGreaterThan(24)
  })

  it('names the device as the suspect when imports cover days past the last scan', () => {
    // Uploads keep arriving but the tail of the CSV is empty — the reader or the
    // guards' enrolment died, not the upload.
    const [item] = classifyBiometricStaleness(
      [site({ last_scanned_at: onPht('2026-06-01'), last_period_end: '2026-08-15' })],
      roster(30),
      TODAY,
    )
    expect(item.subText).toContain('imports cover through August 15, 2026')
    expect(item.subText).toContain('device or enrolment likely down')
  })

  it('names the missing upload when no import covers anything after the last scan', () => {
    const [item] = classifyBiometricStaleness([site()], roster(14), TODAY)
    expect(item.subText).toContain('no import since May 26, 2026')
  })

  it('handles a site with scans but no import row on record', () => {
    const [item] = classifyBiometricStaleness(
      [site({ last_period_end: null, last_uploaded_at: null, batch_count: 0 })],
      roster(5),
      TODAY,
    )
    expect(item.subText).toContain('no import on record')
  })

  it('singularises one guard and one day', () => {
    const oneDayPast = '2026-07-27' // exactly 22 days
    const [item] = classifyBiometricStaleness(
      [site({ last_scanned_at: onPht(oneDayPast) })],
      roster(1),
      TODAY,
    )
    expect(item.subText).toContain('1 active guard ')
    expect(item.subText).not.toContain('1 active guards')
  })

  it('sorts worst-first: dark before stale, then longest silence, then roster size', () => {
    const out = classifyBiometricStaleness(
      [
        site({ detachment_id: 'stale', detachment_name: 'Stale Site', last_scanned_at: onPht('2026-07-20') }),
        site({ detachment_id: 'dark-small', detachment_name: 'Dark Small', last_scanned_at: onPht('2026-05-01') }),
        site({ detachment_id: 'dark-older', detachment_name: 'Dark Older', last_scanned_at: onPht('2026-02-18') }),
      ],
      new Map([['stale', 50], ['dark-small', 3], ['dark-older', 14]]),
      TODAY,
    )
    expect(out.map((i) => i.id)).toEqual(['dark-older', 'dark-small', 'stale'])
  })

  it('breaks ties on equal silence by roster size, then name', () => {
    const same = onPht('2026-05-01')
    const out = classifyBiometricStaleness(
      [
        site({ detachment_id: 'b', detachment_name: 'Bravo', last_scanned_at: same }),
        site({ detachment_id: 'a', detachment_name: 'Alpha', last_scanned_at: same }),
        site({ detachment_id: 'big', detachment_name: 'Zulu', last_scanned_at: same }),
      ],
      new Map([['b', 10], ['a', 10], ['big', 40]]),
      TODAY,
    )
    expect(out.map((i) => i.id)).toEqual(['big', 'a', 'b'])
  })

  it('reads the scan date in PHT, not UTC — a 07:00 PHT scan belongs to that PHT day', () => {
    // 2026-02-17T23:07Z is 2026-02-18 07:07 PHT. Reading it as UTC would report
    // the site one day darker than it is (invariant #5).
    const [item] = classifyBiometricStaleness(
      [site({ last_scanned_at: scanAt('2026-02-17') })],
      roster(14),
      TODAY,
    )
    expect(item.subText).toContain('February 18, 2026')
  })

  it('falls back to a generic name when the detachment name is null', () => {
    const [item] = classifyBiometricStaleness([site({ detachment_name: null })], roster(4), TODAY)
    expect(item.name).toBe('Detachment')
  })
})
