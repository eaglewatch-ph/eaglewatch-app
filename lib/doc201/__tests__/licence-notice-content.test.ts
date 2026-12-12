import { describe, expect, it } from 'vitest'
import {
  LICENCE_NOTICE_KEYS, buildLicenceNoticeContent, officerSentence, type LicenceNoticeMember, type TrainingOfficer,
} from '../licence-notice-content'
import { personalNotifHref, renderPersonalNotif } from '@/lib/notifications/render-personal'
import { supervisorNotificationHref } from '@/lib/notifications/supervisor-notification-href'
import { adminNotificationHref } from '@/lib/notifications/admin-notification-href'
import { DIRECTORY_TRAINING_OFFICER } from '../training-officer'
import { CONTACTS } from '@/lib/guard-guide/contacts'

// Wording of the licence notices (PR 2). Every quoted string is the one the plan fixes; the facts come from
// doc201_licence_notice_context.members (synthetic names and codes only).

const TODAY = '2026-11-14'
const DET = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
// The directory number (a placeholder unless NEXT_PUBLIC_GUARD_GUIDE_CONTACT_PHONES is set at build time).
const PHONE = DIRECTORY_TRAINING_OFFICER.phone!
const TEL = `tel:${CONTACTS.find((c) => c.id === 'training-officer')!.phones[0].e164}`
const OFFICER: TrainingOfficer = { name: null, phone: PHONE }
const OFFICER_LINE = `Contact the training officer (${PHONE}) for assistance.`

const member = (over: Partial<LicenceNoticeMember> = {}): LicenceNoticeMember => ({
  employeeId: 'e1', guardName: 'Cruz, Ana', guardCode: 'EW-0012', detachmentName: 'Alpha Post', licenceExpiryDate: '2026-11-03', ...over,
})
const input = (over: Partial<Parameters<typeof buildLicenceNoticeContent>[0]> = {}) => ({
  stage: 'expired' as const, role: 'supervisor' as const, members: [member()], today: TODAY, detachmentId: DET as string | null,
  officer: OFFICER, lineup: true, ...over,
})

const RENEWED_GUARD =
  'send a photo of the renewed licence in My Documents and give the hard copy of the LESP documents to the office (the office keeps it).'
const RENEWED_SUP =
  'file a photo of the renewed licence from the Licences list and have the guard give the hard copy of the LESP documents to the office (the office keeps it).'

describe('kinds', () => {
  it('personal + supervisor share a key per stage, HR has its own', () => {
    expect(LICENCE_NOTICE_KEYS.guard).toEqual({ expiring: 'doc201.licence_expiring', expired: 'doc201.licence_expired' })
    expect(LICENCE_NOTICE_KEYS.supervisor).toEqual({ ...LICENCE_NOTICE_KEYS.guard, expired_on_duty: 'doc201.licence_expired_on_duty' })
    expect(LICENCE_NOTICE_KEYS.hr).toEqual({
      expiring: 'doc201.licence_expiring_no_supervisor', expired: 'doc201.licence_expired_no_supervisor',
      expired_on_duty: 'doc201.licence_expired_on_duty_no_supervisor',
    })
  })
  it('the guard has no on-duty kind', () => {
    expect(LICENCE_NOTICE_KEYS.guard.expired_on_duty).toBeUndefined()
  })
})

describe('expired_on_duty notices (the daily note to supervisors / HR)', () => {
  const onDuty = (over: Partial<Parameters<typeof buildLicenceNoticeContent>[0]> = {}) =>
    buildLicenceNoticeContent(input({ stage: 'expired_on_duty', lineup: false, ...over }))
  it('supervisor: plural title, dated and no-date lines, "still on duty" closing and no renewal sentence', () => {
    const c = onDuty({ members: [member(), member({ employeeId: 'e2', guardName: 'Nene, Tito', guardCode: 'EW-0013', licenceExpiryDate: null })] })
    expect(c.title).toBe('2 people on duty with an expired security licence')
    expect(c.body).toBe(
      '• Cruz, Ana (EW-0012) — expired 3 Nov 2026 (11 days ago)\n• Nene, Tito (EW-0013) — no licence date on file\n\n' +
      `They are still on duty. Renew the licence or take them off duty. ${OFFICER_LINE}`)
    expect(c.body).not.toContain('already renewed')
  })
  it('one person is singular; HR gets the no-supervisor prefix and the detachment', () => {
    const c = onDuty({ role: 'hr', detachmentId: null })
    expect(c.title).toBe('No supervisor: 1 person on duty with an expired security licence')
    expect(c.body).toContain('• Cruz, Ana (EW-0012) — expired 3 Nov 2026 (11 days ago) · Alpha Post')
  })
  it('the in-app body stays under the 2,000-character limit with 200 members', () => {
    const many = Array.from({ length: 200 }, (_, n) => member({ employeeId: `e${n}`, guardName: `Guard ${n}`, guardCode: `EW-${n}` }))
    expect(onDuty({ members: many }).body.length).toBeLessThanOrEqual(2000)
  })
})

