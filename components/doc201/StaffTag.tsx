// components/doc201/StaffTag.tsx
//
// Small muted pill after a name on the 201 chase lists, marking a supervisor /
// SA / office person (the lists include them on purpose, #1762). Renders
// nothing for guards and unknown types. The pill text is the accessible name;
// the meaning never rides on colour alone.

import { staffTagLabel } from '@/lib/doc201/staff-tag'

export default function StaffTag({ employeeType, className = '' }: { employeeType: string | null | undefined; className?: string }) {
  const label = staffTagLabel(employeeType)
  if (!label) return null
  return (
    <span
      data-testid="staff-tag"
      className={`inline-flex items-center shrink-0 rounded-full bg-gray-100 text-gray-600 text-[10px] font-semibold px-1.5 py-0.5 whitespace-nowrap ${className}`}
    >
      {label}
    </span>
  )
}
