'use client'
// components/admin/deployment-stats/MonthlyReportButton.tsx
// "Download monthly PDF": a month <select>, a scope <select> (whole report or one department's KPIs) and a plain link to the monthly-pdf route, opened in a new tab: the route answers
// with Content-Disposition: attachment, and its error pages (403 / 400 / 500) need a tab to show in, which a `download`
// attribute would turn into a failed download. The month and department lists come from the server page (no clock read here); the
// page renders this only for admin-tier viewers (the route refuses anyone else), so the "Past digests" link
// beside it is admin-tier only too. "Email me this PDF" calls the monthly-pdf server action (the caller's own address only, no
// recipient argument) with the selected month and scope; its answer shows as a line under the buttons.
import { useId, useState } from 'react'
import Link from 'next/link'
import { Download, History, Mail } from 'lucide-react'
import { emailMonthlyPdfToMe } from '@/app/dashboard/admin/deployment/statistics/monthly-pdf/actions'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import { PAST_DIGESTS_HREF } from '@/lib/deployment-stats/past-digests'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { Button } from '@/components/ui/button'

const SELECT_CLS = `rounded-md border border-input bg-background px-2 py-0.5 text-base md:text-sm ${TAP_SELECT_MD}`

export type MonthOption = { value: string; label: string }

/** `value` is a DEPARTMENT_SCOPES key (the route's `dept`); the label reads "HR KPIs". */
export type DepartmentOption = { value: string; label: string }

export const MONTHLY_PDF_HREF = '/dashboard/admin/deployment/statistics/monthly-pdf'

/** The options arrive newest first; the default is the last COMPLETE month (the first option that is not "so far"). */
export function defaultReportMonth(options: MonthOption[]): string {
  return (options.find((o) => !o.label.endsWith('(so far)')) ?? options[0])?.value ?? ''
}

const SEND_FAILED = "Couldn't send the PDF. Try again in a minute."

export function MonthlyReportButton({ months, departments = [] }: { months: MonthOption[]; departments?: DepartmentOption[] }) {
  const [month, setMonth] = useState(() => defaultReportMonth(months))
  const [dept, setDept] = useState('')
  const [sending, setSending] = useState(false)
  const [result, setResult] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const selectId = useId()
  const deptId = useId()
  if (months.length === 0) return null

  const onEmail = async () => {
    if (sending) return
    setSending(true)
    setResult(null)
    try {
      const res = await emailMonthlyPdfToMe({ month, dept: dept || null })
      setResult('error' in res ? { kind: 'error', text: res.error } : { kind: 'ok', text: 'Sent to your email.' })
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'deployment-stats:monthly-pdf-email')
      setResult({ kind: 'error', text: actionFailureText(e, SEND_FAILED) })
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="flex flex-col gap-1" data-testid="monthly-report">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={selectId} className="text-sm text-muted-foreground">Month</label>
        <select
          id={selectId}
          value={month}
          onChange={(e) => { setMonth(e.currentTarget.value); setResult(null) }}
          className={SELECT_CLS}
        >
          {months.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
        </select>
        {departments.length > 0 && (
          <>
            <label htmlFor={deptId} className="sr-only">Report scope</label>
            <select
              id={deptId}
              value={dept}
              onChange={(e) => { setDept(e.currentTarget.value); setResult(null) }}
              className={SELECT_CLS}
            >
              <option value="">Whole report</option>
              {departments.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
            </select>
          </>
        )}
        <Button asChild variant="outline" className={TAP_MD}>
          <a
            className={TAP_MD}
            href={`${MONTHLY_PDF_HREF}?month=${encodeURIComponent(month)}${dept ? `&dept=${encodeURIComponent(dept)}` : ''}`}
            target="_blank"
            rel="noopener"
          >
            <Download aria-hidden="true" />
            Download monthly PDF
          </a>
        </Button>
        <Button type="button" variant="outline" onClick={onEmail} disabled={sending} className={TAP_MD}>
          <Mail aria-hidden="true" />
          {sending ? 'Sending…' : 'Email me this PDF'}
        </Button>
        <Button asChild variant="outline" className={TAP_MD}>
          <Link href={PAST_DIGESTS_HREF} className={TAP_MD}>
            <History aria-hidden="true" />
            Past digests
          </Link>
        </Button>
      </div>
      {result && (
        <p
          role={result.kind === 'error' ? 'alert' : 'status'}
          className={`text-sm ${result.kind === 'error' ? 'text-danger-fg' : 'text-success-fg'}`}
        >
          {result.text}
        </p>
      )}
    </div>
  )
}
