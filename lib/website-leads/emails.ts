// lib/website-leads/emails.ts — pure HTML builders for lead alert + digest
// emails and outbound proposal cover emails. Inline styles only (mirrors
// lib/email.ts). No IO.
import type { LeadFunnel } from '@/lib/website-leads/recipients'
import type { LeadDigest, DigestLine } from '@/lib/website-leads/digest'
import { PROPOSAL_LOGO_URL, type ProposalSignatory } from '@/lib/website-leads/proposal-signatory'
import { proposalContactMobile, proposalReplyTo } from '@/lib/website-leads/proposal-contact'
import { applicantStatusLabel, type ApplicantLang } from './applicant-status'
import type { ApplicationStatus } from './transitions'

const FUNNEL_LABEL: Record<LeadFunnel, string> = { inquiry: 'Client Leads', application: 'HR Leads' }
const TAB: Record<LeadFunnel, string> = { inquiry: 'inquiries', application: 'applications' }

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export function leadInboxUrl(funnel: LeadFunnel, id: string, appUrl: string): string {
  return `${appUrl}/dashboard/admin/website-leads?tab=${TAB[funnel]}&row=${id}`
}

function button(href: string, text: string): string {
  return `<a href="${href}" style="display:inline-block;background:#b91c1c;color:#fff;text-decoration:none;` +
    `padding:9px 16px;border-radius:6px;font-weight:600;font-size:14px">${esc(text)}</a>`
}

export type InstantLead = {
  id: string
  company?: string; contactPerson?: string; numGuards?: number | null; detail?: string | null // inquiry
  fullName?: string; mobile?: string; position?: string | null; experience?: string | null     // application
  source?: string | null
}

export function instantLeadEmail(funnel: LeadFunnel, lead: InstantLead, appUrl: string): { subject: string; html: string } {
  const url = leadInboxUrl(funnel, lead.id, appUrl)
  const rows: [string, string][] = []
  let name: string
  if (funnel === 'inquiry') {
    name = lead.company || 'Unknown company'
    if (lead.contactPerson) rows.push(['Contact', lead.contactPerson])
    if (lead.numGuards != null) rows.push(['Guards needed', String(lead.numGuards)])
    if (lead.detail) rows.push(['Site details', lead.detail])
  } else {
    name = lead.fullName || 'Applicant'
    if (lead.position) rows.push(['Position', lead.position])
    if (lead.mobile) rows.push(['Mobile', lead.mobile])
    if (lead.experience) rows.push(['Experience', lead.experience])
  }
  if (lead.source) rows.push(['Source', lead.source])

  const subject = funnel === 'inquiry'
    ? `New website inquiry — ${name}${lead.numGuards != null ? ` (${lead.numGuards} guards)` : ''}`
    : `New job application — ${name}${lead.position ? ` (${lead.position})` : ''}`

  const tableRows = rows.map(([k, v]) =>
    `<tr><td style="padding:4px 12px 4px 0;color:#6b7280;font-size:13px;white-space:nowrap">${esc(k)}</td>` +
    `<td style="padding:4px 0;color:#111827;font-size:14px">${esc(v)}</td></tr>`).join('')

  const html =
    `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:560px">` +
    `<h2 style="color:#b91c1c;margin:0 0 4px">${esc(FUNNEL_LABEL[funnel])} — new lead</h2>` +
    `<p style="margin:0 0 12px;color:#374151;font-size:15px"><strong>${esc(name)}</strong></p>` +
    `<table style="border-collapse:collapse;margin-bottom:16px">${tableRows}</table>` +
    `<p style="margin:0">${button(url, 'Open in the leads inbox →')}</p>` +
    `<p style="margin:16px 0 0;color:#9ca3af;font-size:12px">Eaglewatch operations · eaglewatch.ph lead alert</p>` +
    `</div>`
  return { subject, html }
}

