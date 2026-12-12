import type { StoreRollup } from '@/lib/store-shifts/manpower-rollup'
import { storePrintText, PHONES_UNAVAILABLE_TEXT, type StorePrintOptions } from '@/lib/store-shifts/store-print-text'

/**
 * The printed store list for the McDo and Planet Sports store-shift reports.
 * The on-screen list scrolls inside a fixed-height box (McDo) or pages 25 rows
 * at a time (PS) and is wider than A4, so it is hidden in print and this
 * renders instead: every row the filters match, in the on-screen sort order,
 * with the viewer's chosen columns, as plain text. Hidden on screen.
 */
export default function StorePrintTable({
  rows,
  columns,
  options,
  phonesUnavailable = false,
}: {
  rows: StoreRollup[]
  columns: Array<{ id: string; label: string; align?: 'left' | 'right' | 'center' }>
  options: StorePrintOptions
  /** The guard-phone read failed: say so where the Guard column would show phones. */
  phonesUnavailable?: boolean
}) {
  return (
    <section className="store-print hidden print:block text-black [print-color-adjust:exact]">
      <h2 className="mb-1 text-[12px] font-bold">Store list — {rows.length} store{rows.length === 1 ? '' : 's'}</h2>
      {phonesUnavailable && columns.some((c) => c.id === 'guard') && <p className="mb-1 text-[10px]">{PHONES_UNAVAILABLE_TEXT}</p>}
      {rows.length === 0 ? (
        <p className="text-[10px]">No stores match the filters.</p>
      ) : (
        <table className="w-full border-collapse text-[8.5px] leading-snug">
          <thead className="table-header-group">
            <tr>
              <th className="border border-black bg-gray-200 px-1 py-0.5 text-center">#</th>
              {columns.map((c) => (
                <th
                  key={c.id}
                  className={`border border-black bg-gray-200 px-1 py-0.5 ${c.align === 'right' ? 'text-right' : c.align === 'center' ? 'text-center' : 'text-left'}`}
                >
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((s, i) => (
              <tr key={s.id} className="break-inside-avoid">
                <td className="border border-black px-1 py-0.5 text-center align-top">{i + 1}</td>
                {columns.map((c) => (
                  <td
                    key={c.id}
                    className={`whitespace-pre-line border border-black px-1 py-0.5 align-top ${c.id === 'store' ? 'font-semibold' : ''} ${c.align === 'right' ? 'text-right' : c.align === 'center' ? 'text-center' : 'text-left'}`}
                  >
                    {storePrintText(c.id, s, options)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}
