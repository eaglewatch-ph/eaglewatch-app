// lib/deployment-stats/weekly-digest.ts
//
// The Monday "Deployment statistics" email as a pure model (PR 5b): which week it covers, the printed figures,
// the restatement lines and the subject / HTML / text. No clock, no database, no 'server-only' so it is
// unit-testable and importable by the cron, "email me now" and the Past digests page alike.
//
// Absent ≠ zero: every number comes pre-printed from `buildStatHeadlines` / `kpiMonthSlice` (formatStatValue /
// formatKpiValue); nothing here formats a statistic. Dates go through lib/datetime helpers only.
import { DEPARTMENT_SCOPES, type DigestScope } from './digest-scopes'
import { addDaysPHT, addMonthsPHT, dayOfWeekPHT } from '@/lib/datetime/pht'
import { escapeHtml } from '@/lib/notifications/email-body-lines'
import { DEPLOYMENT_CARD_ESTIMATE_NOTE } from './dashboard-card'
import type { HeadlineKey, StatHeadline, StatHeadlines } from './headlines'
import { formatDayMonth, formatDayRange } from './import-explain'
import type { KpiTable } from './kpi-table'
import { coverageLine, kpiMonthSlice, type KpiMonthRow } from './monthly-report'
import type { ImportStateRow } from './types'

// ── Weeks ────────────────────────────────────────────────────────────────────

export type DigestWeek = { weekStart: string; weekEnd: string; prevStart: string; prevEnd: string; prev2Start: string }

/** The week a Monday's email covers (the Monday-to-Sunday week before it); null unless `today` is a Monday (PHT). */
export function digestWeek(today: string): DigestWeek | null {
  if (dayOfWeekPHT(today) !== 1) return null
  return {
    weekStart: addDaysPHT(today, -7),
    weekEnd: addDaysPHT(today, -1),
    prevStart: addDaysPHT(today, -14),
    prevEnd: addDaysPHT(today, -8),
    prev2Start: addDaysPHT(today, -21),
  }
}

/** The Monday a week is emailed: week start + 7 ("email me now" on a Wednesday still uses it). */
export function digestSendMonday(weekStart: string): string {
  return addDaysPHT(weekStart, 7)
}

/** A Monday on day 1-7 of its month: the digest that carries last month's PDF. */
export function isFirstMondayOfMonth(day: string): boolean {
  return dayOfWeekPHT(day) === 1 && Number(day.slice(8, 10)) <= 7
}

// ── Figures and restatements ─────────────────────────────────────────────────

export type DigestFigure = {
  key: HeadlineKey
  label: string
  valueText: string
  /** An import-fed line with at least one awaiting day. */
  provisional: boolean
  /** The contiguous covered prefix, for import-fed lines; null for stock lines or when no day is covered. */
  coveredThrough: string | null
}

export function digestFigures(h: StatHeadlines): DigestFigure[] {
  return h.items.map((i) => ({
    key: i.key,
    label: i.label,
    valueText: i.valueText,
    provisional: i.importFed && i.awaitingDays > 0,
    coveredThrough: i.importFed ? h.coveredThrough : null,
  }))
}

export type Restatement = { label: string; period: string; emailed: string; now: string; nowFinal: boolean }

function emailedText(f: DigestFigure): string {
  if (!f.provisional) return f.valueText
  return `${f.valueText} (provisional${f.coveredThrough ? `, through ${formatDayMonth(f.coveredThrough)}` : ''})`
}

/** Lines whose PRINTED value changed since the email that carried them. Comparing printed text means float noise
 *  (6.75 vs ≈6.8) and provisional → final with the same printed value are not changes. */
export function restatements(emailed: DigestFigure[] | null, now: DigestFigure[], period: string): Restatement[] {
  if (!emailed) return []
  const out: Restatement[] = []
  for (const cur of now) {
    const was = emailed.find((f) => f.key === cur.key)
    if (!was || was.valueText === cur.valueText) continue
    out.push({ label: cur.label, period, emailed: emailedText(was), now: cur.valueText, nowFinal: !cur.provisional })
  }
  return out
}

