'use client'
import type { ProximityInfo } from './DetachmentMap'

export function ProximityPanel({ info }: { info: ProximityInfo }) {
  if (info.nearest.length === 0 && info.supervisorSites.length === 0) return null
  return (
    <div className="mt-2 border-t border-gray-100 pt-2 text-xs">
      {info.nearest.length > 0 && (
        <div>
          <div className="font-medium text-gray-600">Nearest sites</div>
          <ul className="mt-0.5 space-y-0.5">
            {info.nearest.map((s) => (
              <li key={s.id} className="flex justify-between gap-2 text-gray-700">
                <span className="truncate">{s.name}</span>
                <span className="tabular-nums text-gray-500">{s.km.toFixed(1)} km{s.minutes != null ? ` · ~${s.minutes}m` : ''}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {info.supervisorSites.length > 0 && (
        <div className="mt-1.5">
          <div className="font-medium text-gray-600">{info.dcName ?? 'This supervisor'} also covers</div>
          <ul className="mt-0.5 space-y-0.5">
            {info.supervisorSites.map((s) => (
              <li key={s.id} className="flex justify-between gap-2 text-gray-700">
                <span className="truncate">{s.name}</span>
                <span className="tabular-nums text-gray-500">{s.km.toFixed(1)} km</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
