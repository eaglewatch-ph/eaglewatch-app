type Props = { reason?: string }

export default function DisciplineCasePill({ reason }: Props) {
  return (
    <span
      title={reason ?? 'Discipline case — review with care'}
      className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-500 px-2 py-0.5 text-xs font-semibold text-white"
    >
      ⚠ Discipline Case
    </span>
  )
}
