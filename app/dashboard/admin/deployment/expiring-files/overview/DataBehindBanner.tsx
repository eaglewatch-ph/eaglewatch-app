// app/dashboard/admin/deployment/expiring-files/overview/DataBehindBanner.tsx
// Server component — the one-line amber "data is behind" notice under the Overview jump nav. The text is built by `dataBehindLine`
// (lib/doc201/freshness-labels); this only frames it and links to the Freshness panel, which the collapsed Import health group opens
// for the `#freshness` hash.
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export default function DataBehindBanner({ text }: { text: string }) {
  return (
    <p role="status" className="rounded-md border border-warning-border bg-warning-surface px-3 py-2 text-sm text-warning-fg-strong">
      {text}{' '}
      <a
        href="#freshness"
        className={cn(TAP_MD, 'inline-flex items-center font-medium underline')}
      >
        Check if the data is up to date
      </a>
    </p>
  )
}
