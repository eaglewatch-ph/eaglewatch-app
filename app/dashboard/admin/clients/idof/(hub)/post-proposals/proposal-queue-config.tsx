// app/dashboard/admin/clients/idof/(hub)/post-proposals/proposal-queue-config.tsx
//
// Per-page configuration consumed by QueuePageShell for the cross-site Post
// Proposals review queue (PR1 Task 9). Mirrors the shape of
// app/dashboard/admin/clients/idof/(hub)/augmentation/augmentation-queue-config.tsx.
// This file carries no 'use client' directive (server-safe) so page.tsx can import the
// taxonomy/type for its section-building — the interactive dispatch
// (`onTransition`, `bulkActions`) lives in ProposalQueueClient.tsx.
//
// RSC boundary: ProposalQueueRow is plain, string-keyed data assembled
// server-side in page.tsx — in particular `gateKey` is a plain string
// ('ready' | 'blocked' | 'needs-idof' | 'needs-posts' | 'empty' | null), never a function. See
// page.tsx's own header comment for how it's computed (evaluateGate, run
// server-side, never shipped to the client as code).

import Link from 'next/link'
import type { ColumnDef, MobileFieldsConfig, FilterBarConfig, StatusTaxonomyEntry, AllowedTransitions } from '@/components/admin/queue-page/types'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { ProposalStatus } from '@/lib/post-proposals/types'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

// ── Row shape ────────────────────────────────────────────────────────────
// Flattened, string-keyed, plain data assembled server-side in page.tsx.
export type ProposalGateKey = 'ready' | 'blocked' | 'needs-idof' | 'needs-posts' | 'empty'

export type ProposalQueueRow = {
  id: string
  status: ProposalStatus
  detachmentId: string | null
  detachmentName: string | null
  clientName: string | null
  filerName: string
  submittedAt: string | null
  createdAt: string
  /** The request's version as listed: an approval from this row or the bulk bar is held to it. */
  updatedAt: string
  /** describeDiff(summarizeDiff(...)) for 'submitted' rows (the live posts
   *  are already loaded to compute the gate); a cheaper item-op-count summary
   *  for draft/approved/rejected rows, where loading every detachment's live
   *  pool just to distinguish "hour change" from "cosmetic" isn't worth the
   *  extra reads on rows nobody needs to act on. See page.tsx. */
  summary: string
  /** Only meaningful for 'submitted' rows — evaluateGate(...) computed
   *  server-side in page.tsx. null for every other status. */
  gateKey: ProposalGateKey | null
  /** The site's DAR is on (never the request's stored enable_dar, which nobody chose). */
  darOn: boolean
  itemCount: number
}

// ── Status taxonomy ─────────────────────────────────────────────────────
export const PROPOSAL_STATUS_TAXONOMY: StatusTaxonomyEntry[] = [
  { id: 'submitted', label: 'Awaiting approval', tone: 'pending', groupLabel: 'Needs action' },
  { id: 'draft', label: 'Drafts', tone: 'active', selectable: false },
  { id: 'approved', label: 'Approved', tone: 'completed', defaultCollapsed: true, selectable: false },
  { id: 'rejected', label: 'Rejected', tone: 'rejected', defaultCollapsed: true, selectable: false },
]

// ── State machine — only an admin acting on a submitted proposal moves it. ─
export const PROPOSAL_ALLOWED_TRANSITIONS: AllowedTransitions = {
  submitted: ['approved', 'rejected'],
  draft: [],
  approved: [],
  rejected: [],
}

export const TRANSITIONS_REQUIRING_REASON = new Set<string>(['rejected'])
export const TRANSITIONS_WITH_OPTIONAL_REASON = new Set<string>()

