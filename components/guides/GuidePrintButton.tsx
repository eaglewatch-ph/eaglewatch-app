'use client'

// Shared print-face trigger for in-app guides (admin Post Inspections guide +
// the Supervisors Portal guide). Kept as a tiny island so server-component
// guides stay static; hidden in print output via the shared .no-print.
export default function GuidePrintButton({ label = 'Print / save as PDF' }: { label?: string }) {
  return (
    <button
      type="button"
      onClick={() => window.print()}
      className="no-print rounded-md border px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-600"
    >
      {label}
    </button>
  )
}
