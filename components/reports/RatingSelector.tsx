import RatingAnchorsPopover from './RatingAnchorsPopover'

interface Props {
  name: string
  label: string
  sublabel?: string
  defaultValue?: number | null
  required?: boolean
  /** Ten one-line anchors, index 0 = rating 1. Used as each button's title and in the popover. */
  anchors?: readonly string[]
}

export default function RatingSelector({ name, label, sublabel, defaultValue, required, anchors }: Props) {
  return (
    <div>
      <div className="mb-0.5 flex flex-wrap items-center gap-x-2">
        <p className="text-sm font-medium text-gray-700">
          {label}{required && <span className="text-red-500"> *</span>}
        </p>
        {anchors && anchors.length === 10 && <RatingAnchorsPopover label={label} anchors={anchors} />}
      </div>
      {sublabel && <p className="text-xs text-gray-400 mb-2">{sublabel}</p>}
      <div className="flex gap-1.5 flex-wrap">
        {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
          <label key={n} className="cursor-pointer" title={anchors?.[n - 1]}>
            <input
              type="radio"
              name={name}
              value={n}
              defaultChecked={defaultValue === n}
              required={required}
              aria-label={anchors?.[n - 1] ? `${n}: ${anchors[n - 1]}` : String(n)}
              className="sr-only peer"
            />
            <span className={`
              peer-checked:bg-blue-600 peer-checked:text-white peer-checked:border-blue-600
              peer-focus-visible:ring-2 peer-focus-visible:ring-blue-500
              w-11 h-11 flex items-center justify-center rounded-lg border border-gray-300
              text-sm font-semibold text-gray-700
              hover:border-blue-400 hover:bg-blue-50
              transition-colors select-none cursor-pointer
            `}>
              {n}
            </span>
          </label>
        ))}
      </div>
    </div>
  )
}
