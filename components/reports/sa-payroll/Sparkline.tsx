// components/reports/sa-payroll/Sparkline.tsx
// Dependency-free inline SVG sparkline for the SA payroll stats trends.
// Pure — no hooks, renders in both server and client components. The
// path math is exported for unit tests.

export function sparklinePoints(values: number[], width: number, height: number, pad = 2): string {
  if (values.length === 0) return ''
  const max = Math.max(...values)
  const min = Math.min(...values)
  const span = max - min
  const innerW = width - pad * 2
  const innerH = height - pad * 2
  return values
    .map((v, i) => {
      const x = values.length === 1 ? width / 2 : pad + (i / (values.length - 1)) * innerW
      const y = span === 0 ? height / 2 : pad + (1 - (v - min) / span) * innerH
      return `${Math.round(x * 10) / 10},${Math.round(y * 10) / 10}`
    })
    .join(' ')
}

export function Sparkline({
  values,
  color,
  width = 96,
  height = 28,
  label,
}: {
  values: number[]
  color: string
  width?: number
  height?: number
  /** Accessible name, e.g. "Worked hours across last 6 periods" */
  label: string
}) {
  const points = sparklinePoints(values, width, height)
  const last = points.split(' ').pop()
  const [lx, ly] = last ? last.split(',').map(Number) : [0, 0]
  return (
    <svg width={width} height={height} role="img" aria-label={label} className="block">
      {values.length > 1 && (
        <polyline points={points} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
      )}
      {values.length > 0 && <circle cx={lx} cy={ly} r={2.5} fill={color} />}
      {values.length === 0 && <line x1={2} y1={height / 2} x2={width - 2} y2={height / 2} stroke="#e1e0d9" strokeDasharray="3 3" />}
    </svg>
  )
}
