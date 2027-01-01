// The position choices and the usual "Position shown on Promotion Order" wordings, for the supervisor forms.

// Grouped so the dropdown reads as the three distinct kinds of assignment: the chain of command, fixed-post support roles
// (custom allowance, never on DAR — see SUPPORT_POSITIONS), and the office-side SA.
export const POSITION_GROUPS = [
  { label: 'Supervisory', options: ['Detachment Commander', 'Assistant Detachment Commander', 'Supervisor', 'Supervisor Reliever'] },
  { label: 'Support', options: ['Safety Marshal', 'CCTV'] },
  { label: 'Office', options: ['Security Assistant'] },
]

export const isPosition = (value: string | null | undefined): value is string =>
  !!value && POSITION_GROUPS.some((g) => g.options.includes(value))

export const COMMON_LABELS = [
  'DC',
  'ADC', 'ADC/T2', 'ADC/Retail',
  'T1 - DS', 'T2 - DS', 'Retail - DS',
  'T1 - NS', 'T2 - NS', 'Retail - NS',
  'SIC Reliever',
  'SM',
  'CCTV', 'CCTV Reliever',
]

export function PositionOptions({ upper = false }: { upper?: boolean }) {
  return (
    <>
      {POSITION_GROUPS.map((g) => (
        <optgroup key={g.label} label={g.label}>
          {g.options.map((p) => (
            <option key={p} value={p}>{upper ? p.toUpperCase() : p}</option>
          ))}
        </optgroup>
      ))}
    </>
  )
}