describe('officerSentence', () => {
  it('names the officer and the number', () => {
    // pii-ok: synthetic officer number for the wording test
    expect(officerSentence({ name: 'Ana Reyes', phone: '0917 000 0000' })).toBe('Contact the training officer, Ana Reyes (0917 000 0000), for assistance.')
  })
  it('number only, then the office when nothing is known', () => {
    expect(officerSentence(OFFICER)).toBe(OFFICER_LINE)
    expect(officerSentence({ name: null, phone: null })).toBe('Contact the office for assistance.')
    expect(officerSentence({ name: 'Ana Reyes', phone: null })).toBe('Contact the office for assistance.')
  })
})

describe('guard notices', () => {
  it('expired: exact title and body', () => {
    const c = buildLicenceNoticeContent(input({ role: 'guard', members: [member()] }))
    expect(c.title).toBe('Your security licence has expired')
    expect(c.body).toBe(
      'Your security licence expired on 3 Nov 2026. You cannot continue duty until the licence is processed. ' +
      `${OFFICER_LINE} ` +
      'If your licence is already renewed: send a photo of the renewed licence in My Documents and give the hard copy of the LESP documents to the office (the office keeps it).',
    )
    expect(c.href).toBe('/dashboard/documents')
    expect(c.emailSubject).toBe(c.title)
  })

  it('expiring: the date is in the title, today says "expires today"', () => {
    const c = buildLicenceNoticeContent(input({ stage: 'expiring', role: 'guard', members: [member({ licenceExpiryDate: '2026-12-14' })] }))
    expect(c.title).toBe('Your security licence expires on 14 Dec 2026')
    expect(c.body.startsWith("Renew it now so you don't have to come off duty.")).toBe(true)
    expect(c.body.endsWith(`Once renewed: ${RENEWED_GUARD}`)).toBe(true)
    const t = buildLicenceNoticeContent(input({ stage: 'expiring', role: 'guard', members: [member({ licenceExpiryDate: TODAY })] }))
    expect(t.title).toBe('Your security licence expires today')
  })

  it('never throws without a member', () => {
    const c = buildLicenceNoticeContent(input({ role: 'guard', members: [] }))
    expect(c.title).toBe('Your security licence has expired')
    expect(c.body).toContain('LESP documents')
  })
})

