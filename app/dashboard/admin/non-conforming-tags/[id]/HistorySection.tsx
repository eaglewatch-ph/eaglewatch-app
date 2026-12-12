'use client'

import { diffAuditRow } from '@/lib/non-conforming-tags'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { Panel } from '@/components/ui/panel'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'

export type AuditRow = {
  id: string
  action: 'create' | 'update' | 'resolve' | 'reopen' | 'delete'
  changed_at: string
  actor_name: string | null
  before_data: Record<string, any> | null
  after_data: Record<string, any> | null
}

interface HistorySectionProps {
  rows: AuditRow[]
  labelMap: Record<string, string>  // label_id -> human label text
  /** A history, label-name or actor-name read failed: say so instead of an empty history, raw ids or a blank "by". */
  loadFailed?: boolean
}

const ACTION_CHIP: Record<string, { tone: StatusTone; word: string }> = {
  create: { tone: 'info', word: 'Added' },
  update: { tone: 'neutral', word: 'Edited' },
  resolve: { tone: 'success', word: 'Resolved' },
  reopen: { tone: 'warning', word: 'Reopened' },
  delete: { tone: 'danger', word: 'Deleted' },
}

function FIELD_LABEL(field: string): string {
  switch (field) {
    case 'label_id': return 'Label'
    case 'target_date': return 'Target date'
    case 'action_taken': return 'Action taken'
    case 'person_responsible': return 'Person responsible'
    case 'remarks': return 'Remarks'
    case 'blocks_assignment_orders': return 'Stops assignment orders'
    case 'resolved_at': return 'Resolved'
    default: return field
  }
}

function renderValue(field: string, value: unknown, labelMap: Record<string, string>): string {
  if (value === null || value === undefined || value === '') return '—'
  if (field === 'blocks_assignment_orders') return value ? 'Yes' : 'No'
  if (field === 'label_id' && typeof value === 'string') return labelMap[value] ?? value
  if (field === 'resolved_at' && typeof value === 'string') return formatPhtDateTime(value, 'medium')
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  return String(value)
}

export default function HistorySection({ rows, labelMap, loadFailed = false }: HistorySectionProps) {
  if (loadFailed) {
    return (
      <Panel title="History">
        <LoadFailedAlert what="the history" />
      </Panel>
    )
  }
  return (
    <Panel title="History">
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No history yet.</p>
      ) : (
        <ol className="space-y-4">
          {rows.map((r) => {
            const diffs = r.action === 'update' ? diffAuditRow(r.before_data, r.after_data) : []
            const chip = ACTION_CHIP[r.action] ?? { tone: 'neutral' as const, word: r.action }
            return (
              <li key={r.id} className="border-l-2 border-border pl-3">
                <div className="flex items-center gap-2 flex-wrap">
                  <StatusChip tone={chip.tone}>{chip.word}</StatusChip>
                  <span className="text-xs text-muted-foreground">
                    <PhtDateTime value={r.changed_at} preset="medium" />
                  </span>
                  {r.actor_name && (
                    <span className="text-xs text-muted-foreground">
                      by <span className="text-foreground font-medium">{r.actor_name}</span>
                    </span>
                  )}
                </div>
                {diffs.length > 0 && (
                  <ul className="mt-1.5 space-y-0.5 text-xs text-foreground">
                    {diffs.map((d) => (
                      <li key={d.field}>
                        <span className="font-medium">{FIELD_LABEL(d.field)}:</span>{' '}
                        <span className="text-muted-foreground">{renderValue(d.field, d.before, labelMap)}</span>
                        {' → '}
                        <span className="text-foreground">{renderValue(d.field, d.after, labelMap)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            )
          })}
        </ol>
      )}
    </Panel>
  )
}
