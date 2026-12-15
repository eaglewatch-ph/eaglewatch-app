'use client'

// The Address flags panel: two views (open flags / needs an HR check), each a Panel holding a ResponsiveTable (phone cards + a table with the actions
// pinned right), and one review dialog owned here. Shown on the Accessibility page's
// "Address flags" tab and on /dashboard/admin/address-flags (the same panel; the second route is for admins whose classification hides Deployment).
import { useState } from 'react'
import Link from 'next/link'
import ResponsiveTable from '@/components/cards/responsive-table'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import type { ManagedOption } from '@/lib/option-lists/types'
import { cn } from '@/lib/utils'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import SectionPager from '@/components/admin/list/SectionPager'
import SectionPanel from '@/components/admin/list/SectionPanel'
import { profileHref } from '@/app/dashboard/admin/deployment/accessibility/accessibility-columns'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { HrAddressRow } from '@/lib/accessibility/address-check/types'
import { addressFlagsColumns } from './address-flags-columns'
import AddressRulingDialog from './AddressRulingDialog'
import OldSiteDifferencesList from './OldSiteDifferencesList'
import { LinkTabs } from '@/components/ui/link-tabs'
import { OLD_SITE_FIELD_LABELS, type OldSiteDiffRow, type OldSiteField, type OldSiteFieldCounts } from '@/lib/accessibility/old-site-differences/types'

type Section = { label: string; definition: string; emptyBody: string }
const TAXONOMY: Record<'cases' | 'needs-hr' | 'old-site', Section> = {
  cases: {
    label: 'Open flags',
    definition: 'A supervisor flagged the address a guard sent. The old address was put back when it still could be. Rule on each one.',
    emptyBody: 'No supervisor flag is waiting for an HR ruling.',
  },
  'needs-hr': {
    label: 'Needs an HR check',
    definition: 'Address updates no supervisor confirmed within 7 days, or that no supervisor can check (no detachment or no supervisor assigned).',
    emptyBody: 'Every address update has a supervisor who can check it.',
  },
  'old-site': {
    label: 'Old site differences',
    definition: "Guards whose contact number, civil status or address in the app is not the one the old site showed in its latest export. One row per detail.",
    emptyBody: "Nothing differs from the old site's latest export.",
  },
}