// ── Gate chip ────────────────────────────────────────────────────────────
const GATE_CHIP: Record<ProposalGateKey, { label: string; className: string }> = {
  ready: { label: '✓ ready', className: 'bg-emerald-100 text-emerald-800' },
  blocked: { label: 'IDOF needed', className: 'bg-rose-100 text-rose-800' },
  'needs-idof': { label: 'hours — link IDOF', className: 'bg-amber-100 text-amber-800' },
  'needs-posts': { label: 'Post needed', className: 'bg-rose-100 text-rose-800' },
  empty: { label: 'empty', className: 'bg-muted text-muted-foreground' },
}

export function GateChip({ gateKey }: { gateKey: ProposalGateKey | null }) {
  if (!gateKey) return <span className="text-xs text-zinc-400">—</span>
  const chip = GATE_CHIP[gateKey]
  return (
    <span className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium whitespace-nowrap', chip.className)}>
      {chip.label}
    </span>
  )
}

// ── Columns ──────────────────────────────────────────────────────────────
export const proposalColumns: ColumnDef<ProposalQueueRow>[] = [
  {
    id: 'detachment',
    label: 'Detachment',
    width: '220px',
    render: (r) =>
      r.detachmentId ? (
        <Link
          href={`/dashboard/admin/clients/detachments/${r.detachmentId}/posts`}
          className={cn(TAP_MD, 'block line-clamp-2 leading-tight break-words text-blue-700 hover:underline')}
        >
          {r.detachmentName ?? r.detachmentId}
        </Link>
      ) : (
        <span className="text-sm italic text-zinc-500">(template)</span>
      ),
  },
  {
    id: 'client',
    label: 'Client',
    width: '160px',
    className: 'text-sm text-zinc-700',
    render: (r) => r.clientName ?? '—',
  },
  {
    id: 'filer',
    label: 'Filed by',
    width: '170px',
    className: 'text-sm text-zinc-700',
    render: (r) => r.filerName,
  },
  {
    id: 'submitted',
    label: 'Submitted at',
    width: '160px',
    className: 'text-xs text-zinc-600 whitespace-nowrap',
    render: (r) => (r.submittedAt ? formatPhtDateTime(r.submittedAt, 'medium') : <span className="text-zinc-400">—</span>),
  },
  {
    id: 'summary',
    label: 'Summary',
    className: 'max-w-[280px] text-sm text-zinc-700',
    render: (r) => r.summary,
  },
  {
    id: 'gate',
    label: 'Gate',
    width: '150px',
    render: (r) => <GateChip gateKey={r.gateKey} />,
  },
  {
    id: 'dar',
    label: 'DAR',
    width: '70px',
    className: 'text-xs text-zinc-600',
    render: (r) => (!r.detachmentId ? '—' : r.darOn ? 'On' : 'Off'),
  },
]

// ── Mobile / desktop-card fields — mirror the first four columns ──────────
export const proposalMobileFields: MobileFieldsConfig<ProposalQueueRow> = {
  primary: (r) => (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <GateChip gateKey={r.gateKey} />
        {r.darOn && (
          <span className="inline-flex items-center rounded-full bg-indigo-100 px-2 py-0.5 text-[10px] font-medium text-indigo-800 whitespace-nowrap">
            DAR on
          </span>
        )}
      </div>
      <div className="text-sm font-medium leading-snug text-zinc-900">{r.detachmentName ?? '(template)'}</div>
      <div className="text-sm leading-snug text-zinc-700">{r.clientName ?? '—'}</div>
      <div className="text-xs text-zinc-600">
        Filed by {r.filerName}
        {r.submittedAt && <> · <PhtDateTime value={r.submittedAt} preset="medium" /></>}
      </div>
    </div>
  ),
  secondary: (r) => <p className="text-xs leading-relaxed text-zinc-600">{r.summary}</p>,
}

// ── Filters ──────────────────────────────────────────────────────────────
export const proposalFilterConfig: FilterBarConfig = {
  typePills: [
    { id: 'ready', label: 'Ready' },
    { id: 'blocked', label: 'Blocked' },
  ],
  detachmentPicker: { detLabel: 'Detachment', detSubLabel: 'Filter by detachment', clearable: true },
  controlsOnTop: true,
}
