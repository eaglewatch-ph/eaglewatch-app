import { describe, expect, it } from 'vitest'
import { renderBodyLines } from '../email-body-lines'
import { renderSupervisorEmailBody } from '../supervisor-email-body'
import { buildSupervisorBacklogDigests } from '@/lib/doc201/backlog-digest'
import { LICENCE_COUNT_HREF } from '../parse-digest'

// The backlog digest's "Licences: N expired — see the Licences list" line is a link in the supervisor email (absolute URL, from { appUrl })
// and plain text everywhere that has no app URL.

const APP = 'https://app.example.test'
const LINE = 'Licences: 3 expired — see the Licences list'
const ABS = `${APP}/dashboard/supervisors-portal/expiring-files?tab=licences&window=expired&pending=0`

describe('licence count line in email bodies', () => {
  it('the shared href has no det (a covering supervisor would be denied another detachment)', () => {
    expect(LICENCE_COUNT_HREF).toBe('/dashboard/supervisors-portal/expiring-files?tab=licences&window=expired&pending=0')
    expect(LICENCE_COUNT_HREF).not.toContain('det')
  })

  it('renderBodyLines links the line to the absolute URL when given an appUrl (escaped text and attribute)', () => {
    const html = renderBodyLines(`— Under a year (1 guard) —\n${LINE}`, { appUrl: APP })
    expect(html).toContain(`<a href="${ABS.replace(/&/g, '&amp;')}"`)
    expect(html).toContain(`>${LINE}</a>`)
    expect(html.match(/<a /g)).toHaveLength(1)
  })

  it('renders plain text without an app URL', () => {
    expect(renderBodyLines(LINE)).not.toContain('<a')
    expect(renderBodyLines(LINE)).toContain(LINE)
    expect(renderBodyLines(LINE, { appUrl: '' })).not.toContain('<a')
  })

  it('never turns another line into a link', () => {
    expect(renderBodyLines('Reyes, Ana — NBI — worst 21 days overdue', { appUrl: APP })).not.toContain('<a')
  })

  it('the complete supervisor email renderer output contains the absolute licence link', () => {
    const body = buildSupervisorBacklogDigests(
      [{ employeeId: 'x', guardName: 'Xavier, X.', detachmentId: 'd', docKey: 'lesc', expiryDate: '2024-06-01' }], '2026-11-16',
    ).get('d')!.body
    const html = renderSupervisorEmailBody(
      { type: 'doc201.expired_backlog_digest', priority: 'low', detachmentId: 'd', title: 'T', body, allFailed: 'queue' },
      `${APP}/dashboard/supervisors-portal/notifications`,
      { appUrl: APP },
    )
    expect(html).toContain(`href="${ABS.replace(/&/g, '&amp;')}"`)
    expect(html).toContain('Licences: 1 expired — see the Licences list</a>')
    // And without the option the email still renders, as plain text.
    const plain = renderSupervisorEmailBody({ type: 'x', priority: 'low', detachmentId: 'd', title: 'T', body, allFailed: 'queue' }, 'https://i.example.test')
    expect(plain).not.toContain('tab=licences')
  })
})
