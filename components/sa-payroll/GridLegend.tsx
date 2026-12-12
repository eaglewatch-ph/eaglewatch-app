import { cn } from '@/lib/utils'
import {
  OFF_DUTY_CLASS,
  ON_DUTY_EMPTY_CLASS,
  SOURCE_COLOR,
  SOURCE_LEGEND,
} from '@/lib/sa-payroll/source-style'

/**
 * Colour key for the SA payroll hour grid. Presentational and server-safe, so
 * the admin review grid mounts it today and the SA's own grid can later.
 */
export default function GridLegend({ className, clickHint = true }: { className?: string; clickHint?: boolean }) {
  return (
    <div
      role="group"
      aria-label="Grid colour legend"
      data-testid="sa-grid-legend"
      className={cn('rounded-xl border border-gray-200 bg-white px-3 py-2 text-xs text-gray-600', className)}
    >
      <ul className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
        {SOURCE_LEGEND.map(({ source, label }) => (
          <li key={source} className="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              data-swatch={source}
              className={cn('inline-block h-3.5 w-3.5 rounded border border-gray-300', SOURCE_COLOR[source])}
              style={source === 'coverup' ? {
                backgroundImage:
                  'repeating-linear-gradient(45deg, transparent, transparent 3px, rgba(217, 119, 6, 0.25) 3px, rgba(217, 119, 6, 0.25) 6px)',
              } : undefined}
            />
            {label}
          </li>
        ))}
        <li className="flex items-center gap-1.5">
          <span
            aria-hidden="true"
            data-swatch="on-duty-empty"
            className={cn('inline-block h-3.5 w-3.5 rounded border border-gray-300', ON_DUTY_EMPTY_CLASS)}
          />
          On duty, nothing logged
        </li>
        <li className="flex items-center gap-1.5">
          <span
            aria-hidden="true"
            data-swatch="off-duty"
            className={cn('inline-block h-3.5 w-3.5 rounded border border-gray-300', OFF_DUTY_CLASS)}
          />
          Off duty
        </li>
      </ul>
      {clickHint && (
        <p className="mt-1.5 text-gray-500">Click an event to open the record in a new tab.</p>
      )}
    </div>
  )
}
