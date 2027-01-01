'use client'

import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

interface Props {
  value: string
  onChange: (date: string) => void
  /** The date of the newest order of these detachments. */
  min: string | null
  max: string
  disabled: boolean
}

export default function OrderDateField({ value, onChange, min, max, disabled }: Props) {
  return (
    <div className="space-y-1">
      <Label htmlFor="order-date">Order date</Label>
      <Input id="order-date" type="date" value={value} min={min ?? undefined} max={max} disabled={disabled}
        onChange={(e) => onChange(e.target.value)} className={cn(TAP_MD, 'w-full sm:w-56')} />
      <p className="text-xs text-muted-foreground">The orders list today&apos;s people, whatever date you choose.</p>
    </div>
  )
}
