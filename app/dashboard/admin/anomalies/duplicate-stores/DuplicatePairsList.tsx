// app/dashboard/admin/anomalies/duplicate-stores/DuplicatePairsList.tsx
'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
import type { AnomalyItem } from '@/lib/dashboard/anomalies/types'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import { dismissDuplicatePair, undismissDuplicatePair } from './actions'
import type { PairRow, DismissedRow } from './pair-text'
import { actionFailureText } from '@/lib/ui/failure-text'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'

type Props = {
  title: string
  subtitle?: string
  rows: PairRow[]
  dismissed: DismissedRow[]
  filename: string
  page: number
  perPage: number
  canDismiss: boolean
}

const RELOAD_MSG = 'Something went wrong — reload the page.'
const LINK_CLASS = cn('inline-flex items-center text-sm font-medium text-blue-700 hover:underline', TAP_MD)

export default function DuplicatePairsList({ title, subtitle, rows, dismissed, filename, page, perPage, canDismiss }: Props) {
  const safeRefresh = useSafeRefresh()
  // Per-row busy flag (plain state, NOT useTransition around write + refresh): the
  // buttons re-enable once the (probed) refresh has been issued, not when the repaint lands.
  const [busyId, setBusyId] = useState<string | null>(null)
  const [formId, setFormId] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [status, setStatus] = useState('')

  const rowById = useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows])
  const items: AnomalyItem[] = useMemo(
    () => rows.map((r) => ({ id: r.id, name: r.name, href: r.href, subText: r.subText, severity: 'warn' as const })),
    [rows],
  )

  function openForm(id: string) { setFormId(id); setNote(''); setStatus('') }
  function closeForm() { setFormId(null); setNote('') }

  // dismiss/undismiss do not revalidatePath: a success repaints once, here. A returned
  // failure wrote nothing -> no refresh. A rejection (deploy invalidated the action)
  // tells the admin to reload; nothing is known to have committed.
  async function run(
    id: string,
    call: () => Promise<{ ok: true; alreadyDismissed?: true; alreadyUndone?: true } | { ok: false; error: string }>,
    okMessage: string,
  ) {
    if (busyId) return
    setBusyId(id)
    setStatus('')
    try {
      const r = await call()
      if (r.ok) {
        closeForm()
        setStatus(
          'alreadyDismissed' in r && r.alreadyDismissed ? 'Already marked by another admin.'
            : 'alreadyUndone' in r && r.alreadyUndone ? 'Already moved back by another admin.'
              : okMessage,
        )
        await safeRefresh()
      } else {
        setStatus(r.error)
      }
    } catch (e) {
      setStatus(actionFailureText(e, RELOAD_MSG))
    } finally {
      setBusyId(null)
    }
  }

  function renderRowAction(item: AnomalyItem) {
    const row = rowById.get(item.id)
    if (!row) return null
    const busy = busyId === row.id
    const open = formId === row.id
    return (
      <div className="flex flex-col items-end gap-2">
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Link href={row.bHref} className={LINK_CLASS}>Open B</Link>
          {canDismiss && !open && (
            <Button type="button" size="sm" variant="outline" className={TAP_MD}
              disabled={busyId !== null} onClick={() => openForm(row.id)}>
              Not a duplicate
            </Button>
          )}
        </div>
        {canDismiss && open && (
          <div className="flex w-full max-w-sm flex-col items-end gap-2">
            <textarea
              autoFocus
              aria-label="Note (optional)"
              placeholder="Note (optional)"
              maxLength={500}
              rows={2}
              value={note}
              disabled={busy}
              onChange={(e) => setNote(e.target.value)}
              className={cn(TAP_MD, 'w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm')}
            />
            <div className="flex gap-2">
              <Button type="button" size="sm" className={TAP_MD} disabled={busyId !== null}
                onClick={() => run(row.id, () => dismissDuplicatePair({ aId: row.aId, bId: row.bId, expectedNames: { a: row.aName, b: row.bName }, note: note.trim() || null }), 'Marked "Not a duplicate".')}>
                {busy ? 'Saving…' : 'Save'}
              </Button>
              <Button type="button" size="sm" variant="ghost" className={TAP_MD} disabled={busy} onClick={closeForm}>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </div>
    )
  }

  const banner = (
    <p role="status" aria-live="polite" className={cn('text-sm text-gray-700', !status && 'sr-only')}>{status}</p>
  )

  return (
    <>
      <AnomalyListPage
        title={title}
        subtitle={subtitle}
        items={items}
        filename={filename}
        page={page}
        perPage={perPage}
        banner={banner}
        renderRowAction={renderRowAction}
      />
      {dismissed.length > 0 && (
        <details className={cn(WIDE_PAGE, 'pb-8')}>
          <summary className={cn('cursor-pointer text-sm font-medium text-gray-700', TAP_MD)}>
            Dismissed ({dismissed.length})
          </summary>
          <ul className="mt-2 divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white">
            {dismissed.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-3">
                    <Link href={d.href} className={cn(LINK_CLASS, 'font-medium')}>{d.name}</Link>
                    <Link href={d.bHref} className={LINK_CLASS}>Open B</Link>
                  </div>
                  <p className="text-sm text-gray-500">
                    Dismissed by {d.dismissedBy} on {d.dismissedOn}
                    {d.note ? ` — ${d.note}` : ''}
                  </p>
                </div>
                {canDismiss && (
                  <Button type="button" size="sm" variant="outline" className={TAP_MD}
                    disabled={busyId !== null}
                    onClick={() => run(d.id, () => undismissDuplicatePair({ aId: d.aId, bId: d.bId, expectedNames: { a: d.aName, b: d.bName }, expectedDismissedAt: d.dismissedAt }), 'Moved back to the list.')}>
                    {busyId === d.id ? 'Undoing…' : 'Undo'}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  )
}
