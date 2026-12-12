import { describe, expect, it } from 'vitest'
import { buildPromiseNoticeContent, promiseNoticeHref, promiseNoticeSource, type PromiseNoticeFacts } from '../promise-notice-content'
import { personalNotifHref, renderPersonalNotif } from '@/lib/notifications/render-personal'
import { supervisorNotificationHref } from '@/lib/notifications/supervisor-notification-href'

const EMP = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const base: PromiseNoticeFacts = {
  kind: 'due', recipient_role: 'guard', recipient_name: 'Guard One', employee_id: EMP, guard_name: 'Guard One', doc_label: 'Security License',
  promise_kind: 'will_submit', promised_by: '2026-11-09', overdue_days: null, promiser_role: 'guard', promiser_name: 'Guard One',
}

describe('promise notice wording and links', () => {
  it('maps the recipient role to the registry source and the inbox target', () => {
    expect(promiseNoticeSource('guard')).toBe('personal')
    expect(promiseNoticeSource('supervisor')).toBe('supervisor')
    expect(promiseNoticeHref('guard', EMP)).toBe('/dashboard/documents')
    expect(promiseNoticeHref('supervisor', EMP)).toBe(`/dashboard/supervisors-portal/guards/${EMP}`)
  })

  it('words each kind, keeps the title within the RPC limit and escapes the email', () => {
    const soon = buildPromiseNoticeContent({ ...base, kind: 'due_soon' })
    expect(soon.title).toContain('tomorrow')
    const over = buildPromiseNoticeContent({ ...base, kind: 'overdue', recipient_role: 'supervisor', overdue_days: 3, guard_name: '<b>X</b>' })
    expect(over.body).toContain('3 days overdue')
    expect(over.emailHtml('https://app.example.test')).not.toContain('<b>X</b>')
    expect(over.emailHtml('https://app.example.test')).toContain(`https://app.example.test/dashboard/supervisors-portal/guards/${EMP}`)
    const long = buildPromiseNoticeContent({ ...base, doc_label: 'x'.repeat(400) })
    expect(long.title.length).toBeLessThanOrEqual(200)
  })

  it('falls back to generic wording when the promise is gone (null facts)', () => {
    const c = buildPromiseNoticeContent({ ...base, guard_name: null, doc_label: null, promised_by: null })
    expect(c.title.length).toBeGreaterThan(0)
  })

  it('the guard inbox renders the stored title/body and links to Documents; a supervisor row links to the guard page', () => {
    for (const kind of ['doc201.hard_copy_due_soon', 'doc201.hard_copy_due', 'doc201.hard_copy_overdue']) {
      expect(renderPersonalNotif(kind, { title: 'T', body: 'B' }, {}).title).toBe('T')
      expect(renderPersonalNotif(kind, {}, {}).title.length).toBeGreaterThan(0)
      expect(personalNotifHref(kind, {}, null, null, false)).toBe('/dashboard/documents')
      expect(personalNotifHref(kind, { href: '//evil.example' }, null, null, false)).toBe('/dashboard/documents')
      expect(supervisorNotificationHref(kind, 'Deployment', { employee_id: EMP }, 'det1')).toBe(`/dashboard/supervisors-portal/guards/${EMP}`)
      expect(supervisorNotificationHref(kind, 'Deployment', {}, 'det1')).toBe('/dashboard/supervisors-portal/expiring-files?det=det1')
    }
  })
})
