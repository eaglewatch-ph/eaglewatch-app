// The one "payroll periods could not be read" notice. A failed periods read is unknown, never "none configured" and never
// a made-up calendar fallback: the SA payroll page, the stats page and the Post Inspections admin page all show this
// instead of their empty state. Server component, plain markup, no props.

export default function PayrollPeriodsUnavailable() {
  return (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
      <strong>Couldn&apos;t load payroll periods</strong> — reload the page.
    </div>
  )
}
