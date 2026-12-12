'use client'

import type { TierRow } from '@/lib/allowance/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

interface Props {
  tiers: TierRow[]
  onClose: () => void
}

export default function AllowanceFormulaModal({ tiers, onClose }: Props) {
  const sortedTiers = [...tiers].sort((a, b) => a.threshold - b.threshold)

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="sm:max-w-2xl max-h-[85dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>How allowance is calculated</DialogTitle>
          <DialogDescription>
            Role-based formula and active tier schedule used to compute supervisor allowances.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5 text-sm text-gray-700">
          <section>
            <h3 className="font-semibold text-gray-900 mb-1">Detachment Commander (DC)</h3>
            <p>Handled = total headcount across both shifts − 1 (self) − every other on-DAR supervisor in the detachment.
            Standard = the tier amount matching <em>Handled</em>.</p>
          </section>
          <section>
            <h3 className="font-semibold text-gray-900 mb-1">Assistant Detachment Commander (ADC)</h3>
            <p>Handled = headcount on this supervisor&apos;s shift − 1 (self) − same-shift on-DAR siblings.
            Standard = the tier amount matching <em>Handled</em>.</p>
          </section>
          <section>
            <h3 className="font-semibold text-gray-900 mb-1">Supervisor (SPV)</h3>
            <p>Handled = headcount on this supervisor&apos;s shift − 1 (self) − same-shift on-DAR siblings.
            Standard = the tier amount matching <em>Handled</em>. A Supervisor occupies an on-DAR slot,
            so adding one reduces every other supervisor&apos;s Handled count on the same shift.</p>
          </section>
          <section>
            <h3 className="font-semibold text-gray-900 mb-1">Support roles — Safety Marshal (SM), CCTV</h3>
            <p>Support roles are assigned to a detachment but are <span className="font-medium">not part of the
            chain of command</span>. They hold a fixed post rather than supervising guards, so there is
            no Handled count and no tier lookup.</p>
            <p className="mt-1">Standard = a <span className="font-medium">custom amount you type in per
            detachment</span>, because the rate is negotiated site by site. Once set, Client + Agency are
            compared against it for Excess / Lacking exactly like any other row.</p>
            <p className="mt-1"><span className="font-medium">A support role does not occupy an on-DAR slot</span> — assigning
            one leaves every supervisor&apos;s Handled count, and therefore their allowance,
            exactly as it was.</p>
          </section>
          <section>
            <h3 className="font-semibold text-gray-900 mb-1">Supervisor Reliever (SIC)</h3>
            <p>Handled = headcount on this supervisor&apos;s shift − 1 (self) − same-shift on-DAR siblings.
            Standard is always <span className="italic text-amber-700">Pro-Rated</span> per agency policy.</p>
          </section>
          <section>
            <h3 className="font-semibold text-gray-900 mb-1">Security Assistant (SA)</h3>
            <p>Security Assistants are not part of the on-duty roster — Handled and Standard are not applicable.
            Their actual Client + Agency subsidies are still tracked for payroll completeness.</p>
          </section>

          <section>
            <h3 className="font-semibold text-gray-900 mb-1">Main detachments with sub-detachments (pools)</h3>
            <p>On a main detachment that has live sub-detachments, the Detachment Commander, Assistant Detachment Commander and
            Supervisors are judged on the <span className="font-medium">whole pool&apos;s permanent headcount</span> (this detachment plus its subs;
            DC on both shifts, ADC on night shift, Supervisor on their own shift). Every other on-DAR supervisor in the pool is subtracted once, even if
            assigned on both. The same person on a sub-detachment reads &ldquo;Counted on&rdquo; the main: whatever is recorded there is added to their
            Actual on the main row. Relievers stay Pro-Rated; SA and support roles are unchanged. Pools follow today&apos;s main/sub links, also when
            a report is run for an earlier date.</p>
          </section>

          <section>
            <h3 className="font-semibold text-gray-900 mb-2">Active tier schedule</h3>
            <table className="w-full text-sm border border-gray-200 rounded overflow-hidden">
              <thead className="bg-gray-50 text-xs uppercase text-gray-500">
                <tr>
                  <th className="text-left px-3 py-2">Guards handled (≥)</th>
                  <th className="text-right px-3 py-2">Standard Amount</th>
                  <th className="text-right px-3 py-2">Per-guard add&apos;l</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {sortedTiers.map(t => (
                  <tr key={t.threshold}>
                    <td className="px-3 py-1.5">{t.threshold}</td>
                    <td className="px-3 py-1.5 text-right font-mono">₱{t.amount.toLocaleString()}</td>
                    <td className="px-3 py-1.5 text-right font-mono text-gray-500">₱{t.per_guard_addl}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="text-xs text-gray-500 mt-2">
              Edit this schedule at <a href="/dashboard/admin/settings/allowance-tiers" className={cn(TAP_MD, 'inline-flex items-center md:inline text-blue-600 hover:underline')}>Settings → Allowance Tiers</a>.
            </p>
          </section>
        </div>
      </DialogContent>
    </Dialog>
  )
}
