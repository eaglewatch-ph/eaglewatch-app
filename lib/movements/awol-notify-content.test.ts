import { describe, it, expect } from 'vitest'
import {
  fmtAwolDate,
  buildAwolSupervisorBody,
  buildAwolGuardBody,
  buildAwolGuardEmailHtml,
} from './awol-notify-content'

describe('fmtAwolDate', () => {
  it('formats a YYYY-MM-DD string timezone-free', () => {
    expect(fmtAwolDate('2026-05-28')).toBe('May 28, 2026')
    expect(fmtAwolDate('2026-01-03')).toBe('Jan 3, 2026')
    expect(fmtAwolDate('2026-12-31')).toBe('Dec 31, 2026')
  })
  it('returns a dash for null/undefined', () => {
    expect(fmtAwolDate(null)).toBe('—')
    expect(fmtAwolDate(undefined)).toBe('—')
  })
  it('passes through a non-date string unchanged', () => {
    expect(fmtAwolDate('not-a-date')).toBe('not-a-date')
  })
})

describe('buildAwolSupervisorBody', () => {
  const base = { name: 'Dela Cruz, Juan', code: '12345', leaveLabel: 'Emergency Leave', start: '2026-05-28', end: '2026-05-30' }

  it('builds the dated supervisor notice', () => {
    const body = buildAwolSupervisorBody({ ...base, guardChannel: 'in_app' })
    expect(body).toContain('Dela Cruz, Juan (12345)')
    expect(body).toContain('original status Emergency Leave')
    expect(body).toContain('May 28, 2026 → May 30, 2026')
    expect(body).toContain('Confirm AWOL or file Back-to-Duty')
  })

  it('appends the "phone them" line ONLY when the guard has no channel', () => {
    expect(buildAwolSupervisorBody({ ...base, guardChannel: 'none' })).toContain('phone them directly')
    expect(buildAwolSupervisorBody({ ...base, guardChannel: 'in_app' })).not.toContain('phone them')
    expect(buildAwolSupervisorBody({ ...base, guardChannel: 'email' })).not.toContain('phone them')
  })
})

describe('buildAwolGuardBody', () => {
  it('builds the §D guard copy with the leave + dates', () => {
    const body = buildAwolGuardBody({ leaveLabel: 'Sick Leave', start: '2026-06-03', end: '2026-06-05' })
    expect(body).toContain("You're now AWOL (Unverified)")
    expect(body).toContain('Your Sick Leave (Jun 3, 2026 → Jun 5, 2026) lapsed')
    expect(body).toContain('3rd-day update')
  })
})

describe('buildAwolGuardEmailHtml', () => {
  it('escapes the guard name + wraps the body', () => {
    const html = buildAwolGuardEmailHtml({ name: 'A & B <test>', leaveLabel: 'Sick Leave', start: '2026-06-03', end: '2026-06-05' })
    expect(html).toContain('A &amp; B &lt;test&gt;')
    expect(html).toContain('Sick Leave')
    expect(html).toContain('immediate attention')
  })
})
