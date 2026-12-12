// PURE wording for the hard-copy promise reminders (doc201 hard/soft copy, section 5; the TS half of the daily promise sweep).
// The facts come from doc201_promise_notice_context (the same projection the badges read); this file only words them and picks the inbox
// link. It never throws: when the promise is gone the context columns are NULL and the generic fallback text is used (the deliver RPC then
// suppresses the row, so that text is never shown to anyone).
import { formatDatePHT } from '@/lib/datetime/pht'

export type PromiseNoticeKind = 'due_soon' | 'due' | 'overdue'

/** One row of doc201_promise_notice_context (only what the wording needs). Projection columns are null when the promise is gone. */
export type PromiseNoticeFacts = {
  kind: PromiseNoticeKind
  recipient_role: string
  recipient_name: string | null
  employee_id: string
  guard_name: string | null
  doc_label: string | null
  promise_kind: string | null
  promised_by: string | null
  overdue_days: number | null
  promiser_role: string | null
  promiser_name: string | null
}

export type PromiseNoticeContent = { title: string; body: string; href: string; emailSubject: string; emailHtml: (appUrl: string | null) => string }

const TITLE_MAX = 200

export function promiseNoticeKey(kind: PromiseNoticeKind): string {
  return `doc201.hard_copy_${kind}`
}

/** Guard-role recipients read the personal inbox (`notifications`), everyone else the supervisor inbox: the same split the deliver RPC makes. */
export function promiseNoticeSource(recipientRole: string): 'personal' | 'supervisor' {
  return recipientRole === 'guard' ? 'personal' : 'supervisor'
}

/** Where the inbox row / email button lands: a guard on their own Documents page, a supervisor on the guard's page in the supervisors portal. */
export function promiseNoticeHref(recipientRole: string, employeeId: string): string {
  return recipientRole === 'guard' ? '/dashboard/documents' : `/dashboard/supervisors-portal/guards/${encodeURIComponent(employeeId)}`
}

function clip(s: string): string {
  return s.length > TITLE_MAX ? `${s.slice(0, TITLE_MAX - 1)}…` : s
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function when(f: PromiseNoticeFacts): string {
  if (f.kind === 'due_soon') return 'is due tomorrow'
  if (f.kind === 'due') return 'is due today'
  const d = f.overdue_days
  return d != null && d > 0 ? `is ${d} day${d === 1 ? '' : 's'} overdue` : 'is overdue'
}

export function buildPromiseNoticeContent(f: PromiseNoticeFacts): PromiseNoticeContent {
  const doc = f.doc_label ?? 'document'
  const guard = f.guard_name ?? 'a guard'
  const date = f.promised_by ? formatDatePHT(f.promised_by) : null
  const isGuard = f.recipient_role === 'guard'
  const handOver = f.promise_kind === 'collected'
  const state = when(f)

  let title: string
  let body: string
  if (isGuard) {
    title = f.kind === 'due_soon' ? `Hard copy of your ${doc} is due tomorrow` : `Hard copy of your ${doc} is due today`
    body = `The paper copy of your ${doc} has a due date${date ? ` of ${date}` : ''}. It ${state}. ` +
      'Please give it to your supervisor or HR. (Ipasa ang papel na kopya sa iyong supervisor o sa HR.)'
  } else if (handOver) {
    title = f.kind === 'overdue' ? `Hand-over overdue: ${guard} - ${doc}` : `Hand-over ${f.kind === 'due' ? 'due today' : 'due tomorrow'}: ${guard} - ${doc}`
    body = `You collected the original of ${guard}'s ${doc}${date ? ` and it is due at HR by ${date}` : ''}. The hand-over ${state}. ` +
      'Please bring it to HR and ask them to record the receipt.'
  } else if (f.kind === 'overdue') {
    title = `Hard copy overdue: ${guard} - ${doc}`
    body = `The paper copy of ${guard}'s ${doc} has a due date${date ? ` of ${date}` : ''}, and it ${state}. ` +
      'Please follow it up and bring it to HR.'
  } else {
    title = `Hard copy ${f.kind === 'due' ? 'due today' : 'due tomorrow'}: ${guard} - ${doc}`
    body = `The paper copy of ${guard}'s ${doc}${date ? ` (due ${date})` : ''} ${state}. Please make sure it reaches HR.`
  }
  title = clip(title)
  const href = promiseNoticeHref(f.recipient_role, f.employee_id)
  const greeting = f.recipient_name ? `Hi ${f.recipient_name},` : 'Hello,'
  return {
    title,
    body,
    href,
    emailSubject: title,
    emailHtml: (appUrl) =>
      `<p>${escapeHtml(greeting)}</p><p>${escapeHtml(body)}</p>` +
      (appUrl
        ? `<p><a href="${escapeHtml(`${appUrl.replace(/\/$/, '')}${href}`)}" style="display:inline-block;padding:10px 16px;` +
          `background:#4F46E5;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600">Open in the app</a></p>`
        : ''),
  }
}