export default function AddressFlagsPanel(props: {
  view: 'cases' | 'needs-hr' | 'old-site'
  /** The page of rows to show, already cut from the full list. */
  rows: HrAddressRow[]
  total: number
  page: number
  perPage: number
  prevHref: string | null
  nextHref: string | null
  casesHref: string
  needsHrHref: string
  oldSiteHref: string
  /** The Old site differences view's page of rows (empty in the other views). */
  oldSiteRows: OldSiteDiffRow[]
  /** The "Old site differences" view tab's count: the WHOLE list, whatever the Field filter says (`total` is the filtered list's size). */
  oldSiteCount: number | null
  /** Each field's size in the whole list (the Field filter's counts); null when the read gave none. */
  oldSiteCounts: OldSiteFieldCounts | null
  /** The Field filter in force (null = every field) and the link of each of its tabs. */
  oldSiteField: OldSiteField | null
  oldSiteFieldHrefs: Record<'all' | OldSiteField, string>
  /** The viewer holds the Human Resources edit right: shows "Use old site's value" in a row menu. */
  canEditOldSite: boolean
  casesCount: number | null
  needsHrCount: number | null
  loadFailed: boolean
  cityOptions: ManagedOption[]
  cityDegraded: boolean
  /** The viewer may open HR profiles: adds "Open profile" / "Copy link" to a row's menu (a profile link must not 404 for someone who cannot see it). */
  canViewEmployees?: boolean
}) {
  const { view, rows, total, page, perPage, prevHref, nextHref, loadFailed, cityOptions, cityDegraded } = props
  // The dialog holds the row's id and reads the row from the CURRENT page, so a re-read after a refused save shows the fresh address and version (and closes when
  // the row left the list). One instance for the whole list; closing it closes only this dialog.
  const [targetId, setTargetId] = useState<string | null>(null)
  const target = targetId === null ? null : rows.find((r) => r.id === targetId) ?? null
  const onReview = (r: HrAddressRow) => setTargetId(r.id)

  const section = TAXONOMY[view]
  const menu = (r: HrAddressRow) => {
    if (!props.canViewEmployees) return null
    const items: RowMenuItem[] = [
      { key: 'profile', label: 'Open profile', href: profileHref(r.employeeId) },
      { key: 'copy', label: 'Copy link', onSelect: () => { void import('@/components/CopyLinkButton').then((m) => m.copyAppLink(profileHref(r.employeeId), 'Profile link')) } },
    ]
    return <RowMenu who={r.guardName ?? r.guardCode ?? 'guard'} items={items} />
  }
  const counts = props.oldSiteCounts
  const withCount = (label: string, n: number | undefined) => (n === undefined ? label : `${label} (${n})`)
  const fieldTabs = [
    { id: 'all', label: withCount('All', counts ? counts.contact + counts.civilStatus + counts.address : undefined), href: props.oldSiteFieldHrefs.all },
    { id: 'contact', label: withCount(OLD_SITE_FIELD_LABELS.contact, counts?.contact), href: props.oldSiteFieldHrefs.contact },
    { id: 'civil_status', label: withCount(OLD_SITE_FIELD_LABELS.civil_status, counts?.civilStatus), href: props.oldSiteFieldHrefs.civil_status },
    { id: 'address', label: withCount(OLD_SITE_FIELD_LABELS.address, counts?.address), href: props.oldSiteFieldHrefs.address },
  ]
  const tab = (href: string, label: string, count: number | null, active: boolean) => (
    <Link
      href={href}
      aria-current={active ? 'page' : undefined}
      className={cn(TAP_MD, 'inline-flex items-center rounded px-3 py-1 font-medium', active ? 'bg-primary text-primary-foreground' : 'text-foreground hover:bg-muted')}
    >
      {label}{count !== null ? ` (${count})` : ''}
    </Link>
  )

  return (
    <div className="space-y-4">
      <nav aria-label="Address flags view" className="inline-flex rounded-md border bg-card p-0.5 text-sm">
        {tab(props.casesHref, 'Open flags', props.casesCount, view === 'cases')}
        {tab(props.needsHrHref, 'Needs an HR check', props.needsHrCount, view === 'needs-hr')}
        {tab(props.oldSiteHref, 'Old site differences', props.oldSiteCount, view === 'old-site')}
      </nav>
      {loadFailed && <LoadFailedAlert what="the address list" />}
      <SectionPanel title={section.label} count={loadFailed ? undefined : total} definition={section.definition}>
        {/* A failed read shows the alert above and nothing here: an empty table would say "No rows match" about a list we could not read. */}
        {!loadFailed && (
          <>
            {view === 'old-site' ? (
              <>
                <LinkTabs label="Field" current={props.oldSiteField ?? 'all'} items={fieldTabs} className="mb-3" />
                <OldSiteDifferencesList rows={props.oldSiteRows} field={props.oldSiteField} canEdit={props.canEditOldSite} canViewEmployees={props.canViewEmployees ?? false} />
              </>
            ) : (
              <ResponsiveTable
                columns={addressFlagsColumns({ onReview, menu })}
                rows={rows}
                rowKey={(r) => r.id}
                cardVariant="list"
                rowPadClass="py-3"
                tableMinWidth="1000px"
                emptyState={<EmptyState kind="nothing-yet" message={section.emptyBody} />}
              />
            )}
            <SectionPager page={page} perPage={perPage} totalRows={total} prevHref={prevHref} nextHref={nextHref} />
          </>
        )}
      </SectionPanel>
      <AddressRulingDialog row={target} cityOptions={cityOptions} cityDegraded={cityDegraded} onClose={() => setTargetId(null)} />
    </div>
  )
}
