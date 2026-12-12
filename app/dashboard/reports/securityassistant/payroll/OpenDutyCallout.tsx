'use client'

// The rows of the page-level "N incomplete duties" callout. A client island so each row can carry the SA's Request a
// correction control, which reads the page's ONE <RequestStatesProvider> (the refusal panel and the red day marker read the
// same map). The heading and the rest of the callout stay server-rendered in page.tsx.

import Link from 'next/link'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import RequestCorrection from '@/components/reports/sa-payroll/RequestCorrection'

export type CalloutDuty = { id?: string | null; at: string; kind: 'unpaired_start' | 'orphan_end'; workDate: string }

export default function OpenDutyCallout({ duties }: { duties: CalloutDuty[] }) {
  return (
    <ul className="mt-2 space-y-1">
      {duties.map((o, i) => (
        <li key={o.id ?? i} className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span aria-hidden>•</span>
          <span>
            {o.kind === 'unpaired_start' ? 'Start without an End' : 'End without a Start'}
            {' — '}<PhtDateTime value={o.at} preset="medium" />
          </span>
          {o.id && (
            <>
              {/* tap-ok: inline prose link mid-sentence in the incomplete-duty callout */}
              <Link
                href={`/dashboard/reports/securityassistant/soundoff/${o.id}`}
                className="font-semibold underline hover:text-red-700"
              >
                Fix this sound-off →
              </Link>
              <RequestCorrection duty={{ id: o.id, kind: o.kind, at: o.at, workDate: o.workDate }} />
            </>
          )}
        </li>
      ))}
    </ul>
  )
}
