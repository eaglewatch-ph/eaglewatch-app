'use client'

// The main action ("Open roster") of a Supervisors roster row, and the "Action ···" menu the Supervisors and Security Assistants
// roster rows share.
import Link from 'next/link'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import { TAP_MD } from '@/lib/ui/tap-target'

export interface ClusterDetachment {
  id: string
  name: string
  contact_number: string | null
  address_1: string | null
  address_2: string | null
  city: string | null
  uniform_type: string | null
  duty_ds_start: string | null
}

export function SupervisorMainAction({ employeeId, supervisorName }: { employeeId: string; supervisorName: string | null }) {
  return (
    <Button asChild variant="outline" className={TAP_MD}>
      {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
      <Link href={`/dashboard/supervisors-portal/roster?view=${employeeId}`} aria-label={`Open roster of ${supervisorName ?? 'supervisor'}`}>
        Open roster
      </Link>
    </Button>
  )
}

interface MenuProps {
  employeeId: string
  personName: string | null
  personContact: string | null
  cluster: ClusterDetachment[]
  /** Names the menu when the person has no name. */
  fallback?: string
  /** Goes before the person's line in the copied text. */
  linePrefix?: string
}

function formatAddress(d: ClusterDetachment): string {
  const parts = [d.address_1, d.address_2, d.city].filter(Boolean)
  return parts.length > 0 ? parts.join(', ') : '—'
}

function buildClipboardText(
  cluster: ClusterDetachment[],
  personName: string | null,
  personContact: string | null,
  linePrefix: string,
): string {
  const names = cluster.map((d) => d.name).join(' / ')
  const contacts = Array.from(new Set(cluster.map((d) => d.contact_number).filter(Boolean))) as string[]
  const contactLine = contacts.length > 0 ? contacts.join(' · ') : '—'
  const addressLine = cluster.map(formatAddress).filter((a) => a !== '—').join(' · ') || '—'
  // Pick the first non-null uniform / duty start (cluster sites are
  // typically the same company so these usually match).
  const uniform = cluster.map((d) => d.uniform_type).find((u) => !!u) ?? '—'
  const dutyStart = cluster.map((d) => d.duty_ds_start).find((d) => !!d) ?? '—'
  const personLine = personName ? `${personName} - ${personContact ?? '—'}` : '—'
  return [
    `${names} - ${contactLine}`,
    addressLine,
    `${linePrefix}${personLine}`,
    `Uniform: ${uniform}`,
    `Start Duty Time: ${dutyStart}`,
  ].join('\n')
}

export function SupervisorMenu({ employeeId, personName, personContact, cluster, fallback = 'supervisor', linePrefix = '' }: MenuProps) {
  async function onCopy() {
    try {
      await navigator.clipboard.writeText(buildClipboardText(cluster, personName, personContact, linePrefix))
      toast.success('Details copied.')
    } catch {
      toast.error('Copy failed. Your browser may not allow clipboard access.')
    }
  }

  const detIds = cluster.map((d) => d.id).join(',')
  const printHref = detIds
    ? `/dashboard/admin/human-resources/employees/${employeeId}/promotion-order?dets=${detIds}&print=1`
    : `/dashboard/admin/human-resources/employees/${employeeId}/promotion-order?print=1`

  const items: RowMenuItem[] = [
    { key: 'print', label: 'Print promotion order', href: printHref, newTab: true },
    { key: 'copy', label: 'Copy detachment details', onSelect: () => { void onCopy() } },
  ]
  return <RowMenu who={personName ?? fallback} items={items} />
}
