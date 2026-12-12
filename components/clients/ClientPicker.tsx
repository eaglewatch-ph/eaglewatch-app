'use client'

import { useRef, useState } from 'react'
import { toast } from 'sonner'
import SearchableSelect from '@/components/SearchableSelect'
import { quickAddClient } from '@/app/dashboard/admin/clients/companies/actions'
import { actionFailureText } from '@/lib/ui/failure-text'

/** One shape for the supplied clients AND the ones added from this picker, so `all` keeps the field type. */
type PickerClient = { id: string; name: string; client_number?: number | null }

/**
 * Type-to-search Company/Client field for the detachment and store forms (it
 * replaced a native <select> listing every client). Submits the client id under
 * `name` through SearchableSelect's hidden input; empty = no client.
 *
 * Uncontrolled like the <select> it replaced: `defaultValue` is read on mount, so
 * a host that needs a re-init on soft navigation keys it (DetachmentForm does).
 *
 * `canAddClient` turns on the "Add “…” as a new client" row. quickAddClient is
 * server-gated on clients-edit, so the flag is an affordance only.
 */
export default function ClientPicker({
  id,
  name = 'client_id',
  clients,
  defaultValue = '',
  onChange,
  onBusyChange,
  canAddClient = false,
  ariaLabel = 'Company',
  placeholder = '— None —',
  className,
}: {
  id?: string
  name?: string
  clients: PickerClient[]
  defaultValue?: string
  onChange?: (clientId: string) => void
  /** True while an Add is in flight — hosts disable Save so the old id isn't submitted. */
  onBusyChange?: (busy: boolean) => void
  canAddClient?: boolean
  ariaLabel?: string
  placeholder?: string
  className?: string
}) {
  const [value, setValue] = useState(defaultValue)
  // Clients added from this picker, so they show (and stay selectable) before the
  // page's own list is re-fetched.
  const [added, setAdded] = useState<PickerClient[]>([])

  const known = new Set(clients.map((c) => c.id))
  const all = [...clients, ...added.filter((c) => !known.has(c.id))]
    .sort((a, b) => a.name.localeCompare(b.name))
  // The legacy Client ID tells same-named companies apart and is searchable by number ("Alveo Land Corp. (131)").
  const options = all.map((c) => ({ value: c.id, label: c.client_number != null ? `${c.name} (${c.client_number})` : c.name }))

  // Bumped on every user pick/clear, so an Add that resolves after one can tell the
  // user has moved on and must not overwrite their newer choice.
  const userEdits = useRef(0)

  function select(next: string) {
    setValue(next)
    onChange?.(next)
  }

  function userSelect(next: string) {
    userEdits.current++
    select(next)
  }

  async function create(query: string): Promise<boolean> {
    onBusyChange?.(true)
    try {
      return await addAndSelect(query)
    } catch (e) {
      // A server action REJECTS on a network drop or a stale action id after a deploy.
      toast.error(actionFailureText(e, 'Couldn’t add the client — check your connection, or reload the page, and try again.'))
      return false
    } finally {
      onBusyChange?.(false)
    }
  }

  async function addAndSelect(query: string): Promise<boolean> {
    const editsAtStart = userEdits.current
    const res = await quickAddClient(query)
    if ('error' in res) {
      toast.error(res.error)
      return false
    }
    if (!known.has(res.id)) setAdded((prev) => (prev.some((c) => c.id === res.id) ? prev : [...prev, { id: res.id, name: res.name }]))
    if (userEdits.current !== editsAtStart) {
      // The user picked or cleared while the add ran: keep their choice; the new
      // client is still in the list.
      if (!res.existed) toast.success(`Added client “${res.name}” — your other selection was kept.`)
      return true
    }
    select(res.id)
    toast.success(res.existed ? `“${res.name}” already exists — selected it.` : `Added client “${res.name}”.`)
    return true
  }

  return (
    <SearchableSelect
      id={id}
      name={name}
      value={value}
      onChange={userSelect}
      options={options}
      placeholder={placeholder}
      className={className}
      emptyText="No matching client."
      ariaLabel={ariaLabel}
      onCreate={canAddClient ? create : undefined}
      createNoun="client"
    />
  )
}