describe('supervisor notices', () => {
  const two = [
    member({ employeeId: 'e2', guardName: 'Rodel, Ben', guardCode: 'EW-0044', licenceExpiryDate: '2026-11-05' }),
    member({ employeeId: 'e1', guardName: 'Cruz, Ana', guardCode: 'EW-0012', licenceExpiryDate: '2026-11-03' }),
  ]

  it('expired: plural title, lines sorted by expiry then name, then the closing sentences', () => {
    const c = buildLicenceNoticeContent(input({ members: two }))
    expect(c.title).toBe('2 guards with an expired security licence')
    const lines = c.body.split('\n')
    expect(lines[0]).toBe('• Cruz, Ana (EW-0012) — expired 3 Nov 2026 (11 days ago)')
    expect(lines[1]).toBe('• Rodel, Ben (EW-0044) — expired 5 Nov 2026 (9 days ago)')
    expect(c.body).toContain('They cannot continue duty until the licence is processed.')
    expect(c.body).toContain(OFFICER_LINE)
    expect(c.body.endsWith(`If a licence is already renewed: ${RENEWED_SUP}`)).toBe(true)
  })

  it('same expiry date sorts by name', () => {
    const c = buildLicenceNoticeContent(input({
      members: [member({ employeeId: 'b', guardName: 'Zara', guardCode: null }), member({ employeeId: 'a', guardName: 'Abel', guardCode: null })],
    }))
    const lines = c.body.split('\n')
    expect(lines[0].startsWith('• Abel —')).toBe(true)
    expect(lines[1].startsWith('• Zara —')).toBe(true)
  })

  it('one guard is singular', () => {
    expect(buildLicenceNoticeContent(input()).title).toBe('1 guard with an expired security licence')
  })

  it('links to the Licences list of the detachment, expired window', () => {
    expect(buildLicenceNoticeContent(input()).href).toBe(`/dashboard/supervisors-portal/expiring-files?tab=licences&det=${DET}&window=expired&pending=0`)
    expect(buildLicenceNoticeContent(input({ stage: 'expiring' })).href).toBe(`/dashboard/supervisors-portal/expiring-files?tab=licences&det=${DET}&window=30&pending=0`)
  })

  it('a lineup = false row is "N more" and opens "New this week:"', () => {
    const one = buildLicenceNoticeContent(input({ lineup: false }))
    expect(one.title).toBe('1 more guard with an expired security licence')
    expect(one.body.startsWith('New this week:')).toBe(true)
    const many = buildLicenceNoticeContent(input({ lineup: false, members: two }))
    expect(many.title).toBe('2 more guards with an expired security licence')
    const full = buildLicenceNoticeContent(input({ lineup: true, members: two }))
    expect(full.body.startsWith('New this week:')).toBe(false)
  })

  it('expiring: heads-up wording with today and future dates', () => {
    const c = buildLicenceNoticeContent(input({
      stage: 'expiring', lineup: false,
      members: [member({ licenceExpiryDate: TODAY }), member({ employeeId: 'e3', guardName: 'Dela Cruz, Jo', guardCode: 'EW-0100', licenceExpiryDate: '2026-12-14' })],
    }))
    expect(c.title).toBe('2 guards with a security licence about to expire')
    expect(c.body).toContain('• Cruz, Ana (EW-0012) — expires today')
    expect(c.body).toContain('• Dela Cruz, Jo (EW-0100) — expires 14 Dec 2026 (in 30 days)')
    expect(c.body.startsWith('New this week:')).toBe(false)
  })

  it('120 members: the in-app body fits 2,000 characters and says how many are left; the email lists everyone', () => {
    const many = Array.from({ length: 120 }, (_, i) => member({
      employeeId: `e${i}`, guardName: `Guard, Number ${String(i).padStart(3, '0')}`, guardCode: `EW-${String(i).padStart(4, '0')}`, licenceExpiryDate: '2026-10-01',
    }))
    const c = buildLicenceNoticeContent(input({ members: many }))
    expect(c.body.length).toBeLessThanOrEqual(2000)
    const m = /…and (\d+) more — see the Licences list\./.exec(c.body)
    expect(m).not.toBeNull()
    const shown = c.body.split('\n').filter((l) => l.startsWith('• ')).length
    expect(shown + Number(m![1])).toBe(120)
    expect(c.title.length).toBeLessThanOrEqual(200)
    expect(c.body).toContain('If a licence is already renewed:')
    const html = c.emailHtml('https://app.example.test')
    for (let i = 0; i < 120; i++) expect(html).toContain(`Guard, Number ${String(i).padStart(3, '0')}`)
  })

  it('email lines carry no relative day count; the in-app body does', () => {
    const c = buildLicenceNoticeContent(input())
    expect(c.body).toContain('(11 days ago)')
    const html = c.emailHtml('https://app.example.test')
    expect(html).toContain('Cruz, Ana (EW-0012) — expired 3 Nov 2026')
    expect(html).not.toMatch(/days? ago/)
    expect(html).not.toMatch(/\(in \d+ days?\)/)
  })

  it('a singular day count', () => {
    const c = buildLicenceNoticeContent(input({ members: [member({ licenceExpiryDate: '2026-11-13' })] }))
    expect(c.body).toContain('(1 day ago)')
  })
})

