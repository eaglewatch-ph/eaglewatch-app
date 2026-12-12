// components/dashboard/cards/MedicalDocsCard.tsx
// Medical 201 card — the medical officer's at-a-glance APE / Chest PA state.
// Reads the SAME world-state module the weekly digest does, so the card and
// the Monday email can never disagree.
import { CardShell } from '@/components/dashboard/CardShell'
import { createClient } from '@/lib/supabase/server'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadMedicalWorldState } from '@/lib/doc201/medical-reader'
import { DOC201_MEDICAL_KEYS, DOC201_GRID_SHORT_LABELS } from '@/lib/doc201/expiry'
import { basisLine, chipDateLabel, joinLabels } from '@/lib/doc201/freshness-labels'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const OVERVIEW = '/dashboard/admin/deployment/expiring-files?tab=overview#due-by-month'

export default async function MedicalDocsCard() {
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  const world = await loadMedicalWorldState(supabase, today)

  const overdue = world.overdue.total
  const severity = overdue >= 100 ? 'danger' : overdue >= 25 ? 'warn' : 'ok'
  const clinicPdf =
    `/dashboard/admin/deployment/expiring-files/clinic-batch/pdf?month=${world.thisMonth}`

  // Every count on this card is only as current as the last export that
  // actually carried that column. When one is behind, say so on the card
  // itself — the officer acts on these numbers here, not in the Monday email
  // where the same "Basis:" sentence already appears.
  const lagging = world.medicalFreshness.filter((t) => t.lagging)
  const basis = basisLine(world.medicalFreshness, world.newestAsOf)
  const asOfSummary = world.medicalFreshness
    .map((t) => `${t.label} ${t.dataAsOf ? chipDateLabel(t.dataAsOf, today) : 'never'}`)
    .join(' · ')

  const line = (label: string, bucket: typeof world.overdue) => (
    <div className="flex items-baseline justify-between gap-2 py-0.5">
      <span className="text-xs text-gray-600">{label}</span>
      <span className="text-xs tabular-nums text-gray-900">
        {DOC201_MEDICAL_KEYS
          .map((k) => `${DOC201_GRID_SHORT_LABELS[k]} ${bucket.perType[k] ?? 0}`)
          .join(' · ')}
      </span>
    </div>
  )

  return (
    <CardShell
      cardKey="medical-docs"
      title="Medical 201 — APE & Chest PA"
      subtitle="Overdue · due this month · pending renewals · ≥100 overdue = red"
      heroNum={overdue}
      severity={severity}
      viewAllHref={OVERVIEW}
      viewAllLabel="Open renewal calendar →"
    >
      <div className="divide-y divide-gray-100">
        {line('Overdue', world.overdue)}
        {line('Due this month', world.dueThisMonth)}
        {line('Due next month', world.dueNextMonth)}
        <div className="flex items-baseline justify-between gap-2 py-0.5">
          <span className="text-xs text-gray-600">Pending renewals</span>
          <span className="text-xs tabular-nums text-gray-900">
            {world.pendingRenewals.total}
            {world.pendingRenewals.selfSubmitted > 0
              ? ` (${world.pendingRenewals.selfSubmitted} self-filed)`
              : ''}
          </span>
        </div>
      </div>
      {basis && (
        <p
          className={`mt-2 text-[11px] leading-snug ${
            lagging.length > 0 ? 'text-amber-700' : 'text-gray-500'
          }`}
          title={basis}
        >
          {lagging.length > 0 ? (
            <>
              ⚠ {joinLabels(lagging)} {lagging.length === 1 ? 'is' : 'are'} behind the newest 201
              import — {asOfSummary}
            </>
          ) : (
            <>As of {asOfSummary}</>
          )}
        </p>
      )}

      <a
        href={clinicPdf}
        className={cn('mt-2 inline-flex items-center md:inline-block text-xs font-medium text-blue-700 hover:underline', TAP_MD)}
      >
        Print this month&apos;s clinic batch →
      </a>
    </CardShell>
  )
}
