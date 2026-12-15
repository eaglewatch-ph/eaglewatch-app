// app/dashboard/admin/human-resources/employees/[id]/_shared/RecordTabShell.tsx
'use client'

import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { buildServerTabHref, type ServerTabSlug } from '@/lib/employee-profile/server-tab-href'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function RecordTabShell({
  title, slug, count, canEdit, form, children, context,
}: {
  title: string
  slug: ServerTabSlug
  count: number
  canEdit: boolean
  /** The add form, rendered by the server tab when ?add=1; hides the Add button while shown. */
  form?: React.ReactNode
  /** The record list. */
  children: React.ReactNode
  /** Optional read-only slot beneath the list (e.g. Work Experience's episodes timeline). */
  context?: React.ReactNode
}) {
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const addHref = buildServerTabHref(
    pathname,
    new URLSearchParams(searchParams?.toString() ?? ''),
    slug,
    { add: '1' },
  )
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-medium text-foreground">
          {title} <span className="text-muted-foreground">({count})</span>
        </h3>
        {canEdit && !form && (
          <Button asChild size="sm" className={TAP_MD}>
            <Link href={addHref} className={TAP_MD}>Add</Link>
          </Button>
        )}
      </div>
      {form}
      {children}
      {context}
    </div>
  )
}
