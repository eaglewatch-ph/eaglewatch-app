'use client'
// The Franchise list's GET filter form. An unselected control is left out of the URL (an empty value is "not valid" to the loader, so a
// "month only" search must never submit `post=`): empty controls are disabled for the moment of the submit, which drops them from the query.
import type { FormEvent } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const FIELD = 'rounded-md border border-gray-300 bg-white px-2 py-1 text-sm'

export default function FranchiseFilterForm({ basePath, posts, post, month }: {
  basePath: string
  posts: { id: string; name: string }[]
  post: string | null
  month: string | null
}) {
  const omitEmpty = (e: FormEvent<HTMLFormElement>) => {
    for (const el of Array.from(e.currentTarget.elements) as HTMLInputElement[]) if (el.name && el.value === '') el.disabled = true
  }
  return (
    <form method="get" action={basePath} onSubmit={omitEmpty} className="flex flex-wrap items-end gap-3 text-sm">
      <label className="grid gap-1">
        <span className="text-xs text-gray-600">Post</span>
        <select name="post" defaultValue={post ?? ''} className={cn(FIELD, TAP_MD)}>
          <option value="">All posts</option>
          {posts.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>
      <label className="grid gap-1">
        <span className="text-xs text-gray-600">Month</span>
        <input type="month" name="month" defaultValue={month ?? ''} className={cn(FIELD, TAP_MD)} />
      </label>
      <button type="submit" className={cn('rounded-md border border-gray-900 bg-gray-900 px-3 py-1 text-white', TAP_MD)}>Filter</button>
    </form>
  )
}
