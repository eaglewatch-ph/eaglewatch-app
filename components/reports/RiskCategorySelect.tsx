'use client'

import { RISK_CATEGORY_LABELS, RISK_CATEGORY_COLORS, type RiskCategory } from '@/types/reports'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

interface RiskCategorySelectProps {
  defaultValue?: RiskCategory
  /** Read-only card: the saved category shows, the radios cannot change. */
  disabled?: boolean
}

const CATEGORIES: RiskCategory[] = ['blue', 'red', 'orange', 'green']

export default function RiskCategorySelect({ defaultValue, disabled }: RiskCategorySelectProps) {
  return (
    <fieldset disabled={disabled}>
      <legend className="block text-sm font-medium text-gray-700 mb-2">
        Risk Category <span className="text-red-500">*</span>
      </legend>
      <div className="grid grid-cols-2 gap-3">
        {CATEGORIES.map((cat) => (
          <label
            key={cat}
            className={cn(TAP_MD, `flex items-center gap-2 border-2 rounded-lg px-4 py-3 cursor-pointer
              ${RISK_CATEGORY_COLORS[cat]}`)}
          >
            {/* tap-ok: native radio — the wrapping <label> above carries TAP_MD and forwards the tap */}
            <input
              type="radio"
              name="risk_category"
              value={cat}
              defaultChecked={defaultValue === cat}
              required
              className="accent-current"
            />
            <span className="text-sm font-medium">{RISK_CATEGORY_LABELS[cat]}</span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}
