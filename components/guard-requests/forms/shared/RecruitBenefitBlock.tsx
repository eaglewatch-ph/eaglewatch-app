// components/guard-requests/forms/shared/RecruitBenefitBlock.tsx
//
// "Unused Recruit Benefit" box of Section 3 (Guard Details). The VL form passes its REQUIRED input; the admin detail page
// passes the stored value (for Vacation Leave requests only). It sits NEXT TO GuardDetailsPanel, never inside it: the panel replaces its whole body with
// "No guard details available." / the failure sentence when fetchGuardDetails answers null or rejects, and a required
// input living in there made the form impossible to submit (e2e supervisor-files-vl after #1524).
import type { ReactNode } from 'react'

export default function RecruitBenefitBlock({ children }: { children: ReactNode }) {
  return (
    <div className="px-3 py-2 bg-purple-50 border border-purple-200 rounded-md">
      <div className="text-[10px] uppercase tracking-wide font-bold text-purple-700">
        Unused Recruit Benefit <span className="text-rose-500">*</span>
      </div>
      <div className="mt-1">{children}</div>
      <div className="text-[10px] text-purple-700 italic mt-1">Manual input — admin will audit</div>
    </div>
  )
}
