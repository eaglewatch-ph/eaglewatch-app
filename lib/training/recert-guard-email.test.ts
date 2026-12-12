import { describe, it, expect } from 'vitest'
import { buildGuardRefresherEmailSubject, buildGuardRefresherEmailHtml } from './recert-guard-email'

describe('buildGuardRefresherEmailSubject', () => {
  it('due-soon subject names the module', () => {
    expect(buildGuardRefresherEmailSubject({ guardName: 'Cruz, Juan', moduleTitle: 'Fire Safety', overdue: false, dueDay: 'Jul 15, 2026' }))
      .toBe('Your "Fire Safety" training refresher is due soon')
  })
  it('overdue subject', () => {
    expect(buildGuardRefresherEmailSubject({ guardName: 'Cruz, Juan', moduleTitle: 'Fire Safety', overdue: true, dueDay: null }))
      .toBe('Your "Fire Safety" training refresher is overdue')
  })
})

describe('buildGuardRefresherEmailHtml', () => {
  it('due-soon body shows the due day + escapes the name', () => {
    const html = buildGuardRefresherEmailHtml({ guardName: 'Cruz & Sons', moduleTitle: 'Fire Safety', overdue: false, dueDay: 'Jul 15, 2026' })
    expect(html).toContain('Cruz &amp; Sons')
    expect(html).toContain('is due Jul 15, 2026')
    expect(html).toContain('training portal')
    expect(html).not.toContain('act on it as soon') // no overdue urgency line
  })
  it('overdue body adds the urgency line and omits a due day', () => {
    const html = buildGuardRefresherEmailHtml({ guardName: 'Reyes, Ana', moduleTitle: 'First Aid', overdue: true, dueDay: null })
    expect(html).toContain('is overdue')
    expect(html).toContain('act on it as soon')
  })
  it('due-soon with no due day falls back to "due soon"', () => {
    const html = buildGuardRefresherEmailHtml({ guardName: 'A', moduleTitle: 'M', overdue: false, dueDay: null })
    expect(html).toContain('is due soon')
  })
})
