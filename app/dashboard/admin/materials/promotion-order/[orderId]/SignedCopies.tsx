'use client'

// The signed copies of one order: upload (several files are pages, in the order picked), open, put a scan on more orders
// of the same save, and mark one that cannot be read.
import { useState } from 'react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button, buttonVariants } from '@/components/ui/button'
import { StatusChip } from '@/components/ui/status-chip'
import { Textarea } from '@/components/ui/textarea'
import { attachScanToOrders, markScanUnreadable } from '@/app/dashboard/admin/materials/promotion-order/actions'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import type { OrderFile } from '@/lib/promotion-order/types'
import { uploadSignedCopy } from '@/lib/promotion-order/upload-signed-copy'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useRecordWrite } from '@/lib/ui/use-record-write'
import { cn } from '@/lib/utils'
import { makeUuid } from '@/lib/uuid'

export interface OrderChoice { id: string; number: string | null; sites: string }

interface Props {
  order: OrderChoice
  /** The other orders made in the same save that are not cancelled; null when they could not be read. */
  mates: OrderChoice[] | null
  files: OrderFile[]
  canEdit: boolean
}

interface Row {
  submissionId: string
  file: File
  pageNo: number
  state: 'sending' | 'saved' | 'unsaved'
  error?: string
  /** The same file is already on these orders. */
  taken?: { fileId: string; orderIds: string[] }
}

interface Picker {
  fileId: string
  choices: OrderChoice[]
  picked: string[]
  /** The upload row this started from. */
  submissionId?: string
}

const NOT_CONFIRMED = 'Could not confirm that it was saved. Check the signed copies below, then try again.'

const nameOf = (o: OrderChoice) => o.number ?? 'Paper order'