function lineList(funnel: LeadFunnel, lines: DigestLine[], appUrl: string, idleLabel?: boolean): string {
  if (lines.length === 0) return ''
  return '<ul style="margin:4px 0 12px;padding-left:18px">' + lines.map((l) => {
    const meta = idleLabel ? ` <span style="color:#9ca3af">· idle ${l.idleDays}d · ${esc(l.status)}</span>`
      : l.sub ? ` <span style="color:#9ca3af">· ${esc(l.sub)}</span>` : ''
    return `<li style="margin:2px 0;font-size:14px"><a href="${leadInboxUrl(funnel, l.id, appUrl)}" ` +
      `style="color:#1d4ed8;text-decoration:none">${esc(l.label)}</a>${meta}</li>`
  }).join('') + '</ul>'
}

function section(title: string, body: string): string {
  if (!body) return ''
  return `<h3 style="margin:14px 0 2px;font-size:14px;color:#374151">${esc(title)}</h3>${body}`
}

export function digestEmail(
  funnel: LeadFunnel, digest: LeadDigest, appUrl: string, range: { since: string; now: string },
): { subject: string; html: string } {
  const label = FUNNEL_LABEL[funnel]
  const wonTitle = funnel === 'inquiry' ? 'Won' : 'Hired'
  const lostTitle = funnel === 'inquiry' ? 'Lost' : 'Rejected'
  const subject = `Eaglewatch — ${label} digest (` +
    `${digest.newLeads.length} new, ${digest.won.length} ${wonTitle.toLowerCase()}, ${digest.stale.length} stale)`

  const stageStrip = digest.openByStage.length
    ? `<p style="margin:0 0 8px;color:#6b7280;font-size:13px">Open: ` +
      digest.openByStage.map((s) => `${esc(s.status)} ${s.count}`).join(' · ') + `</p>`
    : ''

  const html =
    `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:560px">` +
    `<h2 style="color:#b91c1c;margin:0 0 2px">${esc(label)} digest</h2>` +
    `<p style="margin:0 0 8px;color:#9ca3af;font-size:12px">${esc(range.since)} → ${esc(range.now)} (PHT)</p>` +
    stageStrip +
    section('New', lineList(funnel, digest.newLeads, appUrl)) +
    section(wonTitle, lineList(funnel, digest.won, appUrl)) +
    section(lostTitle, lineList(funnel, digest.lost, appUrl)) +
    section('⚠ Needs follow-up (stale)', lineList(funnel, digest.stale, appUrl, true)) +
    `<p style="margin:16px 0 0">${button(`${appUrl}/dashboard/admin/website-leads?tab=${TAB[funnel]}`, 'Open the leads inbox →')}</p>` +
    `</div>`
  return { subject, html }
}

/**
 * Build the outbound cover email sent to the prospect alongside the proposal PDF.
 * Branded navy header — the logo loads from the public marketing site, with the
 * white agency name as a graceful fallback when the mail app blocks images. The
 * body has a "Schedule a site survey" mailto button (pre-addressed to the reply-to
 * inbox with a pre-filled subject) plus reply / call fallbacks. Pure — no IO. The
 * caller attaches the rendered PDF and sets the reply-to address, and supplies the
 * signature block (name + title come from settings — see
 * getProposalSignatory in proposal-signatory-server.ts); a blank name is skipped.
 */
