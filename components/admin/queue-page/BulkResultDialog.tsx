// components/admin/queue-page/BulkResultDialog.tsx
//
// Partial-failure result panel for bulk actions (spec §7.5). Shown when a
// successful BulkResult carries `skipped` rows, post-apply `warnings` (rows the
// action believed it applied but a re-read shows did NOT actually change —
// surfaced in a prominent red "needs review" block), or an `undo` token — clean
// successes skip the modal and just clear the bar. shadcn Dialog for the overlay
// focus contract.

'use client'

import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { pluralize, type BulkResult, type BulkUndo } from './bulk-selection'
import { TAP_MD } from '@/lib/ui/tap-target'

type Props = {
  open: boolean
  /** the successful result to summarize (caller only opens this on ok results). */
  result: Extract<BulkResult, { ok: true }>
  noun: string
  onUndo?: (undo: BulkUndo) => void | Promise<void>
  onClose: () => void
}

type RowItem = { id: string; label?: string; href?: string }

/** The row's identity cell: the human label (raw id as tooltip / fallback), as a link when the consumer
 *  supplied an `href` (opens in a new tab so the dialog and the rest of the list stay put). */
function RowIdentity({ item }: { item: RowItem }) {
  const cls = item.label ? 'text-gray-900 shrink-0' : 'font-mono text-xs text-gray-500 shrink-0'
  if (item.href) {
    return (
      <a
        href={item.href}
        target="_blank"
        rel="noopener noreferrer"
        title={item.label ? item.id : undefined}
        className={`${cls} underline underline-offset-2 hover:text-blue-700 inline-flex items-center ${TAP_MD}`}
      >
        {item.label ?? item.id}
      </a>
    )
  }
  return <span title={item.label ? item.id : undefined} className={cls}>{item.label ?? item.id}</span>
}

export default function BulkResultDialog(props: Props) {
  const skipped = props.result.skipped ?? []
  const warnings = props.result.warnings ?? []
  const applied = props.result.applied ?? 0
  const undo = props.result.undo

  return (
    <Dialog open={props.open} onOpenChange={(next) => { if (!next) props.onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Bulk action complete</DialogTitle>
          <DialogDescription>
            {warnings.length > 0
              ? 'Some rows were filed but did not actually change — review the flagged list below.'
              : skipped.length > 0
                ? 'Some rows could not be changed — review the skipped list below.'
                : 'All selected rows were updated.'}
          </DialogDescription>
        </DialogHeader>

        <p className="text-sm text-gray-700">
          Applied to {pluralize(props.noun, applied)}.
          {skipped.length > 0 && <> <span className="font-medium text-amber-700">Skipped {skipped.length}.</span></>}
          {warnings.length > 0 && <> <span className="font-medium text-red-700">Needs review {warnings.length}.</span></>}
        </p>

        {skipped.length > 0 && (
          <ul className="mt-1 max-h-48 overflow-auto rounded border border-gray-200 divide-y divide-gray-100 text-sm">
            {skipped.map((s) => (
              <li key={s.id} className="flex items-start justify-between gap-3 px-3 py-1.5">
                {/* Prefer the human label (guard name etc.); the raw id stays in
                    the tooltip for support lookups and as the fallback display. */}
                <RowIdentity item={s} />
                <span className="text-gray-700 text-right">{s.reason}</span>
              </li>
            ))}
          </ul>
        )}

        {warnings.length > 0 && (
          <div className="mt-2 rounded-md border border-red-300 bg-red-50 p-3">
            <p className="text-sm font-semibold text-red-800">
              {props.result.warningsTitle ?? `${pluralize(props.noun, warnings.length)} filed but not applied — needs review`}
            </p>
            <p className="mt-0.5 text-xs text-red-700">
              {props.result.warningsHelp ?? (
                <>
                  The movement was recorded but the guard’s status or detachment did not
                  actually change (a permission rule can silently block the update). Undo and
                  retry, or fix each one manually.
                </>
              )}
            </p>
            <ul className="mt-2 max-h-48 overflow-auto rounded border border-red-200 bg-white divide-y divide-red-100 text-sm">
              {warnings.map((w) => (
                <li key={w.id} className="flex items-start justify-between gap-3 px-3 py-1.5">
                  <RowIdentity item={w} />
                  <span className="text-red-700 text-right">{w.reason}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        <DialogFooter>
          {undo && props.onUndo && (
            <Button type="button" variant="outline" onClick={() => props.onUndo!(undo)} className={TAP_MD}>
              {undo.label ?? 'Undo'}
            </Button>
          )}
          <Button type="button" onClick={props.onClose} className={TAP_MD}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
