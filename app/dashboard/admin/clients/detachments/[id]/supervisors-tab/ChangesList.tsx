'use client'

// "What changed here": position, addition, removal and role changes of this site, with its allowance changes, newest first.
// A position change is dated by the day; an allowance change also says at what time it was saved.

import { useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { POSITION_SHORT, type Position } from '@/lib/allowance/types'
import type { SupervisorChange } from '@/lib/employees/supervisor-changes'
import { phtDateOf } from '@/lib/datetime/pht'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { AllowanceAuditEntry } from './data'

const SHORT_LIST = 4

const FIELD_LABELS: Record<string, string> = {
  client_subsidized: 'client allowance',
  agency_subsidized: 'agency allowance',
  count_override: 'count override',
  standard_override: 'standard override',
}

const short = (p: string | null): string => (p ? POSITION_SHORT[p as Position] ?? p : 'no position')
const value = (v: unknown): string => (v === null || v === undefined || v === '' ? '—' : String(v))

function changeText(c: SupervisorChange): string {
  const name = c.employeeName ?? '—'
  switch (c.kind) {
    case 'promotion': return `${name} promoted${c.toPosition ? ` to ${short(c.toPosition)}` : ''}`
    case 'demotion': return `${name} demoted from ${c.fromType} to ${c.toType}`
    case 'role': return `${name} changed from ${c.fromType} to ${c.toType}`
    case 'position': return `${name} from ${short(c.fromPosition)} to ${short(c.toPosition)}`
    case 'added': return `${name} added`
    case 'removed': {
      const why = c.reason ?? c.cause
      return `${name} removed${why ? `: ${why}` : ''}`
    }
    case 'moved': return `${name} moved from ${c.fromDetachmentName ?? '—'} to ${c.detachmentName ?? '—'}`
  }
}

function allowanceText(a: AllowanceAuditEntry): string {
  if (a.op === 'DELETE') return `${a.employeeName}: allowance removed`
  const fields = a.op === 'UPDATE' ? a.changed_fields ?? [] : Object.keys(FIELD_LABELS).filter((f) => value(a.new_row?.[f]) !== '—')
  const parts = fields.map((f) => `${FIELD_LABELS[f] ?? f} ${value(a.old_row?.[f])} → ${value(a.new_row?.[f])}`)
  return `${a.employeeName}: ${parts.join(', ') || 'allowance recorded'}`
}

export default function ChangesList({ changes, audit }: { changes: SupervisorChange[]; audit: AllowanceAuditEntry[] }) {
  const [all, setAll] = useState(false)
  const lines: { key: string; day: string; when: ReactNode; text: string; by: string | null }[] = [
    ...changes.map((c) => ({ key: c.key, day: c.date, when: <PhtDate ymd={c.date} />, text: changeText(c), by: c.actorName })),
    ...audit.map((row) => ({
      key: `allowance-${row.id}`, day: phtDateOf(row.changed_at), when: <PhtDateTime value={row.changed_at} preset="medium" />,
      text: allowanceText(row), by: row.actorName,
    })),
  ].sort((a, b) => b.day.localeCompare(a.day))

  return (
    <Panel title="What changed here">
      {lines.length === 0 ? <p className="text-sm text-muted-foreground">No changes recorded yet.</p> : (
        <ul className="space-y-1 text-sm">
          {(all ? lines : lines.slice(0, SHORT_LIST)).map((l) => (
            <li key={l.key} className="break-words">
              {l.when} · {l.text}
              {l.by && <span className="text-xs text-muted-foreground"> by {l.by}</span>}
            </li>
          ))}
        </ul>
      )}
      {lines.length > SHORT_LIST && (
        <Button type="button" variant="link" className={TAP_MD} aria-expanded={all} onClick={() => setAll(!all)}>{all ? 'Show less' : 'Show all'}</Button>
      )}
    </Panel>
  )
}
