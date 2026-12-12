'use client'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD } from '@/lib/ui/tap-target'
import { Input } from '@/components/ui/input'

export default function DatePicker({ value }: { value: string }) {
  const { writeParams } = useUrlParams()
  return (
    <Input
      type="date"
      aria-label="Demand date"
      value={value}
      onChange={(e) => {
        const v = e.target.value
        writeParams((next) => next.set('date', v), { push: true })
      }}
      className={TAP_MD}
    />
  )
}
