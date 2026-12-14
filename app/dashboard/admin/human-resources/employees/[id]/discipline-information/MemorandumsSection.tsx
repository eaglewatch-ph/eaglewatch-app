// app/dashboard/admin/human-resources/employees/[id]/discipline-information/MemorandumsSection.tsx
//
// Lists employee_memorandums for a single employee. Each card shows
// direction badge + memo number + subject, with an optional attachment
// link (resolved to a 1-hour signed URL server-side on click).

import type { EmployeeMemorandum } from './queries'
import { Badge } from '@/components/ui/badge'
import { Paperclip } from 'lucide-react'
import { PhtDate } from '@/components/datetime/PhtDate'
import AttachmentLink from '../_shared/AttachmentLink'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const DIRECTION_LABEL: Record<EmployeeMemorandum['direction'], string> = {
  sent_to_guard: 'Sent to guard',
  received_from_guard: 'Received from guard',
}

const DIRECTION_VARIANT: Record<EmployeeMemorandum['direction'], 'default' | 'secondary'> = {
  sent_to_guard: 'default',
  received_from_guard: 'secondary',
}

export default function MemorandumsSection(
  { employeeId, memos }: { employeeId: string; memos: EmployeeMemorandum[] },
) {
  return (
    <section>
      <h3 className="text-sm font-medium text-foreground mb-1">Memorandums</h3>
      {memos.length === 0 ? (
        <p className="text-sm text-muted-foreground">No memorandums uploaded for this employee.</p>
      ) : (
        <ul className="space-y-2">
          {memos.map((m) => (
            <li key={m.id} className="rounded border border-border bg-card p-3 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Badge variant={DIRECTION_VARIANT[m.direction]}>{DIRECTION_LABEL[m.direction]}</Badge>
                  <span className="font-mono text-xs text-muted-foreground">{m.memo_number}</span>
                  <span className="text-xs text-muted-foreground">· <PhtDate ymd={m.issued_at} /></span>
                </div>
                {m.attachment_path && (
                  <AttachmentLink area="memorandums" employeeId={employeeId} path={m.attachment_path}>
                    <Paperclip className="h-3.5 w-3.5" />
                    Attachment
                  </AttachmentLink>
                )}
              </div>
              <p className="font-medium text-foreground mt-1">{m.subject}</p>
              {m.body && <p className="text-foreground mt-1 line-clamp-3 whitespace-pre-wrap">{m.body}</p>}
              <div className="text-xs text-muted-foreground mt-2 flex flex-wrap gap-x-3">
                <span>By {m.issued_by_name}</span>
                {m.acknowledged_at && <span>Acknowledged <PhtDate ymd={m.acknowledged_at} /></span>}
                {m.related_discipline_id && (
                  <span>
                    Linked to discipline record{' '}
                    <a href={`#disc-${m.related_discipline_id}`} className={cn('text-link hover:underline inline-flex items-center md:inline', TAP_MD)}>
                      ↗
                    </a>
                  </span>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
