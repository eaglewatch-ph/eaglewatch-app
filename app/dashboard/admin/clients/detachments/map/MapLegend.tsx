'use client'

// Presentational legend for the detachment map (P3).
// Three channels: pin FILL = coverage health; pin SHAPE = type; hollow/dashed = approximate.
const HEALTH = [
  { c: '#16a34a', label: 'Fully manned' },
  { c: '#f59e0b', label: 'Short (≥ 50%)' },
  { c: '#dc2626', label: 'Critically short' },
  { c: '#94a3b8', label: 'No coverage data' },
]

// `pointer-events-none` is load-bearing, not cosmetic: the legend is purely
// informational (no buttons, links or handlers), but callers position it
// absolutely at z-[1000] — ABOVE Leaflet's pins and popups. Without it the
// legend silently swallows clicks in whichever corner it occupies. It was
// covering a pin popup's "Open command center" button outright, and it is also
// what made a larger (44px) pin hit box unsafe to ship. A decorative overlay
// must not intercept map interaction.
export function MapLegend({ className }: { className?: string }) {
  return (
    <div
      role="region"
      aria-label="Map legend"
      className={`pointer-events-none bg-white border border-gray-200 rounded-md shadow-sm px-3 py-2 text-xs text-gray-700 space-y-1.5 ${className ?? ''}`}
    >
      <p className="text-[10px] uppercase tracking-wide text-gray-400 font-semibold">Pin colour — coverage today</p>
      {HEALTH.map((h) => (
        <div key={h.label} className="flex items-center gap-2">
          <span className="inline-block w-3 h-3 rounded-full" style={{ backgroundColor: h.c, flexShrink: 0 }} aria-hidden="true" />
          <span>{h.label}</span>
        </div>
      ))}
      <p className="text-[10px] uppercase tracking-wide text-gray-400 font-semibold pt-1">Shape — type</p>
      <div className="flex items-center gap-2">
        <svg width="12" height="16" viewBox="0 0 26 34" aria-hidden="true" style={{ flexShrink: 0 }}>
          <path d="M13 0C6 0 0 5.5 0 12.6 0 22 13 34 13 34s13-12 13-21.4C26 5.5 20 0 13 0z" fill="#64748b" stroke="#fff" strokeWidth="2" />
          <circle cx="13" cy="12.5" r="4.5" fill="#fff" />
        </svg>
        <span>Operational</span>
      </div>
      <div className="flex items-center gap-2">
        <svg width="12" height="14" viewBox="0 0 30 34" aria-hidden="true" style={{ flexShrink: 0 }}>
          <path d="M15 1 L27 13 L15 31 L3 13 Z" fill="#64748b" stroke="#fff" strokeWidth="2" />
          <circle cx="15" cy="13" r="4" fill="#fff" />
        </svg>
        <span>Single-post</span>
      </div>
      <div className="flex items-center gap-2">
        <svg width="12" height="16" viewBox="0 0 26 34" aria-hidden="true" style={{ flexShrink: 0 }}>
          <path d="M13 0C6 0 0 5.5 0 12.6 0 22 13 34 13 34s13-12 13-21.4C26 5.5 20 0 13 0z" fill="#ffffff" stroke="#64748b" strokeWidth="2" strokeDasharray="3 2" />
          <circle cx="13" cy="12.5" r="4.5" fill="#64748b" />
        </svg>
        <span className="text-gray-500">Approximate location</span>
      </div>
      <p className="text-[10px] uppercase tracking-wide text-gray-400 font-semibold pt-1">Badges</p>
      <div className="flex items-center gap-2">
        <span className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full text-white" style={{ backgroundColor: '#d97706', fontSize: 9, fontWeight: 700, flexShrink: 0 }} aria-hidden="true">!</span>
        <span>Drift (window ≠ IDOF)</span>
      </div>
      <div className="flex items-center gap-2">
        <span className="inline-block h-3.5 w-3.5 rounded-full" style={{ border: '2px solid #d97706', background: 'transparent', flexShrink: 0, boxSizing: 'border-box' }} aria-hidden="true" />
        <span>Data gap (missing fields)</span>
      </div>
      <p className="text-[10px] uppercase tracking-wide text-gray-400 font-semibold pt-1">Clusters</p>
      <div className="flex items-start gap-2">
        <span className="relative inline-flex shrink-0" aria-hidden="true">
          <span className="inline-block w-4 h-4 rounded-full border-2 border-gray-300" style={{ backgroundColor: '#fee2e2' }} />
          <span className="absolute -top-1 -right-1 inline-flex h-2.5 w-2.5 items-center justify-center rounded-full" style={{ backgroundColor: '#dc2626' }} />
        </span>
        <span className="text-gray-500">Centre = worst coverage in the group · red badge = # critically short</span>
      </div>
    </div>
  )
}

export default MapLegend