// ── Scopes ───────────────────────────────────────────────────────────────────

// The scope constants live in a dependency-free module so Settings can use them client-side; re-exported here for existing importers.
export { DEPARTMENT_SCOPES, DEPARTMENT_SCOPE_KEYS, type DigestScope } from './digest-scopes'
export const DEPARTMENT_SCOPE_LABELS: string[] = Object.values(DEPARTMENT_SCOPES)

// ── The email ────────────────────────────────────────────────────────────────

export type WeeklyDigest = {
  subject: string
  html: string
  text: string
  provisional: boolean
  coveredThrough: string | null
  figures: { this: DigestFigure[]; prev: DigestFigure[] }
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December',
]
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const monthName = (month: string): string => `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`

const NOTE_ATTACHED = (month: string): string => `The ${monthName(month)} report is attached (PDF).`
const NOTE_FAILED = 'The monthly PDF could not be attached; download it from the statistics page.'
const PROVISIONAL_NOTE = 'Provisional: the roster import has not covered every day yet; these numbers can still change.'
const SOURCE_WORDS = { S: 'Sheet', A: 'App', D: 'Derived', '': '' } as const

const FONT = 'font-family:system-ui,-apple-system,sans-serif'
const TH = 'text-align:left; padding:6px 8px; border-bottom:2px solid #cbd5e1; font-size:12px; color:#475569; font-weight:600'
const TD = 'padding:6px 8px; border-bottom:1px solid #e2e8f0; font-size:13px; color:#334155; vertical-align:top'
const BUTTON = 'background:#0f172a; color:#fff; padding:8px 14px; border-radius:6px; text-decoration:none; font-size:14px'

type KpiSection = { dept: string; rows: KpiMonthRow[] }

/** `kpiMonthSlice` rows regrouped by department (the department title rides on each section's first row). */
function kpiSections(table: KpiTable, month: string, scope: DigestScope): KpiSection[] {
  const sections: KpiSection[] = []
  for (const row of kpiMonthSlice(table, month)) {
    if (row.sectionTitle !== undefined) sections.push({ dept: row.sectionTitle, rows: [] })
    sections.at(-1)?.rows.push(row)
  }
  if (scope === 'owner') return sections
  return sections.filter((s) => s.dept === DEPARTMENT_SCOPES[scope])
}

const kpiCell = (text: string, provisional: boolean): string => (provisional ? `${text} (provisional)` : text)

function stockLabel(item: StatHeadline): string | null {
  if (item.importFed || !item.asOfDay) return null
  return `as of ${DAY_NAMES[dayOfWeekPHT(item.asOfDay)]} ${formatDayMonth(item.asOfDay)}`
}

