// Reusable heading for sections inside long inspection forms.
export default function SectionHeading({ title }: { title: string }) {
  return (
    <div className="pt-2 pb-3 border-b border-gray-200">
      <h2 className="text-sm font-semibold text-gray-500 uppercase tracking-wider">{title}</h2>
    </div>
  )
}
