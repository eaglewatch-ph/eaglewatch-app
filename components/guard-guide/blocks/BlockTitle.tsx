/** The optional heading a block carries (rules, steps, checklist, table, contacts). An h2: the page title is the h1. */
export function BlockTitle({ title }: { title?: string }) {
  if (!title) return null;
  return <h2 className="mb-2 text-lg font-semibold text-slate-900">{title}</h2>;
}