export function buildWeeklyDigest(input: {
  week: DigestWeek
  scope: DigestScope
  thisWeek: StatHeadlines
  prevWeek: StatHeadlines
  importState: ImportStateRow[]
  kpiTable: KpiTable
  emailedPrev: DigestFigure[] | null
  appUrl: string
  attachmentNote?: 'attached' | 'failed'
}): WeeklyDigest {
  const { week, scope, thisWeek, prevWeek, importState, kpiTable, emailedPrev, appUrl, attachmentNote } = input
  const thisRange = formatDayRange(week.weekStart, week.weekEnd)
  const prevRange = formatDayRange(week.prevStart, week.prevEnd)
  const provisional = thisWeek.provisional
  const deptLabel = scope === 'owner' ? null : DEPARTMENT_SCOPES[scope]

  const subject =
    `${deptLabel ? `Deployment statistics + ${deptLabel} KPIs` : 'Deployment statistics'}: ${thisRange}` +
    (provisional ? ' (provisional)' : '')

  const coverage = coverageLine({ from: week.weekStart, to: week.weekEnd }, importState).text
  const sendMonday = digestSendMonday(week.weekStart)
  const reportMonth = addMonthsPHT(`${sendMonday.slice(0, 7)}-01`, -1).slice(0, 7)
  const attachText = attachmentNote === 'attached' ? NOTE_ATTACHED(reportMonth) : attachmentNote === 'failed' ? NOTE_FAILED : null

  const kpiMonth = week.weekEnd.slice(0, 7)
  const sections = kpiSections(kpiTable, kpiMonth, scope)
  const changes = restatements(emailedPrev, digestFigures(prevWeek), prevRange)
  const anyEstimate = [...thisWeek.items, ...prevWeek.items].some((i) => i.hasEstimate)
  const pairedRaw = thisWeek.pairedSuffix.replace(/^\(|\)$/g, '')
  // No matched day yet: the trend is omitted, so say why instead of printing a bare count of zero.
  const paired = pairedRaw.startsWith('0 ') ? 'matched covered days only; none yet' : pairedRaw

  const statsUrl = `${appUrl}/dashboard/admin/deployment/statistics?range=custom&from=${week.weekStart}&to=${week.weekEnd}`
  const pdfUrl = `${appUrl}/dashboard/admin/deployment/statistics/monthly-pdf?month=${kpiMonth}`
  const kind = scope === 'owner' ? 'deployment_stats.weekly_digest' : 'deployment_stats.weekly_digest_department'
  const footer = `Eaglewatch · ${kind} · you can switch this email off in your notification preferences.`

  // ── Text ──
  const text: string[] = [subject, '', coverage]
  if (attachText) text.push(attachText)
  text.push('', `Measure | ${thisRange} | ${prevRange} | Change`)
  for (const i of thisWeek.items) {
    const prev = prevWeek.items.find((p) => p.key === i.key)
    const extra = [i.note, stockLabel(i)].filter(Boolean).join('; ')
    text.push(`${i.label} | ${i.valueText}${extra ? ` (${extra})` : ''} | ${prev?.valueText === undefined ? '—' : i.prevText} | ${i.trend?.text ?? ''}`)
  }
  if (paired) text.push(`Compared on ${paired}.`)
  if (thisWeek.prevTruncated) text.push(`Compared on ${thisWeek.prevTruncated.replace(/^\(|\)$/g, '')}.`)
  for (const s of sections) {
    text.push('', `${s.dept} KPIs, ${monthName(kpiMonth)} to date`)
    for (const r of s.rows) {
      const src = SOURCE_WORDS[r.monthSource]
      const name = r.groupLabel ? `${r.groupLabel}: ${r.label}` : r.label
      text.push(`${name} | ${kpiCell(r.month, r.provisional)} | ${kpiCell(r.prevMonth, r.prevProvisional)}${src ? ` | ${src}` : ''}`)
    }
  }
  if (changes.length) {
    text.push('', "Changed since last week's email")
    for (const c of changes) text.push(`${c.label}, ${c.period}: emailed ${c.emailed}, now ${c.now}${c.nowFinal ? '' : ' (still provisional)'}`)
  }
  text.push('')
  if (anyEstimate) text.push(`${DEPLOYMENT_CARD_ESTIMATE_NOTE}.`)
  if (provisional) text.push(PROVISIONAL_NOTE)
  text.push('', `Open Deployment Statistics: ${statsUrl}`, `Monthly PDF: ${pdfUrl}`, '', footer)

  // ── HTML ──
  const e = escapeHtml
  const headRow = `<tr><th style="${TH}">Measure</th><th style="${TH}">${e(thisRange)}</th><th style="${TH}">${e(prevRange)}</th><th style="${TH}">Change</th></tr>`
  const bodyRows = thisWeek.items.map((i) => {
    const extras = [i.note, stockLabel(i)].filter((x): x is string => !!x)
    const sub = extras.map((x) => `<div style="font-size:11px; color:#64748b">${e(x)}</div>`).join('')
    return `<tr><td style="${TD}">${e(i.label)}</td><td style="${TD}">${e(i.valueText)}${sub}</td>` +
      `<td style="${TD}">${e(i.prevText)}</td><td style="${TD}">${e(i.trend?.text ?? '')}</td></tr>`
  }).join('')

  const kpiHtml = sections.map((s) => {
    const rows = s.rows.map((r) => {
      const src = SOURCE_WORDS[r.monthSource]
      const group = r.groupLabel
        ? `<tr><td colspan="4" style="${TD}; font-weight:600; color:#0f172a">${e(r.groupLabel)}</td></tr>`
        : ''
      const pad = r.indent ? 'padding-left:20px; ' : ''
      const weight = r.emphasis ? 'font-weight:600; ' : ''
      return `${group}<tr><td style="${TD}; ${pad}${weight}">${e(r.label)}</td><td style="${TD}">${e(kpiCell(r.month, r.provisional))}</td>` +
        `<td style="${TD}">${e(kpiCell(r.prevMonth, r.prevProvisional))}</td><td style="${TD}">${e(src)}</td></tr>`
    }).join('')
    return `<h3 style="margin:20px 0 6px; font-size:15px; color:#0f172a">${e(`${s.dept} KPIs, ${monthName(kpiMonth)} to date`)}</h3>` +
      `<table style="border-collapse:collapse; width:100%"><tr><th style="${TH}">KPI</th><th style="${TH}">Month to date</th>` +
      `<th style="${TH}">Previous month</th><th style="${TH}">Source</th></tr>${rows}</table>`
  }).join('')

  const changesHtml = changes.length
    ? `<h3 style="margin:20px 0 6px; font-size:15px; color:#0f172a">Changed since last week's email</h3><ul style="margin:0; padding-left:18px">` +
      changes.map((c) => `<li style="font-size:13px; color:#334155; margin:0 0 3px">${e(`${c.label}, ${c.period}: emailed ${c.emailed}, now ${c.now}${c.nowFinal ? '' : ' (still provisional)'}`)}</li>`).join('') +
      '</ul>'
    : ''

  const small = (s: string): string => `<p style="margin:8px 0 0; font-size:12px; color:#64748b">${e(s)}</p>`
  const notes = (paired ? small(`Compared on ${paired}.`) : '') +
    (thisWeek.prevTruncated ? small(`Compared on ${thisWeek.prevTruncated.replace(/^\(|\)$/g, '')}.`) : '') +
    (anyEstimate ? small(`${DEPLOYMENT_CARD_ESTIMATE_NOTE}.`) : '') +
    (provisional ? small(PROVISIONAL_NOTE) : '')

  const html = `
    <div style="${FONT}; max-width:640px; margin:0 auto">
      <h2 style="margin:0 0 12px; font-size:18px">${e(subject)}</h2>
      <p style="margin:0 0 3px; font-size:14px; color:#334155; line-height:1.5">${e(coverage)}</p>
      ${attachText ? `<p style="margin:0 0 3px; font-size:14px; color:#334155; line-height:1.5">${e(attachText)}</p>` : ''}
      <table style="border-collapse:collapse; width:100%; margin-top:12px">${headRow}${bodyRows}</table>
      ${notes}
      ${kpiHtml}
      ${changesHtml}
      <p style="margin:24px 0">
        <a href="${e(statsUrl)}" style="${BUTTON}">Open Deployment Statistics</a>
        <a href="${e(pdfUrl)}" style="${BUTTON}; margin-left:8px">Monthly PDF</a>
      </p>
      <p style="color:#94a3b8; font-size:12px">${e(footer)}</p>
    </div>`

  return {
    subject,
    html,
    text: text.join('\n'),
    provisional,
    coveredThrough: thisWeek.coveredThrough,
    figures: { this: digestFigures(thisWeek), prev: digestFigures(prevWeek) },
  }
}