export function proposalEmail(args: {
  company: string
  contactPerson: string
  signatory: ProposalSignatory
}): { subject: string; html: string } {
  const subject = `Eaglewatch Security Services — Proposal for ${args.company}`
  const company = esc(args.company)
  const contact = esc(args.contactPerson)
  const signatoryName = args.signatory.name.trim()
  const logoSrc = PROPOSAL_LOGO_URL
  // "Schedule a site survey" button → mailto the reply-to inbox(es), subject pre-filled.
  const replyTo = proposalReplyTo()
  const mobile = proposalContactMobile()
  const surveyTo = replyTo[0] ?? ''
  const surveyCc = replyTo.slice(1).join(',')
  const surveySubject = encodeURIComponent(`Site survey request — ${args.company}`)
  const surveyHref = `mailto:${surveyTo}?${surveyCc ? `cc=${surveyCc}&` : ''}subject=${surveySubject}`

  const html =
    `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:600px;margin:0 auto;color:#1e293b">` +
    // Navy header band — table + bgcolor for cross-client background reliability
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">` +
      `<tr><td bgcolor="#0b2545" style="background-color:#0b2545;padding:16px 20px;border-radius:8px 8px 0 0">` +
        `<table role="presentation" cellpadding="0" cellspacing="0"><tr>` +
          `<td style="padding-right:12px;vertical-align:middle">` +
            `<div style="background:#ffffff;border-radius:6px;padding:5px;line-height:0;font-size:0">` +
              `<img src="${logoSrc}" width="40" height="38" alt="Eaglewatch Security Services" style="display:block;border:0"/>` +
            `</div>` +
          `</td>` +
          `<td style="vertical-align:middle">` +
            `<div style="color:#ffffff;font-weight:700;font-size:16px;letter-spacing:0.3px">EAGLEWATCH SECURITY SERVICES</div>` +
            `<div style="color:#cbd5e1;font-size:11px;margin-top:2px">Licensed Private Security Agency · PADPAO Member · DOLE / PNP-SOSIA Compliant</div>` +
          `</td>` +
        `</tr></table>` +
      `</td></tr>` +
    `</table>` +
    // Body
    `<div style="border:1px solid #e5e7eb;border-top:none;border-radius:0 0 8px 8px;padding:24px">` +
      `<p style="margin:0 0 16px;font-size:15px">Dear ${contact},</p>` +
      `<p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#374151">` +
        `Thank you for your interest in Eaglewatch Security Services. Please find attached our proposal for security guard services for <strong>${company}</strong> based on your inquiry.` +
      `</p>` +
      `<p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#374151">` +
        `We would be glad to arrange a site survey and to answer any questions you may have.` +
      `</p>` +
      `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 12px"><tr>` +
        `<td bgcolor="#0b2545" style="background-color:#0b2545;border-radius:6px">` +
          `<a href="${surveyHref}" style="display:inline-block;padding:11px 22px;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600">Schedule a site survey &rarr;</a>` +
        `</td>` +
      `</tr></table>` +
      `<p style="margin:0 0 18px;font-size:13px;line-height:1.6;color:#6b7280">` +
        `Or simply reply to this email, or call / text us at ${mobile}.` +
      `</p>` +
      `<p style="margin:0 0 4px;font-size:14px;color:#374151">Respectfully yours,</p>` +
      (signatoryName !== ''
        ? `<p style="margin:0 0 2px;font-size:14px;font-weight:600;color:#0b2545">${esc(signatoryName)}</p>`
        : '') +
      `<p style="margin:0 0 2px;font-size:13px;color:#6b7280">${esc(args.signatory.title)}</p>` +
      `<p style="margin:0 0 20px;font-size:13px;color:#6b7280">Eaglewatch Security Services</p>` +
      `<p style="margin:0;padding-top:12px;border-top:1px solid #eef2f7;font-size:11px;color:#9ca3af">` +
        `Eaglewatch Security Services · ${mobile} · eaglewatch.ph` +
      `</p>` +
    `</div>` +
    `</div>`

  return { subject, html }
}

