// Owner 2026-11-11: no screen, export, notice or settings label says "promise" / "promised" / "promiser" any more (due-date wording:
// "Due date set", "Past due date"). Identifiers, DB columns, kind keys and URL param VALUES keep their names; only the words people read change.
import { describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))

import { COPY_FILTER_OPTIONS } from '@/app/dashboard/admin/deployment/expiring-files/filter-params'
import {
  HARD_COPY_CSV_COLUMNS, HARD_COPY_GROUP_LABELS, HARD_COPY_VIEW_LABELS, OUTSTANDING_CSV_COLUMNS, OUTSTANDING_FILTER_LABELS, outstandingPromiseText, promiserLabel,
} from '@/app/dashboard/admin/deployment/expiring-files/overview/hard-copy-card'
import { doc201PromiseSweep } from '@/lib/cron-health/registry'
import { KIND_LABELS } from '@/lib/guard-requests/types'
import { renderPersonalNotif } from '@/lib/notifications/render-personal'
import { buildOverdueDigest } from '../overdue-digest'
import { buildPromiseNoticeContent } from '../promise-notice-content'
import { promiseDateMessage } from '../promise-dates'
import { hardCopyCsvLabel } from '../bring-original'

const NO_PROMISE = /promis/i

describe('due-date wording (no "promise" in user-visible label maps)', () => {
  it('the card, filter, chip and CSV label maps', () => {
    const texts = [
      ...Object.values(HARD_COPY_VIEW_LABELS), ...Object.values(HARD_COPY_GROUP_LABELS), ...Object.values(OUTSTANDING_FILTER_LABELS),
      ...HARD_COPY_CSV_COLUMNS.map((c) => c.label), ...OUTSTANDING_CSV_COLUMNS.map((c) => c.label), ...COPY_FILTER_OPTIONS.map((o) => o.label),
    ]
    for (const t of texts) expect(t).not.toMatch(NO_PROMISE)
  })

  it('keeps the owner-picked labels and the unchanged filter VALUES', () => {
    expect(HARD_COPY_VIEW_LABELS.overdue).toBe('Past due date')
    expect(OUTSTANDING_FILTER_LABELS).toMatchObject({ promised: 'Due date set', promise_overdue: 'Past due date' })
    expect(HARD_COPY_GROUP_LABELS.promiser).toBe('Set by')
    expect(COPY_FILTER_OPTIONS.map((o) => o.value)).toContain('promise_overdue')
    expect(COPY_FILTER_OPTIONS.find((o) => o.value === 'promise_overdue')!.label).toBe('Past due date')
  })

  it('notification labels, the cron-health label and the generic personal fallback titles', () => {
    for (const k of ['doc201.hard_copy_due_soon', 'doc201.hard_copy_due', 'doc201.hard_copy_overdue'] as const) expect(KIND_LABELS[k]).not.toMatch(NO_PROMISE)
    expect(doc201PromiseSweep.label).not.toMatch(NO_PROMISE)
    for (const k of ['doc201.hard_copy_due_soon', 'doc201.hard_copy_due', 'doc201.hard_copy_overdue']) {
      const r = renderPersonalNotif(k, {}, {} as never)
      expect(`${r.title} ${r.body}`).not.toMatch(NO_PROMISE)
    }
  })

  it('notice titles / bodies / emails, the weekly digest, cells and messages', () => {
    const base = {
      recipient_name: 'R', employee_id: 'e1', guard_name: 'Ana Cruz', doc_label: 'NBI', promise_kind: 'will_submit', promised_by: '2026-11-09', overdue_days: 3,
      promiser_role: 'guard', promiser_name: 'Ana Cruz',
    }
    for (const kind of ['due_soon', 'due', 'overdue'] as const) {
      for (const recipient_role of ['guard', 'supervisor']) {
        for (const promise_kind of ['will_submit', 'collected']) {
          const c = buildPromiseNoticeContent({ ...base, kind, recipient_role, promise_kind } as never)
          expect(`${c.title} ${c.body} ${c.emailSubject} ${c.emailHtml('https://example.invalid')}`).not.toMatch(NO_PROMISE)
        }
      }
    }
    const d = buildOverdueDigest({ overdue: 2, with_supervisor_overdue: 1, current_lane: 1, pending_lane: 1, guards: 2, detachments: 1, worst_overdue_days: 4 } as never, [], '2026-W46')
    expect(`${d.title} ${d.body}`).not.toMatch(NO_PROMISE)
    for (const p of ['format', 'past', 'too_far'] as const) expect(promiseDateMessage(p)).not.toMatch(NO_PROMISE)
    const row = { due_date: '2026-11-12', overdue_days: 3, possession: 'with_guard' } as never
    expect(`${outstandingPromiseText(row)} ${outstandingPromiseText({ possession: 'with_guard', heldBy: '', heldSince: null, dueDate: null, overdueDays: 0 })}`).not.toMatch(NO_PROMISE)
    expect(promiserLabel({ promiserName: '', promiserRole: null })).not.toMatch(NO_PROMISE)
    for (const deadline of ['due', 'overdue']) {
      expect(hardCopyCsvLabel({ record_id: 'r', hard_receipt_id: null, hard_received_on: null, possession: 'with_guard', promised_by: '2026-11-12', deadline, collected_by_name: null } as never)).not.toMatch(NO_PROMISE)
    }
  })
})
