// Pure HTML builder for the Critical Incident notification email.
//
// Kept out of `lib/email.ts` (which owns the Resend IO) so the markup is
// unit-testable and so the send path stays a thin transport wrapper.
//
// Email-client constraints this file works under:
//  - inline CSS only (Gmail strips <style> blocks; no external stylesheets)
//  - layout via <table role="presentation"> + bgcolor, not flex/grid
//  - every colour is a literal hex — no CSS variables, no Tailwind classes
//  - all interpolated values are HTML-escaped (narrative text is user-authored)

import { INCIDENT_RATING_SCALES, RISK_BAND_HEX, type RiskCategory } from '@/types/reports'
import { INCIDENT_NARRATIVE_QUESTIONS, type IncidentNarrative } from '@/lib/reports/incident-summary'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

/** Public logo on the marketing site. Mirrors `PROPOSAL_LOGO_URL`
 *  (lib/website-leads/proposal-signatory.ts) — email clients need an
 *  absolute, publicly-reachable URL, so the app's local /logo.png can't be used. */
export const EAGLEWATCH_LOGO_URL = 'https://eaglewatch.ph/logo.png'

/** Navy used by the agency's outbound mail (matches the proposal cover email). */
const BRAND_NAVY = '#0b2545'

/** Inline photos are capped so a photo-heavy incident doesn't produce an
 *  unscrollable email; the rest stay a click away in the full report. */
export const MAX_INLINE_PHOTOS = 8

/** Colour band per risk category. Shared with the in-app incident header so the
 *  report reads as one document in both places — see RISK_BAND_HEX. */
export const RISK_BAND_COLORS = RISK_BAND_HEX

const RISK_BAND_FALLBACK = '#334155'

/** Full label per category, echoing the in-app RISK_CATEGORY_LABELS wording. */
const RISK_BAND_LABELS: Record<RiskCategory, string> = {
  blue: 'CODE BLUE — HIGHLY CRITICAL',
  red: 'CODE RED — HIGH RISK',
  orange: 'CODE ORANGE — MEDIUM RISK',
  green: 'CODE GREEN — LOW RISK',
}

const RISK_KEYS: RiskCategory[] = ['blue', 'red', 'orange', 'green']

/** Upper bound of the three assessment scales (RatingSelector renders 1..10). */
export const RATING_SCALE_MAX = 10

/**
 * Recover the risk category from a raw `risk_category` value.
 *
 * Tolerates the decorated forms the diagnostic paths pass in (the Settings
 * test-copy send prefixes `[TEST] `), so a test copy still renders a band
 * instead of falling back to grey. Returns null when nothing matches.
 */
