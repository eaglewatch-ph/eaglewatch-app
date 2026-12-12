import type { Rule } from "@/lib/guard-guide/guard-guide";
import { BlockTitle } from "./BlockTitle";

export function RulesBlock({
  title,
  numbered,
  items,
}: {
  title?: string;
  numbered?: boolean;
  items: readonly Rule[];
}) {
  const List = numbered ? "ol" : "ul";
  return (
    <div>
      <BlockTitle title={title} />
      <List className={`flex flex-col gap-3 pl-5 text-base leading-relaxed text-slate-800 ${numbered ? "list-decimal" : "list-disc"}`}>
        {items.map((rule, i) => (
          <li key={i} className="pl-1">
            <span className="whitespace-pre-line">{rule.text}</span>
            {rule.consequence && (
              <span
                data-testid="rule-consequence"
                className="mt-1 block w-fit rounded-md bg-amber-100 px-2 py-1 text-sm font-semibold text-amber-900"
              >
                {rule.consequence}
              </span>
            )}
            {rule.example && (
              <p className="mt-1 whitespace-pre-line border-l-2 border-slate-300 pl-3 text-slate-600">
                <span className="font-medium">Example: </span>
                {rule.example}
              </p>
            )}
          </li>
        ))}
      </List>
    </div>
  );
}
