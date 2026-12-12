import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export const CATEGORY_LABEL: Record<string, string> = {
  critical_incident_handling:      'Critical Incident',
  cctv_review:                     'CCTV Review',
  store_opening:                   'Store Opening',
  guard_recruitment:               'Guard Recruitment',
  errand:                          'Errand',
  police_coordination:             'Police Coordination',
  dtr_encoding:                    'DTR Encoding',
  client_meeting_online:           'Client Meeting (Online)',
  client_meeting_face_to_face:     'Client Meeting (F2F)',
  projection_monitoring_encoding:  'Projection Monitoring',
  manpower_handling:               'Manpower Handling',
  other:                           'Other',
}

export const CATEGORY_COLOR: Record<string, string> = {
  critical_incident_handling:      'bg-red-100 text-red-800 border-red-200',
  cctv_review:                     'bg-indigo-100 text-indigo-800 border-indigo-200',
  store_opening:                   'bg-emerald-100 text-emerald-800 border-emerald-200',
  guard_recruitment:               'bg-purple-100 text-purple-800 border-purple-200',
  errand:                          'bg-gray-100 text-gray-800 border-gray-200',
  police_coordination:             'bg-amber-100 text-amber-800 border-amber-200',
  dtr_encoding:                    'bg-cyan-100 text-cyan-800 border-cyan-200',
  client_meeting_online:           'bg-blue-100 text-blue-800 border-blue-200',
  client_meeting_face_to_face:     'bg-sky-100 text-sky-800 border-sky-200',
  projection_monitoring_encoding:  'bg-violet-100 text-violet-800 border-violet-200',
  manpower_handling:               'bg-orange-100 text-orange-800 border-orange-200',
  other:                           'bg-slate-100 text-slate-800 border-slate-200',
}

// Split form of fmtDateTime — for stacked rendering in narrow table cells.
export function fmtDateTimeParts(iso: string): { date: string; time: string } {
  const d = new Date(iso)
  const date = d.toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila',
    month: 'short', day: 'numeric', year: 'numeric',
  })
  const time = d.toLocaleTimeString('en-PH', {
    timeZone: 'Asia/Manila',
    hour: '2-digit', minute: '2-digit', hour12: false,
  })
  return { date, time }
}

export function fmtDate(iso: string): string {
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-PH', {
    month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  })
}

/** "Now" for the Other Activity form header. `d` is a FAKE-UTC instant (PHT wall-clock
 *  digits in the UTC fields, built as `new Date(Date.now() + 8h)`), so it renders with
 *  timeZone 'UTC' — Manila would shift it another 8 hours. */
export function fmtPhtShifted(d: Date): string {
  return formatPhtDateTime(d, 'mediumSeconds', {
    hour12: false,
    timeZone: 'UTC', // d is already offset by +8h, so render as UTC
  })
}