export function SignedCopies({ order, mates, files, canEdit }: Props) {
  const upload = useRecordWrite()
  const attach = useRecordWrite()
  const mark = useRecordWrite()
  const [rows, setRows] = useState<Row[]>([])
  const [picker, setPicker] = useState<Picker | null>(null)
  const [unreadable, setUnreadable] = useState<{ fileId: string; reason: string } | null>(null)

  const change = (submissionId: string, next: Partial<Row>) =>
    setRows((all) => all.map((r) => (r.submissionId === submissionId ? { ...r, ...next } : r)))

  /** One after another, each under its own submission id, which a retry passes again. */
  function send(targets: Row[]) {
    const ids = new Set(targets.map((t) => t.submissionId))
    setRows((all) => all.map((r) => (ids.has(r.submissionId) ? { ...r, state: 'sending', error: undefined, taken: undefined } : r)))
    upload.write(async () => {
      let reread = false
      for (const row of targets) {
        let answered = false
        try {
          const result = await uploadSignedCopy({ file: row.file, submissionId: row.submissionId, orderIds: [order.id], pageNo: row.pageNo })
          answered = true
          if ('ok' in result) {
            change(row.submissionId, { state: 'saved' })
          } else {
            reread ||= !!result.reread
            const taken = result.data && { fileId: result.data.fileId, orderIds: result.data.orders.map((o) => o.id) }
            change(row.submissionId, { state: 'unsaved', error: result.error, taken })
          }
        } finally {
          // A call with no answer throws on to the hook; nothing after it is sent.
          if (!answered) setRows((all) => all.map((r) => (r.state === 'sending' ? { ...r, state: 'unsaved', error: NOT_CONFIRMED } : r)))
        }
      }
      // Each row shows its own text; this only tells the hook whether to read the page again.
      return reread ? { error: '', reread: true as const } : {}
    }, () => {})
  }

  function pick(picked: File[]) {
    if (picked.length === 0) return
    const last = Math.max(0, ...files.map((f) => f.pageNo ?? 0), ...rows.map((r) => r.pageNo))
    const added = picked.map((file, i): Row => ({ submissionId: makeUuid(), file, pageNo: last + 1 + i, state: 'sending' }))
    setRows((all) => [...all, ...added])
    send(added)
  }

  function addToOrders() {
    if (!picker) return
    const { fileId, picked, submissionId } = picker
    attach.write(() => attachScanToOrders({ fileId, orderIds: picked }), () => {
      if (submissionId) {
        setRows((all) => all.map((r) => {
          if (r.submissionId !== submissionId || !r.taken) return r
          return picked.includes(order.id)
            ? { ...r, state: 'saved', error: undefined, taken: undefined }
            : { ...r, taken: { ...r.taken, orderIds: [...r.taken.orderIds, ...picked] } }
        }))
      }
      setPicker(null)
    })
  }

  function markUnreadable() {
    if (!unreadable) return
    mark.write(() => markScanUnreadable({ orderId: order.id, ...unreadable }), () => setUnreadable(null))
  }

  const openPicker = (next: Picker) => { attach.setError(null); setPicker(next) }

  return (
    <div className="space-y-3">
      {canEdit && (
        <div className="space-y-1">
          <label
            className={cn(
              buttonVariants(), TAP_MD, 'w-full cursor-pointer has-focus-visible:ring-[3px] has-focus-visible:ring-ring/50 md:w-auto',
              upload.pending && 'pointer-events-none opacity-50',
            )}
          >
            Take a photo or choose a file
            <input
              type="file"
              className="sr-only"
              accept="image/*,application/pdf"
              multiple
              disabled={upload.pending}
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? [])
                e.target.value = ''
                pick(picked)
              }}
            />
          </label>
          <p className="text-xs text-muted-foreground">Several files are saved as pages, in the order you pick them.</p>
        </div>
      )}
      {upload.error && <Alert variant="destructive" role="alert"><AlertDescription>{upload.error}</AlertDescription></Alert>}
      {mates === null && canEdit && (
        <p className="text-sm text-muted-foreground">Could not load the other orders of this batch. Reload to put a scan on more orders.</p>
      )}

      {rows.length > 0 && (
        <ul className="space-y-2" aria-live="polite">
          {rows.map((row) => {
            const choices = row.taken ? [order, ...(mates ?? [])].filter((c) => !row.taken?.orderIds.includes(c.id)) : []
            return (
              <li key={row.submissionId} className="space-y-2 rounded-md border p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 break-all text-sm">{row.file.name}</span>
                  {row.state === 'sending' && <StatusChip tone="info">Sending</StatusChip>}
                  {row.state === 'saved' && <StatusChip tone="success">Saved</StatusChip>}
                  {row.state === 'unsaved' && <StatusChip tone="danger">Not saved</StatusChip>}
                </div>
                {row.error && <p className="text-sm text-danger-fg">{row.error}</p>}
                {row.state === 'unsaved' && !row.taken && (
                  <Button type="button" variant="outline" className={TAP_MD} disabled={upload.pending} onClick={() => send([row])}>
                    Try again
                  </Button>
                )}
                {row.taken && choices.length > 0 && (
                  <Button
                    type="button" variant="outline" className={TAP_MD} disabled={upload.pending}
                    onClick={() => openPicker({
                      fileId: row.taken!.fileId, choices, submissionId: row.submissionId,
                      picked: choices.some((c) => c.id === order.id) ? [order.id] : [],
                    })}
                  >
                    This scan has more orders
                  </Button>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {files.length === 0 ? (
        <p className="text-sm text-muted-foreground">No signed copy yet.</p>
      ) : (
        <ul className="space-y-2">
          {files.map((f, i) => {
            const label = f.pageNo ? `Page ${f.pageNo}` : `File ${i + 1}`
            const choices = (mates ?? []).filter((m) => !f.alsoOn.includes(nameOf(m)))
            return (
              <li key={f.fileId} className="space-y-2 rounded-md border p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold">{label}</span>
                  <span className="text-sm text-muted-foreground">{f.mime === 'application/pdf' ? 'PDF' : 'Picture'}</span>
                  {!f.readable && <StatusChip tone="danger">Can&apos;t be read</StatusChip>}
                </div>
                <p className="break-words text-sm text-muted-foreground">
                  Added <PhtDateTime value={f.uploadedAt} preset="medium" />{f.uploadedByName ? ` by ${f.uploadedByName}` : ''}
                </p>
                {!f.readable && <p className="break-words text-sm">&quot;{f.reason}&quot;. The file is kept.</p>}
                {f.alsoOn.length > 0 && <p className="break-words text-sm">Also on {f.alsoOn.join(', ')}</p>}
                <div className="flex flex-wrap items-center gap-2">
                  <a
                    href={promotionOrderPaths.file(order.id, f.fileId)} target="_blank" rel="noopener" aria-label={`Open ${label}`}
                    className={cn(buttonVariants({ variant: 'outline' }), TAP_MD, 'inline-flex items-center')}
                  >
                    Open
                  </a>
                  {canEdit && f.readable && (
                    <>
                      {choices.length > 0 && (
                        <Button type="button" variant="outline" className={TAP_MD} onClick={() => openPicker({ fileId: f.fileId, choices, picked: [] })}>
                          This scan has more orders
                        </Button>
                      )}
                      <Button
                        type="button" variant="outline" className={TAP_MD}
                        onClick={() => { mark.setError(null); setUnreadable({ fileId: f.fileId, reason: '' }) }}
                      >
                        Can&apos;t read it
                      </Button>
                    </>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}

      <ConfirmActionDialog
        open={!!picker}
        onOpenChange={(open) => { if (!open) setPicker(null) }}
        title="This scan has more orders"
        description="Tick the other orders that are on this scan."
        confirmLabel="Add to these orders"
        pendingLabel="Adding…"
        pending={attach.pending}
        confirmDisabled={!picker || picker.picked.length === 0}
        onConfirm={addToOrders}
      >
        <div className="space-y-1">
          {picker?.choices.map((c) => (
            <label key={c.id} className={cn('flex items-center gap-3 text-sm', TAP_MD)}>
              {/* tap-ok: the label around it is the target */}
              <input
                type="checkbox"
                className="size-5 shrink-0 accent-primary"
                checked={picker.picked.includes(c.id)}
                disabled={attach.pending}
                onChange={(e) => setPicker({
                  ...picker, picked: e.target.checked ? [...picker.picked, c.id] : picker.picked.filter((id) => id !== c.id),
                })}
              />
              <span className="min-w-0 break-words">{nameOf(c)} · {c.sites}</span>
            </label>
          ))}
          {attach.error && <p className="text-sm text-danger-fg" role="alert">{attach.error}</p>}
        </div>
      </ConfirmActionDialog>

      <ConfirmActionDialog
        open={!!unreadable}
        onOpenChange={(open) => { if (!open) setUnreadable(null) }}
        title="Can't read this file?"
        description="This cannot be undone. The file is kept, but the same file cannot be added to this order again."
        confirmLabel="Mark it as can't be read"
        confirmVariant="destructive"
        pendingLabel="Saving…"
        pending={mark.pending}
        confirmDisabled={!unreadable?.reason.trim()}
        onConfirm={markUnreadable}
      >
        <label className="block space-y-1 text-sm font-medium">
          Reason
          <Textarea
            value={unreadable?.reason ?? ''}
            disabled={mark.pending}
            onChange={(e) => unreadable && setUnreadable({ ...unreadable, reason: e.target.value })}
          />
        </label>
        {mark.error && <p className="text-sm text-danger-fg" role="alert">{mark.error}</p>}
      </ConfirmActionDialog>
    </div>
  )
}