export function resolveRiskKey(raw: string | null | undefined): RiskCategory | null {
  const s = (raw ?? '').toLowerCase()
  if (!s) return null
  const exact = RISK_KEYS.find((k) => k === s.trim())
  if (exact) return exact
  return RISK_KEYS.find((k) => new RegExp(`\\b${k}\\b`).test(s)) ?? null
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Escape + keep the author's line breaks (phones submit CRLF; collapse to one break). */
function escapeMultiline(s: string): string {
  return escapeHtml(s.replace(/\r\n?/g, '\n')).replace(/\n/g, '<br/>')
}

/** PHT medium date, e.g. "Aug 20, 2026". */
function fmtPHTDate(ts: string): string {
  return new Date(ts).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium' })
}

/** What the body shows of the incident's own files (incident-email-media.ts). */
export interface IncidentEmailMedia {
  /** Image sources of the photos shown: `cid:` references of the attached copies in a sent email, short-lived links in a preview. */
  photoUrls: string[]
  /** Photos beyond the inline limit. */
  photosMore: number
  /** Photos of the report that could not be put in this email; the shared report page shows them. */
  photosMissing: number
  /** Stored photo values that are not taken as this report's photos: the email never points to the shared page for them. */
  photosRefused: number
  videoCount: number
  /** The CCTV request form: `src` is its image when one is shown inline; 'missing' when it could not be attached. */
  cctvForm: { src: string | null } | 'missing' | null
}

export interface IncidentEmailTemplateArgs extends Partial<IncidentEmailMedia> {
  riskCategory: string
  incidentDate: string
  reportedAt?: string | null
  resolvedAt?: string | null
  locationName: string | null
  saName: string | null
  /** Classified incident type (e.g. "Robbery"). Rendered as the report title under the band. */
  incidentType?: string | null
  /** 1–10 assessment scales from the filing form. Null on incidents that predate the fields. */
  criticalityRating?: number | null
  agencyRating?: number | null
  guardRating?: number | null
  /** The 5W+H answers, rendered as one headed block per answered question. */
  narrative?: IncidentNarrative | null
  /** Investigation + follow-up — required on the filing form, each its own headed block. */
  investigationResult?: string | null
  actionsTaken?: string | null
  recommendation?: string | null
  /** Staff resolution notes, if any — a fourth follow-up block. */
  resolutionNotes?: string | null
  /** Optional detail rows — each is hidden when not on file. */
  incidentRef?: string | null
  timeSpentMins?: number | null
  latitude?: number | null
  longitude?: number | null
  /** Free-text note rendered above the narrative — the diagnostic sends use it
   *  for their "this is a test copy" preamble. Omitted on live sends. */
  summaryText?: string | null
  /** Authed in-app report page — the audit-trailed route for internal staff. */
  reportUrl: string
  /** No client address is on this email: a reader without the share link may be sent to the app report for the files. */
  staffOnly?: boolean
  /** CCTV toggles from the form; drive the "CCTV" section's status rows. */
  cctvRequested?: boolean | null
  cctvGivenToPolice?: boolean | null
  /** Public `/ci/share/<token>` link, present only when client contacts are on the email. */
  shareUrl?: string | null
  /** Expiry of `shareUrl`, rendered as a plain-language note under the button. */
  shareExpiresAt?: string | null
}

/** Subject line. Unchanged shape since the first version — owner mail filters key on it. */
export function buildIncidentEmailSubject(args: {
  riskCategory: string
  locationName: string | null
  incidentDate: string
}): string {
  const date = new Date(args.incidentDate).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' })
  return `[EAGLEWATCH] ${args.riskCategory.toUpperCase()} Incident — ${args.locationName ?? 'Unknown Location'} — ${date}`
}

function detailRow(label: string, value: string): string {
  return (
    `<tr>` +
    `<td style="padding:6px 12px 6px 0;color:#6b7280;font-size:13px;white-space:nowrap;vertical-align:top">${label}</td>` +
    `<td style="padding:6px 0;color:#111827;font-size:13px;font-weight:600">${value}</td>` +
    `</tr>`
  )
}

function sectionHeading(text: string): string {
  return `<h3 style="margin:22px 0 8px;font-size:12px;letter-spacing:0.6px;text-transform:uppercase;color:#6b7280;font-weight:700">${escapeHtml(text)}</h3>`
}

/** Solid-background call-to-action button (table+bgcolor for Outlook). */
function button(href: string, label: string, bg: string): string {
  return (
    `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0"><tr>` +
    `<td bgcolor="${bg}" style="background-color:${bg};border-radius:6px">` +
    `<a href="${escapeHtml(href)}" style="display:inline-block;padding:11px 22px;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600">${escapeHtml(label)}</a>` +
    `</td></tr></table>`
  )
}

/**
 * One assessment tile: label, big "N/10" figure, and the scale wording the
 * SA answered against. A missing rating renders an em dash so the reader can
 * tell "not answered" from a low score.
 */
function ratingTile(label: string, scale: string, value: number | null | undefined): string {
  const figure = value == null
    ? `<span style="color:#9ca3af">—</span>`
    : `${value}<span style="font-size:13px;color:#9ca3af;font-weight:600">/${RATING_SCALE_MAX}</span>`
  return (
    `<td width="33%" style="padding:0 4px;vertical-align:top">` +
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">` +
        `<tr><td bgcolor="#f8fafc" style="background-color:#f8fafc;border:1px solid #e5e7eb;border-radius:6px;padding:12px 8px;text-align:center">` +
          `<div style="font-size:11px;letter-spacing:0.5px;text-transform:uppercase;color:#6b7280;font-weight:700">${escapeHtml(label)}</div>` +
          `<div style="font-size:26px;line-height:1.2;font-weight:800;color:${BRAND_NAVY};margin:4px 0 2px">${figure}</div>` +
          `<div style="font-size:11px;color:#6b7280">${escapeHtml(scale)}</div>` +
        `</td></tr>` +
      `</table>` +
    `</td>`
  )
}

/**
 * One 5W+H block: a bold question heading in its own shaded cell with a
 * risk-coloured bar down the left, and the SA's answer beside it. Headings are
 * deliberately loud — the email is read on a phone by a client who scans for
 * WHO / WHAT / WHEN before anything else.
 */
function narrativeBlock(label: string, hint: string, text: string, bandColor: string): string {
  return (
    `<tr><td style="padding:0 0 8px">` +
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">` +
        `<tr>` +
          `<td width="5" bgcolor="${bandColor}" style="background-color:${bandColor};width:5px;border-radius:4px 0 0 4px"></td>` +
          `<td width="92" bgcolor="#f1f5f9" style="background-color:#f1f5f9;width:92px;padding:10px 10px 10px 12px;vertical-align:top">` +
            `<div style="font-size:15px;line-height:1.2;font-weight:800;letter-spacing:1px;color:${BRAND_NAVY}">${escapeHtml(label)}</div>` +
            `<div style="font-size:10px;line-height:1.3;color:#64748b;margin-top:3px">${escapeHtml(hint)}</div>` +
          `</td>` +
          `<td style="padding:10px 14px;font-size:14px;line-height:1.6;color:#1f2937;border:1px solid #e5e7eb;border-left:none;border-radius:0 4px 4px 0;vertical-align:top">${escapeMultiline(text)}</td>` +
        `</tr>` +
      `</table>` +
    `</td></tr>`
  )
}

/**
 * One follow-up block (Result of Investigation / Actions Taken /
 * Recommendation): a full-width bold heading strip with the risk-coloured bar,
 * and the text underneath. Stacked rather than side-by-side because the
 * headings are long and the answers are usually paragraphs.
 */
function followUpBlock(label: string, text: string, bandColor: string): string {
  return (
    `<tr><td style="padding:0 0 10px">` +
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">` +
        `<tr>` +
          `<td width="5" rowspan="2" bgcolor="${bandColor}" style="background-color:${bandColor};width:5px;border-radius:4px 0 0 4px"></td>` +
          `<td bgcolor="#f1f5f9" style="background-color:#f1f5f9;padding:8px 12px">` +
            `<div style="font-size:13px;line-height:1.3;font-weight:800;letter-spacing:0.8px;text-transform:uppercase;color:${BRAND_NAVY}">${escapeHtml(label)}</div>` +
          `</td>` +
        `</tr>` +
        `<tr>` +
          `<td style="padding:10px 14px;font-size:14px;line-height:1.6;color:#1f2937;border:1px solid #e5e7eb;border-left:none;border-top:none;border-radius:0 0 4px 0">${escapeMultiline(text)}</td>` +
        `</tr>` +
      `</table>` +
    `</td></tr>`
  )
}

/** True when the URL's path ends in an image extension — the CCTV form upload accepts `.pdf,image/*`. */
export function isImageUrl(url: string): boolean {
  if (/^data:image\//i.test(url)) return true
  const path = url.split(/[?#]/)[0]
  return /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(path)
}

/** Display order + headings for the three follow-up fields, matching the form labels. */
const FOLLOW_UP_FIELDS: ReadonlyArray<{ key: 'investigationResult' | 'actionsTaken' | 'recommendation' | 'resolutionNotes'; label: string }> = [
  { key: 'investigationResult', label: 'Result of Investigation' },
  { key: 'actionsTaken', label: 'Actions Taken' },
  { key: 'recommendation', label: 'Recommendation' },
  { key: 'resolutionNotes', label: 'Resolution Notes' },
]

/** Google Maps pin for the filed GPS fix. */
export function mapsUrl(lat: number, lng: number): string {
  return `https://www.google.com/maps?q=${lat},${lng}`
}

/**
 * Build the branded incident email body.
 *
 * Structure: navy masthead → risk colour band → incident-type title → detail
 * table → assessment tiles (criticality / agency / guard) → 5W+H narrative
 * blocks → investigation & follow-up blocks → CCTV (status rows + the attached
 * request form, shown inline when it is a photo) → inline photos → videos → links
 * (public share link first when present, since the client contacts on the
 * email can't open the authed one).
 */
export function buildIncidentEmailHtml(args: IncidentEmailTemplateArgs): string {
  const riskKey = resolveRiskKey(args.riskCategory)
  const bandColor = riskKey ? RISK_BAND_COLORS[riskKey] : RISK_BAND_FALLBACK
  const bandLabel = riskKey ? RISK_BAND_LABELS[riskKey] : args.riskCategory.toUpperCase()
  // The test-copy path decorates the category ("[TEST] red"); keep that marker
  // visible in the band so a test copy can never read as a live incident.
  const decorated = args.riskCategory.trim().toLowerCase() !== (riskKey ?? '')
    ? `${escapeHtml(args.riskCategory.toUpperCase())} · ${bandLabel}`
    : bandLabel

  // Incident type as the report's title. Falls back to a generic title so an
  // unclassified (legacy) incident still opens with a headline.
  const incidentType = args.incidentType?.trim() || null
  const titleHtml =
    `<div style="margin:0 0 14px">` +
      `<div style="font-size:11px;letter-spacing:0.6px;text-transform:uppercase;color:#6b7280;font-weight:700">Incident type</div>` +
      `<div style="font-size:22px;line-height:1.25;font-weight:800;color:${BRAND_NAVY};margin-top:2px">${escapeHtml(incidentType ?? 'Unclassified incident')}</div>` +
    `</div>`

  // Assessment tiles — omitted wholesale only when the incident predates the
  // three rating columns; a partially answered set still shows its dashes.
  const hasAnyRating = [args.criticalityRating, args.agencyRating, args.guardRating].some((v) => v != null)
  const assessmentHtml = !hasAnyRating ? '' :
    sectionHeading('Assessment') +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 -4px"><tr>` +
      ratingTile(INCIDENT_RATING_SCALES.criticality.label, INCIDENT_RATING_SCALES.criticality.scale, args.criticalityRating) +
      ratingTile(INCIDENT_RATING_SCALES.agency.label, INCIDENT_RATING_SCALES.agency.scale, args.agencyRating) +
      ratingTile(INCIDENT_RATING_SCALES.guard.label, INCIDENT_RATING_SCALES.guard.scale, args.guardRating) +
    `</tr></table>`

  // Optional free-text note (diagnostic preamble) above the narrative.
  const note = args.summaryText?.trim() || null
  const noteHtml = !note ? '' :
    sectionHeading('Summary') +
    `<p style="margin:0;font-size:14px;line-height:1.6;color:#374151">${escapeMultiline(note)}</p>`

  // 5W+H — one loud headed block per answered question, in the fixed order.
  const answered = INCIDENT_NARRATIVE_QUESTIONS
    .map((q) => ({ ...q, text: args.narrative?.[q.key]?.trim() || '' }))
    .filter((q) => q.text.length > 0)
  const narrativeHtml = answered.length > 0
    ? sectionHeading('Incident narrative (5W + H)') +
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">` +
        answered.map((q) => narrativeBlock(q.label, q.hint, q.text, bandColor)).join('') +
      `</table>`
    : (note ? '' :
      sectionHeading('Incident narrative (5W + H)') +
      `<p style="margin:0;font-size:13px;color:#9ca3af">No narrative was recorded for this incident.</p>`)

  // Investigation & follow-up — present fields only; omitted wholesale when
  // none were recorded (older incidents, or the deliverability test payload).
  const followUps = FOLLOW_UP_FIELDS
    .map((f) => ({ ...f, text: args[f.key]?.trim() || '' }))
    .filter((f) => f.text.length > 0)
  const followUpHtml = followUps.length === 0 ? '' :
    sectionHeading('Investigation & follow-up') +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">` +
      followUps.map((f) => followUpBlock(f.label, f.text, bandColor)).join('') +
    `</table>`

  // Where a reader goes for the incident's files: the share page, else (staff only) the app report. A client without a share link
  // is never sent to a page that needs a sign-in, and no file is ever linked at its storage address.
  const filesPage = args.shareUrl ?? (args.staffOnly ? args.reportUrl : null)
  const filesPageLabel = args.shareUrl ? 'on the shared report page' : 'in the full report'
  const textLink = (href: string, label: string) =>
    `<a href="${escapeHtml(href)}" style="color:${BRAND_NAVY};font-size:13px">${escapeHtml(label)} &rarr;</a>`
  /** A muted line about files that are not in this email, with the way to them: `page`, else whom to ask. */
  const elsewhere = (text: string, page = filesPage, pageLabel = filesPageLabel) =>
    `<p style="margin:4px 0 0;font-size:13px;color:#6b7280">${escapeHtml(text)}` +
    (page ? `. ${textLink(page, `View them ${pageLabel}`)}` : ' — please ask your Eagle Watch contact.') +
    `</p>`
  /** An inline image, opening `page` when there is one (by default the files page). */
  const image = (src: string, alt: string, style: string, page = filesPage) => {
    const img = `<img src="${escapeHtml(src)}" alt="${alt}" width="280" style="max-width:100%;height:auto;border-radius:6px;border:1px solid #e5e7eb;${style}" />`
    return page ? `<a href="${escapeHtml(page)}">${img}</a>` : img
  }

  // CCTV — the two toggles as status rows plus the request form itself, which travels as an attachment (an image form is also
  // shown under its own label). The share page does not show the form, so neither its picture nor a missing one is linked to it.
  const cctvForm = args.cctvForm ?? null
  const showCctv = cctvForm !== null || args.cctvRequested === true
  const yesNo = (v: boolean | null | undefined) => (v ? 'Yes' : 'No')
  const formNote = (text: string) => `<p style="margin:4px 0 0;font-size:12px;color:#6b7280">${text}</p>`
  const cctvFormHtml = cctvForm === null ? '' :
    `<div style="margin:10px 0 0">` +
      `<div style="font-size:12px;font-weight:700;letter-spacing:0.4px;text-transform:uppercase;color:${BRAND_NAVY};margin:0 0 6px">CCTV request form</div>` +
      (cctvForm === 'missing'
        ? formNote('The CCTV request form could not be attached. Please ask your Eagle Watch contact for it.')
        : (cctvForm.src ? image(cctvForm.src, 'CCTV request form', 'display:block', args.shareUrl ? null : filesPage) : '') +
          formNote('The CCTV request form is attached to this email.')) +
    `</div>`
  const cctvHtml = !showCctv ? '' :
    sectionHeading('CCTV') +
    `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse">` +
      detailRow('CCTV record requested', yesNo(args.cctvRequested)) +
      detailRow('Given to police', yesNo(args.cctvGivenToPolice)) +
    `</table>` +
    cctvFormHtml

  // Videos are never attached or embedded (too large, and no mail client plays them inline): they are on the files page.
  const videoCount = args.videoCount ?? 0
  const videosHtml = videoCount === 0 ? '' :
    sectionHeading('Videos') +
    (filesPage
      ? `<ul style="margin:0;padding-left:18px">` +
        Array.from({ length: videoCount }, (_, i) =>
          `<li style="margin:0 0 6px">${textLink(filesPage, videoCount > 1 ? `Video ${i + 1}` : 'Video')}</li>`).join('') +
        `</ul>`
      : elsewhere(`${videoCount} video(s) on file`))

  const photoUrls = args.photoUrls ?? []
  const inlinePhotos = photoUrls.slice(0, MAX_INLINE_PHOTOS)
  const morePhotos = photoUrls.length - inlinePhotos.length + (args.photosMore ?? 0)
  const missingPhotos = args.photosMissing ?? 0
  const refusedPhotos = args.photosRefused ?? 0
  const photoTotal = inlinePhotos.length + morePhotos + missingPhotos + refusedPhotos
  const photosHtml = photoTotal === 0 ? '' :
    sectionHeading(`Photos (${photoTotal})`) +
    (inlinePhotos.length === 0 ? '' : `<div>${inlinePhotos.map((u) => image(u, 'Incident photo', 'margin:0 8px 8px 0')).join('')}</div>`) +
    (morePhotos > 0 ? elsewhere(`+${morePhotos} more photo(s)`) : '') +
    (missingPhotos > 0 ? elsewhere(`${missingPhotos} photo(s) could not be attached`) : '') +
    (refusedPhotos > 0
      ? elsewhere(`${refusedPhotos} photo(s) could not be included`, args.staffOnly ? args.reportUrl : null, 'in the full report')
      : '')

  const shareHtml = !args.shareUrl ? '' :
    button(args.shareUrl, 'View the incident report →', bandColor) +
    `<p style="margin:2px 0 14px;font-size:12px;color:#6b7280">` +
    `Private, read-only link for client recipients — no sign-in needed` +
    (args.shareExpiresAt ? `. It expires on ${escapeHtml(fmtPHTDate(args.shareExpiresAt))}` : '') +
    `.</p>`

  return (
    `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:640px;margin:0 auto;color:#1e293b">` +
    // Masthead
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">` +
      `<tr><td bgcolor="${BRAND_NAVY}" style="background-color:${BRAND_NAVY};padding:16px 20px;border-radius:8px 8px 0 0">` +
        `<table role="presentation" cellpadding="0" cellspacing="0"><tr>` +
          `<td style="padding-right:12px;vertical-align:middle">` +
            `<div style="background:#ffffff;border-radius:6px;padding:5px;line-height:0;font-size:0">` +
              `<img src="${EAGLEWATCH_LOGO_URL}" width="40" height="38" alt="Eaglewatch Security Services" style="display:block;border:0"/>` +
            `</div>` +
          `</td>` +
          `<td style="vertical-align:middle">` +
            `<div style="color:#ffffff;font-weight:700;font-size:16px;letter-spacing:0.3px">EAGLEWATCH SECURITY SERVICES</div>` +
            `<div style="color:#cbd5e1;font-size:11px;margin-top:2px">Critical Incident Report</div>` +
          `</td>` +
        `</tr></table>` +
      `</td></tr>` +
      // Risk colour band
      `<tr><td bgcolor="${bandColor}" style="background-color:${bandColor};padding:10px 20px">` +
        `<div style="color:#ffffff;font-weight:700;font-size:13px;letter-spacing:0.8px">${decorated}</div>` +
      `</td></tr>` +
    `</table>` +
    // Body
    `<div style="border:1px solid #e5e7eb;border-top:none;border-radius:0 0 8px 8px;padding:22px 20px">` +
      titleHtml +
      `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 4px">` +
        detailRow('Date of Incident', escapeHtml(formatPhtDateTime(args.incidentDate, 'numeric'))) +
        detailRow('Date Reported', args.reportedAt ? escapeHtml(formatPhtDateTime(args.reportedAt, 'numeric')) : '—') +
        detailRow('Resolved On', args.resolvedAt ? escapeHtml(formatPhtDateTime(args.resolvedAt, 'numeric')) : '—') +
        detailRow('Location', escapeHtml(args.locationName ?? '—')) +
        detailRow('Reported by SA', escapeHtml(args.saName ?? '—')) +
        // Optional rows — only when on file (nothing to say otherwise).
        (args.incidentRef?.trim() ? detailRow('Reference No.', escapeHtml(args.incidentRef.trim())) : '') +
        (args.timeSpentMins != null ? detailRow('Time Spent', `${args.timeSpentMins} min`) : '') +
        (args.latitude != null && args.longitude != null
          ? detailRow('GPS', `<a href="${escapeHtml(mapsUrl(args.latitude, args.longitude))}" style="color:${BRAND_NAVY}">View on map &rarr;</a>` +
              ` <span style="color:#9ca3af;font-weight:400">${args.latitude.toFixed(5)}, ${args.longitude.toFixed(5)}</span>`)
          : '') +
      `</table>` +
      assessmentHtml +
      noteHtml +
      narrativeHtml +
      followUpHtml +
      cctvHtml +
      photosHtml +
      videosHtml +
      sectionHeading('Full report') +
      shareHtml +
      `<p style="margin:0;font-size:13px"><a href="${escapeHtml(args.reportUrl)}" style="color:${BRAND_NAVY}">View full report in Eagle Watch &rarr;</a>` +
      (args.shareUrl ? ` <span style="color:#9ca3af">(staff sign-in required)</span>` : '') +
      `</p>` +
      `<p style="margin:20px 0 0;padding-top:12px;border-top:1px solid #eef2f7;font-size:11px;color:#9ca3af">` +
        `Eaglewatch Security Services · eaglewatch.ph` +
      `</p>` +
    `</div>` +
    `</div>`
  )
}