export function surveyReminderEmail(args: {
  company: string
  contactPerson: string | null
  date: string
  note: string | null
  daysUntil: number
  inboxUrl: string
}): { subject: string; html: string } {
  const whenLine = args.daysUntil === 0 ? 'today' : args.daysUntil === 1 ? 'tomorrow' : `in ${args.daysUntil} days`
  const subject = `Site survey reminder — ${args.company} (${args.date})`
  const html =
    `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:600px;margin:0 auto;color:#1e293b">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">` +
    `<tr><td bgcolor="#0b2545" style="background-color:#0b2545;padding:16px 20px;border-radius:8px 8px 0 0">` +
    `<div style="color:#ffffff;font-weight:700;font-size:16px;letter-spacing:0.3px">EAGLEWATCH SECURITY SERVICES</div>` +
    `<div style="color:#cbd5e1;font-size:11px;margin-top:2px">Site survey reminder</div>` +
    `</td></tr></table>` +
    `<div style="border:1px solid #e5e7eb;border-top:none;border-radius:0 0 8px 8px;padding:24px">` +
    `<p style="margin:0 0 12px;font-size:15px">A site survey is scheduled <strong>${whenLine}</strong>.</p>` +
    `<table role="presentation" cellpadding="0" cellspacing="0" style="font-size:14px;margin:0 0 16px">` +
    `<tr><td style="padding:2px 12px 2px 0;color:#64748b">Client</td><td style="padding:2px 0;font-weight:600">${esc(args.company)}</td></tr>` +
    (args.contactPerson ? `<tr><td style="padding:2px 12px 2px 0;color:#64748b">Contact</td><td style="padding:2px 0">${esc(args.contactPerson)}</td></tr>` : '') +
    `<tr><td style="padding:2px 12px 2px 0;color:#64748b">Date</td><td style="padding:2px 0;font-weight:600">${esc(args.date)}</td></tr>` +
    (args.note ? `<tr><td style="padding:2px 12px 2px 0;color:#64748b;vertical-align:top">Note</td><td style="padding:2px 0;white-space:pre-wrap">${esc(args.note)}</td></tr>` : '') +
    `</table>` +
    `<table role="presentation" cellpadding="0" cellspacing="0"><tr><td bgcolor="#0b2545" style="background-color:#0b2545;border-radius:6px">` +
    `<a href="${args.inboxUrl}" style="display:inline-block;padding:9px 16px;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px">Open inquiry →</a>` +
    `</td></tr></table>` +
    `<p style="border-top:1px solid #eef2f7;margin:20px 0 0;padding-top:12px;color:#94a3b8;font-size:12px">An .ics calendar invite is attached.</p>` +
    `</div></div>`
  return { subject, html }
}

/**
 * Build the applicant-facing status-change email sent when their application
 * reaches a milestone (interview / hired / rejected). Branded navy header —
 * mirrors proposalEmail's style (inline styles, no IO). The caller sends via
 * Resend with the reply-to inbox address.
 */
export function applicantStatusChangeEmail(args: {
  fullName: string
  statusKey: ApplicationStatus
  lang: ApplicantLang
  statusUrl: string
}): { subject: string; html: string } {
  const label = applicantStatusLabel(args.statusKey, args.lang) // { status, nextStep }
  const name = esc(args.fullName)
  const status = esc(label.status)
  const nextStep = esc(label.nextStep)
  const url = esc(args.statusUrl)
  const subject = `Eaglewatch — application update: ${label.status}`
  // Navy header band — same #0b2545 + table-bgcolor pattern used in proposalEmail.
  const html =
    `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1e293b">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">` +
      `<tr><td bgcolor="#0b2545" style="background-color:#0b2545;padding:16px 20px;border-radius:8px 8px 0 0">` +
        `<div style="color:#ffffff;font-weight:700;font-size:16px;letter-spacing:0.3px">EAGLEWATCH SECURITY SERVICES</div>` +
        `<div style="color:#cbd5e1;font-size:11px;margin-top:2px">Licensed Private Security Agency · PADPAO Member · DOLE / PNP-SOSIA Compliant</div>` +
      `</td></tr>` +
    `</table>` +
    `<div style="border:1px solid #e5e7eb;border-top:none;border-radius:0 0 8px 8px;padding:24px">` +
      `<p style="margin:0 0 12px;font-size:15px">Dear ${name},</p>` +
      `<p style="margin:0 0 8px;font-size:14px;line-height:1.6;color:#374151">` +
        `Your application status is now: <strong>${status}</strong>.` +
      `</p>` +
      `<p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#374151">${nextStep}</p>` +
      `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 12px"><tr>` +
        `<td bgcolor="#0b2545" style="background-color:#0b2545;border-radius:6px">` +
          `<a href="${url}" style="display:inline-block;padding:11px 22px;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600">View your application status &rarr;</a>` +
        `</td>` +
      `</tr></table>` +
      `<p style="margin:0;padding-top:12px;border-top:1px solid #eef2f7;font-size:11px;color:#9ca3af">` +
        `This is an automated update. Please do not reply to this email. Eaglewatch Security Services · eaglewatch.ph` +
      `</p>` +
    `</div>` +
    `</div>`
  return { subject, html }
}
