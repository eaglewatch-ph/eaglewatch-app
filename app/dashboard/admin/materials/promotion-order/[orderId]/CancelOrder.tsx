'use client'

// Cancelling an order: a reason, then a confirm that says it is final.
import { useState } from 'react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { cancelPromotionOrder } from '@/app/dashboard/admin/materials/promotion-order/actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useRecordWrite } from '@/lib/ui/use-record-write'
import { cn } from '@/lib/utils'

export function CancelOrder({ orderId, name, version }: { orderId: string; name: string; version: number }) {
  const { write, pending, error, setError } = useRecordWrite()
  const [reason, setReason] = useState<string | null>(null)

  return (
    <>
      <Button type="button" variant="outline" className={cn('w-full text-danger-fg md:w-auto', TAP_MD)} onClick={() => { setError(null); setReason('') }}>
        Cancel this order
      </Button>
      <ConfirmActionDialog
        open={reason !== null}
        onOpenChange={(open) => { if (!open) setReason(null) }}
        title={`Cancel ${name}?`}
        description="This is final. A cancelled order cannot be brought back. It stays on file as cancelled."
        confirmLabel="Cancel the order"
        cancelLabel="Keep the order"
        confirmVariant="destructive"
        pendingLabel="Cancelling…"
        pending={pending}
        confirmDisabled={!reason?.trim()}
        onConfirm={() => write(() => cancelPromotionOrder({ orderId, reason: reason ?? '', version }), () => setReason(null))}
      >
        <label className="block space-y-1 text-sm font-medium">
          Reason
          <Textarea value={reason ?? ''} disabled={pending} onChange={(e) => setReason(e.target.value)} />
        </label>
        {error && <p className="text-sm text-danger-fg" role="alert">{error}</p>}
      </ConfirmActionDialog>
    </>
  )
}
