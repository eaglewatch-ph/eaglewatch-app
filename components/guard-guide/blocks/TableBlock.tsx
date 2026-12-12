import { BlockTitle } from "./BlockTitle";

/**
 * On a phone each row is a stacked card (column header over its cell), so nothing sits off-screen. From `sm` up it
 * is a real table whose long cells wrap (a 3-column list of long sentences fits the column, Penalty included); a
 * cell never shrinks below 8rem, so a table too wide for that still scrolls sideways inside its own box, never the page.
 * Both are in the markup and CSS shows one: the hidden one is display:none, so a screen reader reads each once.
 */
export function TableBlock({
  title,
  columns,
  rows,
}: {
  title?: string;
  columns: readonly string[];
  rows: readonly (readonly string[])[];
}) {
  return (
    <div>
      <BlockTitle title={title} />
      <ul data-testid="table-stacked" aria-label={title ?? "Table"} className="flex flex-col gap-3 sm:hidden">
        {rows.map((row, r) => (
          <li key={r} className="rounded-lg border border-slate-200 bg-white p-3">
            <dl className="flex flex-col gap-2">
              {row.map((cell, c) => (
                <div key={c}>
                  <dt className="text-xs font-semibold uppercase tracking-wide text-slate-500">{columns[c]}</dt>
                  <dd className="text-base leading-relaxed text-slate-800">{cell}</dd>
                </div>
              ))}
            </dl>
          </li>
        ))}
      </ul>
      <div
        data-testid="table-scroll"
        // Focusable so keyboard users can scroll it.
        tabIndex={0}
        role="region"
        aria-label={title ?? "Table"}
        className="hidden max-w-full overflow-x-auto rounded-lg border border-slate-200 sm:block"
      >
        <table className="w-full border-collapse text-left text-base">
          <thead className="bg-slate-50 text-slate-600">
            <tr>
              {columns.map((c) => (
                <th key={c} scope="col" className="min-w-32 px-3 py-2 font-semibold">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="text-slate-800">
            {rows.map((row, r) => (
              <tr key={r} className="border-t border-slate-200 align-top">
                {row.map((cell, c) => (
                  <td key={c} className="min-w-32 px-3 py-2">
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
