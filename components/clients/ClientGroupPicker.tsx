'use client'

import { useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import SearchableSelect from '@/components/SearchableSelect'
import { createClientGroup } from '@/app/dashboard/admin/clients/companies/group-actions'
import type { ClientGroup } from '@/types/master-lists'
import { actionFailureText } from '@/lib/ui/failure-text'

/**
 * Type-to-search Client Group field for the company forms (spec §4.1). Submits the group id under `name`
 * through SearchableSelect's hidden input; empty = no group.
 *
 * Not ManagedCombobox: that one creates through an action that returns the saved entry and refetches its own
 * list, while a group is created through createClientGroup (find-or-create, case-insensitive) and the new row
 * must stay selectable inside a form the user has not saved yet. It is a thin parallel of ClientPicker for the
 * same reason: uncontrolled (`defaultValue` is read on mount; the host keys it per row) and the Add row is an
 * affordance only: createClientGroup is gated on clients-edit server-side.
 */
export default function ClientGroupPicker({
  id,
  name = 'client_group_id',
  groups,
  defaultValue = '',
  canAddGroup = false,
  onBusyChange,
  ariaLabel = 'Group',
}: {
  id?: string
  name?: string
  groups: ClientGroup[]
  defaultValue?: string
  canAddGroup?: boolean
  /** True while an Add is in flight, so hosts disable Save and the old id is not submitted. */
  onBusyChange?: (busy: boolean) => void
  ariaLabel?: string
}) {
  const [value, setValue] = useState(defaultValue)
  // Groups created from this picker: selectable before the page's own list is re-fetched.
  const [added, setAdded] = useState<ClientGroup[]>([])
  // Bumped on every user pick/clear, so an Add that resolves later can tell the user has moved on.
  const userEdits = useRef(0)

  const options = useMemo(() => {
    const known = new Set(groups.map((g) => g.id))
    return [...groups, ...added.filter((g) => !known.has(g.id))]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((g) => ({ value: g.id, label: g.name }))
  }, [groups, added])

  async function create(query: string): Promise<boolean> {
    onBusyChange?.(true)
    const editsAtStart = userEdits.current
    try {
      const res = await createClientGroup(query)
      // A rate-limit result carries its sentence in `message` (error is a machine code); others only have `error`.
      if (!('ok' in res)) {
        toast.error('message' in res ? res.message : res.error)
        return false
      }
      setAdded((prev) => (prev.some((g) => g.id === res.id) ? prev : [...prev, { id: res.id, name: res.name }]))
      if (userEdits.current !== editsAtStart) {
        if (!res.existed) toast.success(`Added group “${res.name}” — your other selection was kept.`)
        return true
      }
      setValue(res.id)
      toast.success(res.existed ? `“${res.name}” already exists — selected it.` : `Added group “${res.name}”.`)
      return true
    } catch (e) {
      // A server action REJECTS on a network drop or a stale action id after a deploy.
      toast.error(actionFailureText(e, 'Couldn’t add the group — check your connection, or reload the page, and try again.'))
      return false
    } finally {
      onBusyChange?.(false)
    }
  }

  return (
    <SearchableSelect
      id={id}
      name={name}
      value={value}
      onChange={(next) => { userEdits.current++; setValue(next) }}
      options={options}
      placeholder="— No group —"
      emptyText="No matching group."
      ariaLabel={ariaLabel}
      onCreate={canAddGroup ? create : undefined}
      createNoun="group"
    />
  )
}
