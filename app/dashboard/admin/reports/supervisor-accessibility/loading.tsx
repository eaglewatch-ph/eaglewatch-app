import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'

export default function Loading() {
  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-4')} aria-busy="true">
      <div className="h-7 w-80 rounded bg-gray-200 animate-pulse" />
      <div className="h-64 rounded-xl bg-gray-100 animate-pulse" />
    </div>
  )
}