describe('HR notices', () => {
  it('prefix, detachment on each line and the admin list link', () => {
    const c = buildLicenceNoticeContent(input({
      role: 'hr', detachmentId: null,
      members: [member(), member({ employeeId: 'e9', guardName: 'Santos, Lia', guardCode: 'EW-0099', detachmentName: null, licenceExpiryDate: '2026-11-04' })],
    }))
    expect(c.title).toBe('No supervisor: 2 guards with an expired security licence')
    expect(c.body).toContain('• Cruz, Ana (EW-0012) — expired 3 Nov 2026 (11 days ago) · Alpha Post')
    expect(c.body).toContain('• Santos, Lia (EW-0099) — expired 4 Nov 2026 (10 days ago) · No detachment')
    expect(c.href).toBe('/dashboard/admin/deployment/expiring-files?tab=licences&window=expired&pending=0')
    expect(buildLicenceNoticeContent(input({ role: 'hr', detachmentId: null, stage: 'expiring' })).href)
      .toBe('/dashboard/admin/deployment/expiring-files?tab=licences&window=30&pending=0')
  })

  it('lineup = false keeps the prefix', () => {
    const c = buildLicenceNoticeContent(input({ role: 'hr', detachmentId: null, lineup: false }))
    expect(c.title).toBe('No supervisor: 1 more guard with an expired security licence')
  })
})

describe('email HTML', () => {
  it('escapes names and links the phone as tel:+63…', () => {
    const c = buildLicenceNoticeContent(input({ members: [member({ guardName: '<b>Evil</b> & Co' })] }))
    const html = c.emailHtml('https://app.example.test')
    expect(html).not.toContain('<b>Evil</b>')
    expect(html).toContain('&lt;b&gt;Evil&lt;/b&gt; &amp; Co')
    expect(html).toContain(`<a href="${TEL}">${PHONE}</a>`)
  })

  it('the Open in the app button needs an app url and uses the list link', () => {
    const c = buildLicenceNoticeContent(input())
    expect(c.emailHtml(null)).not.toContain('Open in the app')
    expect(c.emailHtml('https://app.example.test/')).toContain(`https://app.example.test/dashboard/supervisors-portal/expiring-files?tab=licences&amp;det=${DET}`)
  })

  it('no phone: no tel link', () => {
    const c = buildLicenceNoticeContent(input({ role: 'guard', officer: { name: null, phone: null } }))
    expect(c.emailHtml(null)).not.toContain('tel:')
    expect(c.body).toContain('Contact the office for assistance.')
  })
})

describe('inbox rendering of the kinds', () => {
  it('render-personal uses the stored title and body, else a generic line', () => {
    expect(renderPersonalNotif('doc201.licence_expired', { title: 'T', body: 'B' }, {} as never)).toEqual({ title: 'T', body: 'B' })
    expect(renderPersonalNotif('doc201.licence_expired', {}, {} as never)).toEqual({ title: 'Your security licence has expired', body: '' })
    expect(renderPersonalNotif('doc201.licence_expiring', {}, {} as never)).toEqual({ title: 'Your security licence is about to expire', body: '' })
  })

  it('personal href trusts only a local path, default Documents', () => {
    expect(personalNotifHref('doc201.licence_expired', { href: '/dashboard/documents' }, null, null, false)).toBe('/dashboard/documents')
    expect(personalNotifHref('doc201.licence_expired', { href: 'https://evil.example/x' }, null, null, false)).toBe('/dashboard/documents')
    expect(personalNotifHref('doc201.licence_expiring', {}, null, null, false)).toBe('/dashboard/documents')
  })

  it('supervisor href: the payload link when local, else the list', () => {
    const own = '/dashboard/supervisors-portal/expiring-files?tab=licences&det=x&window=expired&pending=0'
    expect(supervisorNotificationHref('doc201.licence_expired', 'Deployment', { href: own }, DET)).toBe(own)
    expect(supervisorNotificationHref('doc201.licence_expired', 'Deployment', { href: '//evil.example' }, DET))
      .toBe(`/dashboard/supervisors-portal/expiring-files?tab=licences&det=${DET}&window=expired&pending=0`)
    expect(supervisorNotificationHref('doc201.licence_expiring', 'Deployment', null, null))
      .toBe('/dashboard/supervisors-portal/expiring-files?tab=licences&window=30&pending=0')
  })

  it('admin href: the payload link when local, else the HR list', () => {
    const own = '/dashboard/admin/deployment/expiring-files?tab=licences&window=expired&pending=0'
    expect(adminNotificationHref('doc201.licence_expired_no_supervisor', 'Deployment', { href: own })).toBe(own)
    expect(adminNotificationHref('doc201.licence_expired_no_supervisor', 'Deployment', { href: 'https://evil.example' })).toBe(own)
    expect(adminNotificationHref('doc201.licence_expiring_no_supervisor', 'Deployment', {}))
      .toBe('/dashboard/admin/deployment/expiring-files?tab=licences&window=30&pending=0')
  })
})
