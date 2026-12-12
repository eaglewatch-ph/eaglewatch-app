// Date formatters shared by the renewals queue rows, the review/preview
// footers and the Edit-before-approving dialog, so a date reads the same
// everywhere in this surface.
//
// fmtDate pins Asia/Manila (npm run lint:tz enforces this on every timestamp
// format call) and anchors the date-only string at noon UTC so the calendar
// day is stable whatever zone the host runs in.

export function fmtDate(d: string | null): string {
  if (!d) return '—'
  // Date-only string anchored to noon UTC → same calendar day in either zone.
  return new Date(`${d}T12:00:00Z`).toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })
}
