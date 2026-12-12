import { BlockTitle } from "./BlockTitle";

export function StepsBlock({ title, items }: { title?: string; items: readonly { title: string; text?: string }[] }) {
  return (
    <div>
      <BlockTitle title={title} />
      <ol className="flex flex-col gap-3">
        {items.map((step, i) => (
          <li key={i} className="flex gap-3">
            <span
              aria-hidden="true"
              className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-slate-900 text-sm font-semibold text-white"
            >
              {i + 1}
            </span>
            <div className="min-w-0 text-base leading-relaxed">
              <p className="font-semibold text-slate-900">{step.title}</p>
              {step.text && <p className="whitespace-pre-line text-slate-700">{step.text}</p>}
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}
