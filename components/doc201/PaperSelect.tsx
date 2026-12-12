// components/doc201/PaperSelect.tsx
'use client'

// Two-option paper picker for the chase PDFs. Lives beside the download control
// and only ever drives its href — there is no second data path, so screen and
// print cannot disagree about what is being produced.

import { PAPER_LABELS, type PaperSize } from '@/lib/doc201/pdf/paper'

export default function PaperSelect({
  value,
  onChange,
  id,
}: {
  value: PaperSize
  onChange: (next: PaperSize) => void
  id: string
}) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <label htmlFor={id} className="text-xs text-gray-600">Paper</label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value as PaperSize)}
        // h-9, not min-h-[44px]: WebKit ignores min-height and padding on a
        // native <select>, so a min-height class is a no-op on iOS (~23px).
        className="h-9 rounded-md border border-gray-300 bg-white px-2 text-xs text-gray-700"
      >
        <option value="LETTER">{PAPER_LABELS.LETTER}</option>
        <option value="LEGAL">{PAPER_LABELS.LEGAL}</option>
      </select>
    </span>
  )
}
