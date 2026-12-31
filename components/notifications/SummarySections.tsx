'use client'
// The daily summary's sections, one link each. Render it as a SIBLING of the row's own link (an <a> in an <a> is invalid).
import Link from 'next/link'
import type { SummarySection } from '@/lib/supervisor-summary/sections'
import { ExpandableBody } from '@/components/notifications/ExpandableBody'
import { TAP_MD } from '@/lib/ui/tap-target'
import { isNewTabClick } from '@/lib/ui/is-new-tab-click'

export function SummarySections({ sections, onFollow }: { sections: SummarySection[]; onFollow: (navigating: boolean) => void }) {
  return (
    <ul className="mt-1">
      {sections.map((s) => (
        <li key={`${s.key} ${s.href}`}>
          <Link
            href={s.href}
            onClick={(e) => onFollow(!isNewTabClick(e))}
            className={`inline-flex items-center text-xs font-medium text-link hover:underline ${TAP_MD}`}
          >
            {s.label}
          </Link>
          {/* Outside the link: "Read more" is a button of its own. */}
          {s.people && s.people.length > 0 && <ExpandableBody text={s.people.join(', ')} className="break-words text-xs text-muted-foreground" />}
        </li>
      ))}
    </ul>
  )
}
