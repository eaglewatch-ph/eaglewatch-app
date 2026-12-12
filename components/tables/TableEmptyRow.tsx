// The one-row "nothing here" body of a table: a single full-width cell with centred gray text.

export default function TableEmptyRow({ colSpan, children }: { colSpan: number; children: React.ReactNode }) {
  return (
    <tr>
      <td colSpan={colSpan} className="px-3 py-8 text-center text-sm text-gray-500">{children}</td>
    </tr>
  )
}

export { TableEmptyRow }
